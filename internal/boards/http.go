package boards

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"dash.cha.sh/internal/auth"
	"dash.cha.sh/internal/authz"
	"dash.cha.sh/internal/httpx"
	"dash.cha.sh/internal/msg"
)

// MaxLayoutBytes bounds a layout save (layout and tiles together). A board
// with every widget on it is a few tens of KB; the default 64 KiB API limit
// would be too tight to grow.
const MaxLayoutBytes = 1 << 20

// Register mounts the boards API, each route wrapped by wrap (the hub's
// owner-session check):
//
//	GET  /api/boards                         {"boards":[{"id","name"}]}; creates "Home" on first call
//	GET  /api/boards/{id}/layout             {"revision","format_version","layout","tiles"}; layout is null
//	                                         until saved, tiles {} until set
//	PUT  /api/boards/{id}/layout             {"revision","format_version","layout","tiles"?} → 200 {"revision"};
//	                                         409 {"error":{…},"revision"} if revision isn't the latest.
//	                                         Without tiles (or with null), the latest revision's carry over
//	POST /api/boards/{id}/home               {"boards":[…]} in the new order: the board moves to the
//	                                         front, where the front page opens; the others keep their order
//	GET  /api/boards/{id}/discovery          {"dismissed":["<resource id>",…]}
//	POST /api/boards/{id}/discovery/dismiss  {"resources":["<resource id>",…]} → 200 {"dismissed":[…]}
//	POST /api/boards/{id}/discovery/restore  {"resources":["<resource id>",…]} → 200 {"dismissed":[…]}
func (s *Service) Register(mux *http.ServeMux, wrap func(http.Handler) http.Handler, log *slog.Logger) {
	h := handlers{s: s, log: log}
	mux.Handle("GET /api/boards", wrap(http.HandlerFunc(h.list)))
	mux.Handle("GET /api/boards/{id}/layout", wrap(http.HandlerFunc(h.getLayout)))
	mux.Handle("PUT /api/boards/{id}/layout", wrap(http.HandlerFunc(h.putLayout)))
	mux.Handle("POST /api/boards/{id}/home", wrap(http.HandlerFunc(h.makeHome)))
	mux.Handle("GET /api/boards/{id}/discovery", wrap(http.HandlerFunc(h.getDiscovery)))
	mux.Handle("POST /api/boards/{id}/discovery/dismiss", wrap(http.HandlerFunc(h.dismiss)))
	mux.Handle("POST /api/boards/{id}/discovery/restore", wrap(http.HandlerFunc(h.restore)))
}

type handlers struct {
	s   *Service
	log *slog.Logger
}

func (h handlers) internal(w http.ResponseWriter, what string, err error) {
	h.log.Error(what, "err", err)
	httpx.Say(w, http.StatusInternalServerError, "internal", msg.New("hub.internal_error"))
}

func (h handlers) list(w http.ResponseWriter, r *http.Request) {
	boards, err := h.s.List(r.Context())
	if err != nil {
		h.internal(w, "listing boards failed", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string][]Board{"boards": boards})
}

func (h handlers) makeHome(w http.ResponseWriter, r *http.Request) {
	boards, err := h.s.MakeHome(r.Context(), r.PathValue("id"))
	switch {
	case errors.Is(err, ErrNotFound):
		notFound(w)
	case err != nil:
		h.internal(w, "making a board home failed", err)
	default:
		h.s.Audit.Change(r, "boards.home", "board:"+r.PathValue("id"), nil, authz.T1, nil)
		httpx.WriteJSON(w, http.StatusOK, map[string][]Board{"boards": boards})
	}
}

// layoutBody is the layout endpoint's request and response body.
type layoutBody struct {
	Revision      *int64          `json:"revision"`
	FormatVersion *int64          `json:"format_version"`
	Layout        json.RawMessage `json:"layout"`
	Tiles         json.RawMessage `json:"tiles,omitempty"`
}

func (h handlers) getLayout(w http.ResponseWriter, r *http.Request) {
	l, err := h.s.Layout(r.Context(), r.PathValue("id"))
	if errors.Is(err, ErrNotFound) {
		notFound(w)
		return
	}
	if err != nil {
		h.internal(w, "reading a layout failed", err)
		return
	}
	doc := l.Document
	if doc == nil {
		doc = json.RawMessage("null") // the SPA creates the first layout
	}
	httpx.WriteJSON(w, http.StatusOK, layoutBody{Revision: &l.Revision, FormatVersion: &l.FormatVersion, Layout: doc, Tiles: l.Tiles})
}

