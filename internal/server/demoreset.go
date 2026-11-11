package server

// The Demo Home's reset: the scripted day starts again (every incident open,
// every fix undone) and the boards go back to the starter Home.
//
//	POST /api/demo/reset   → 200 {"now"}: the simulated time it restarted at (admin; audited as demo.reset)

import (
	"log/slog"
	"net/http"
	"time"

	"dash.cha.sh/internal/authz"
	"dash.cha.sh/internal/boards"
	"dash.cha.sh/internal/demo"
	"dash.cha.sh/internal/httpx"
	"dash.cha.sh/internal/msg"
)

func registerDemoReset(mux *http.ServeMux, wrap func(http.Handler) http.Handler, drv *demo.Driver, bs *boards.Service, rec *authz.Recorder, log *slog.Logger) {
	mux.Handle("POST /api/demo/reset", wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := bs.Reset(r.Context()); err != nil {
			log.Error("resetting the Demo Home's boards failed", "err", err)
			httpx.Say(w, http.StatusInternalServerError, "internal", msg.New("hub.internal_error"))
			return
		}
		if err := drv.Restart(); err != nil {
			log.Error("restarting the Demo Home's day failed", "err", err)
			httpx.Say(w, http.StatusInternalServerError, "internal", msg.New("hub.internal_error"))
			return
		}
		now := drv.Now().UTC().Format(time.RFC3339)
		rec.Change(r, "demo.reset", "demo:home", map[string]string{"now": now}, authz.T1, nil)
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"now": now})
	})))
}