// conflictBody is a 409 with the revision the client should reload.
type conflictBody struct {
	httpx.ErrorBody
	Revision int64 `json:"revision"`
}

func (h handlers) putLayout(w http.ResponseWriter, r *http.Request) {
	var req layoutBody
	if !httpx.DecodeJSONLimit(w, r, &req, MaxLayoutBytes) {
		return
	}
	switch trimmed := bytes.TrimSpace(req.Layout); {
	case req.Revision == nil || *req.Revision < 0:
		httpx.Say(w, http.StatusUnprocessableEntity, "invalid", msg.New("boards.bad_revision"))
		return
	case req.FormatVersion == nil || *req.FormatVersion < 1:
		httpx.Say(w, http.StatusUnprocessableEntity, "invalid", msg.New("boards.bad_format_version"))
		return
	case len(trimmed) == 0 || trimmed[0] != '{':
		httpx.Say(w, http.StatusUnprocessableEntity, "invalid", msg.New("boards.layout_not_object"))
		return
	}
	tiles := req.Tiles
	if t := bytes.TrimSpace(tiles); len(t) == 0 || bytes.Equal(t, []byte("null")) {
		tiles = nil // keep the latest revision's
	}

	var userID string
	if id, ok := auth.FromContext(r.Context()); ok {
		userID = id.User.ID
	}
	rev, err := h.s.SaveLayout(r.Context(), r.PathValue("id"), *req.Revision, *req.FormatVersion, req.Layout, tiles, userID)
	var conflict *ConflictError
	var invalid *InvalidError
	switch {
	case errors.Is(err, ErrNotFound):
		notFound(w)
	case errors.As(err, &invalid):
		httpx.Say(w, http.StatusUnprocessableEntity, "invalid", invalid.M)
	case errors.As(err, &conflict):
		httpx.WriteJSON(w, http.StatusConflict, conflictBody{
			Error:    httpx.Detail("conflict", msg.New("boards.layout_conflict")),
			Revision: conflict.Current,
		})
	case err != nil:
		h.internal(w, "saving a layout failed", err)
	default:
		// The revision is what history holds; the layout itself is there.
		h.s.Audit.Change(r, "boards.layout.save", "board:"+r.PathValue("id"),
			map[string]any{"revision": rev, "from_revision": *req.Revision, "tiles": tiles != nil}, authz.T1, nil)
		httpx.WriteJSON(w, http.StatusOK, map[string]int64{"revision": rev})
	}
}

type dismissedBody struct {
	Dismissed []string `json:"dismissed"`
}

func (h handlers) getDiscovery(w http.ResponseWriter, r *http.Request) {
	refs, err := h.s.Dismissed(r.Context(), r.PathValue("id"))
	if errors.Is(err, ErrNotFound) {
		notFound(w)
		return
	}
	if err != nil {
		h.internal(w, "reading dismissals failed", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, dismissedBody{Dismissed: refs})
}

func (h handlers) dismiss(w http.ResponseWriter, r *http.Request) {
	h.dismissals(w, r, h.s.Dismiss, "saving a dismissal failed", "boards.discovery.dismiss")
}

func (h handlers) restore(w http.ResponseWriter, r *http.Request) {
	h.dismissals(w, r, h.s.Restore, "restoring a dismissal failed", "boards.discovery.restore")
}

// dismissals runs Dismiss or Restore on the body's resources, audited as
// action.
func (h handlers) dismissals(w http.ResponseWriter, r *http.Request, do func(context.Context, string, []string) ([]string, error), what, action string) {
	var req struct {
		Resources []string `json:"resources"`
	}
	if !httpx.DecodeJSON(w, r, &req) {
		return
	}
	refs, err := do(r.Context(), r.PathValue("id"), req.Resources)
	var invalid *InvalidError
	switch {
	case errors.Is(err, ErrNotFound):
		notFound(w)
	case errors.As(err, &invalid):
		httpx.Say(w, http.StatusUnprocessableEntity, "invalid", invalid.M)
	case err != nil:
		h.internal(w, what, err)
	default:
		h.s.Audit.Change(r, action, "board:"+r.PathValue("id"), map[string]any{"resources": req.Resources}, authz.T1, nil)
		httpx.WriteJSON(w, http.StatusOK, dismissedBody{Dismissed: refs})
	}
}

func notFound(w http.ResponseWriter) {
	httpx.Say(w, http.StatusNotFound, "not_found", msg.New("boards.not_found"))
}
