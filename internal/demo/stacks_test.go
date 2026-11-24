package demo

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"dash.cha.sh/internal/action"
	"dash.cha.sh/internal/audit"
	"dash.cha.sh/internal/stackproto"
	"dash.cha.sh/internal/stacks"
	"dash.cha.sh/internal/store"
)

// stacksAt is when the stack tests run: the default script's 14:05.
var stacksAt = sim0().Add(DefaultAt)

func sim0() time.Time { return time.Date(2026, 10, 3, 0, 0, 0, 0, time.UTC) }

type demoStacks struct {
	t   *testing.T
	ds  *Stacks
	mux *http.ServeMux
	eng *action.Engine
	now *time.Time
}

// newDemoStacks runs the Demo Home's stacks on a clock that stands still
// unless a test moves it, with the routes mounted as the server mounts
// them (no session: these tests call as nobody) and an engine for the
// actions.
func newDemoStacks(t *testing.T) *demoStacks {
	t.Helper()
	now := stacksAt
	ds, err := NewStacks(t.Context(), StacksOptions{Path: filepath.Join(t.TempDir(), "demo-stacks.db"), Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ds.Close() })
	mux := http.NewServeMux()
	ds.Service.Register(mux, func(h http.Handler) http.Handler { return h })

	st, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "chadash.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if _, err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	reg := action.NewRegistry()
	if err := reg.Register(stacks.ActionSource, ds.Service.Actions()...); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(stacks.FleetSource, ds.Service.FleetActions()...); err != nil {
		t.Fatal(err)
	}
	e, err := action.New(t.Context(), action.Options{Store: st, Audit: audit.New(st), Registry: reg, Policy: action.OwnerOnly{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	return &demoStacks{t: t, ds: ds, mux: mux, eng: e, now: &now}
}

func (h *demoStacks) do(method, path string, body any) (int, []byte) {
	h.t.Helper()
	var rd *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	} else {
		rd = bytes.NewReader(nil)
	}
	req := httptest.NewRequestWithContext(h.t.Context(), method, path, rd)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec.Code, rec.Body.Bytes()
}

func (h *demoStacks) get(path string, into any) {
	h.t.Helper()
	code, b := h.do("GET", path, nil)
	if code != http.StatusOK {
		h.t.Fatalf("GET %s: %d %s", path, code, b)
	}
	if err := json.Unmarshal(b, into); err != nil {
		h.t.Fatalf("GET %s: %v", path, err)
	}
}

// run plans an action on a stack, approves it and waits for its task.
func (h *demoStacks) run(id, target string, params any, typed string) action.Task {
	h.t.Helper()
	req := action.PlanRequest{Action: id, Target: target}
	if params != nil {
		req.Params, _ = json.Marshal(params)
	}
	p, err := h.eng.Plan(h.t.Context(), demoOwner, req)
	if err != nil {
		h.t.Fatalf("plan %s %s: %v", id, target, err)
	}
	// A T3 action asks for a fresh step-up: this owner just signed in again.
	who := demoOwner
	who.StepUpUntil, who.StepUpMethod = time.Now().Add(5*time.Minute), "passkey"
	task, err := h.eng.Approve(h.t.Context(), who, p.ID, action.ApproveRequest{Hash: p.Hash, Typed: typed}, "")
	if err != nil {
		h.t.Fatalf("approve %s %s: %v", id, target, err)
	}
	var done action.Task
	waitFor(h.t, func() bool {
		done, _ = h.eng.Task(h.t.Context(), demoOwner, task.ID)
		return done.Finished()
	})
	if done.State != action.StateSucceeded {
		h.t.Fatalf("%s %s: %s %+v, log %q", id, target, done.State, done.Error, done.Log)
	}
	return done
}

func (h *demoStacks) list() map[string]stacks.NodeView {
	var res struct{ Nodes []stacks.NodeView }
	h.get("/api/stacks", &res)
	out := map[string]stacks.NodeView{}
	for _, n := range res.Nodes {
		out[n.Node] = n
	}
	return out
}

func (h *demoStacks) detail(node, stack string) stacks.StackDetail {
	var d stacks.StackDetail
	h.get("/api/stacks/"+node+"/"+stack, &d)
	return d
}

func names[T any](xs []T, name func(T) string) []string {
	out := make([]string, len(xs))
	for i, x := range xs {
		out[i] = name(x)
	}
	return out
}

// The Demo Home shows its story: two nodes with no error, the hub's own
// stack protected, Karakeep's 09:02 update at the head of its history, a
// drifted Paperless, media's draft with an unset secret, projects to
// adopt, and magpie's policy refusing Remove.
func TestDemoStacksTellTheStory(t *testing.T) {
	h := newDemoStacks(t)
	ns := h.list()
	rook, magpie := ns["rook"], ns["magpie"]
	if len(ns) != 2 || rook.Error != nil || magpie.Error != nil || !rook.Online || !magpie.Online {
		t.Fatalf("nodes = %+v", ns)
	}
	stackName := func(s stacks.StackView) string { return s.Name }
	detName := func(d stackproto.Detected) string { return d.Name }
	if got := names(rook.Stacks, stackName); !slices.Equal(got, []string{"chadash", "karakeep", "linkding", "paperless"}) {
		t.Errorf("rook's stacks = %v", got)
	}
	if got := names(rook.Detected, detName); !slices.Equal(got, []string{"homepage", "nextcloud"}) {
		t.Errorf("rook's projects = %v", got)
	}
	if got := names(magpie.Stacks, stackName); !slices.Equal(got, []string{"mealie", "media"}) {
		t.Errorf("magpie's stacks = %v", got)
	}
	if got := names(magpie.Detected, detName); !slices.Equal(got, []string{"immich"}) {
		t.Errorf("magpie's projects = %v", got)
	}
	for _, s := range append(rook.Stacks, magpie.Stacks...) {
		if s.Status != stackproto.StatusRunning || s.Head == nil || s.SecretNames != nil {
			t.Errorf("%s: %+v", s.Name, s.Summary)
		}
		if s.Draft != (s.Name == "media") || s.Protected != (s.Name == "chadash") || s.Drift != (s.Name == "paperless") {
			t.Errorf("%s: draft %v, protected %v, drift %v", s.Name, s.Draft, s.Protected, s.Drift)
		}
	}

	kk := h.detail("rook", "karakeep")
	if len(kk.History) != 3 || kk.History[0].At != sim0().Add(9*time.Hour+2*time.Minute) || !strings.Contains(kk.Content, "karakeep:0.31.0") {
		t.Fatalf("karakeep = %+v", kk.History)
	}
	if len(kk.Secrets) != 2 || !kk.Secrets[0].Set || !kk.Secrets[1].Set || !slices.Equal(kk.Untracked, []string{"data/"}) || !slices.Equal(kk.Volumes, []string{"karakeep_meilisearch"}) {
		t.Fatalf("karakeep = secrets %+v, untracked %v, volumes %v", kk.Secrets, kk.Untracked, kk.Volumes)
	}
	if kk.Refuses != nil {
		t.Errorf("rook refuses %v", kk.Refuses)
	}
	if own := h.detail("rook", "chadash"); !own.Protected || own.ProtectedReason == nil || own.Services[0].Container != "chadash" {
		t.Errorf("chadash = %+v", own)
	}

	media := h.detail("magpie", "media")
	if media.Draft == nil || media.Draft.UpdatedBy != "alex" || !strings.Contains(media.Draft.Content, "recyclarr") {
		t.Fatalf("media's draft = %+v", media.Draft)
	}
	set := map[string]bool{}
	for _, s := range media.Secrets {
		set[s.Name] = s.Set
	}
	if len(set) != 2 || !set["sonarr_api_key"] || set["radarr_api_key"] {
		t.Errorf("media's secrets = %+v", media.Secrets)
	}
	if media.Refuses[stacks.ActionRemove] == "" {
		t.Errorf("magpie refuses = %v", media.Refuses)
	}

	// Validating the draft: an unset secret is a warning, the plan creates
	// Recyclarr, the *arr host binds are root-equivalent, and the diff
	// shows the new lines.
	var v stacks.Validation
	code, b := h.do("POST", "/api/stacks/magpie/media/validate", map[string]string{"content": media.Draft.Content})
	if code != http.StatusOK || json.Unmarshal(b, &v) != nil {
		t.Fatalf("validate: %d %s", code, b)
	}
	if !v.OK || v.Plan == nil || len(v.Diff) == 0 {
		t.Fatalf("validation = %s", b)
	}
	var created []string
	for _, sp := range v.Plan.Services {
		if sp.Action != stackproto.ActionUnchanged {
			created = append(created, sp.Action+" "+sp.Name)
		}
	}
	if !slices.Equal(created, []string{"create recyclarr"}) || len(v.Plan.RootEquivalent) != 4 {
		t.Errorf("plan = %v, root-equivalent %v", created, v.Plan.RootEquivalent)
	}
	if !slices.ContainsFunc(v.Messages, func(m stackproto.Message) bool {
		return m.Severity == stackproto.SeverityWarning && strings.Contains(m.Message, "radarr_api_key")
	}) {
		t.Errorf("messages = %+v", v.Messages)
	}
	// A broken file: the node's error, with its line.
	code, b = h.do("POST", "/api/stacks/magpie/media/validate", map[string]string{"content": "services:\n  web:\n    ports: [80\n"})
	if code != http.StatusOK || json.Unmarshal(b, &v) != nil || v.OK || v.Messages[0].Line == 0 {
		t.Errorf("a broken file: %d %s", code, b)
	}
	// A rollback's preview: the file at Karakeep's previous commit.
	code, b = h.do("POST", "/api/stacks/rook/karakeep/validate", map[string]string{"at": kk.History[1].Commit})
	if code != http.StatusOK || json.Unmarshal(b, &v) != nil || !v.OK || !slices.ContainsFunc(v.Diff, func(d stacks.DiffLine) bool { return strings.Contains(d.Text, "0.30.2") }) {
		t.Errorf("validate at: %d %s", code, b)
	}

	if pl := h.detail("rook", "paperless"); !pl.Drift || !pl.Env.Present {
		t.Errorf("paperless = %+v", pl)
	}

	// Secrets say who uses them; the leftover one nobody does.
	var secs struct{ Secrets []stacks.SecretItem }
	h.get("/api/stacks/secrets", &secs)
	uses := map[string][]string{}
	for _, s := range secs.Secrets {
		uses[s.Name] = names(s.UsedBy, func(u stacks.SecretUse) string { return u.Node + "/" + u.Stack })
	}
	for name, want := range map[string][]string{
		"karakeep_meili_key": {"rook/karakeep"}, "sonarr_api_key": {"magpie/media"}, "radarr_api_key": {"magpie/media"},
		"mealie_smtp_password": {"magpie/mealie"}, "paperless_secret_key": {"rook/paperless"}, "gluetun_wireguard_key": {},
	} {
		if got, ok := uses[name]; !ok || !slices.Equal(got, want) {
			t.Errorf("%s used by %v (listed %v), want %v", name, got, ok, want)
		}
	}

	// The home's webhook.
	var hooks struct{ Hooks []stacks.HookView }
	h.get("/api/stacks/hooks", &hooks)
	if len(hooks.Hooks) != 1 || hooks.Hooks[0].ID != demoHookID || hooks.Hooks[0].URL != demoRemote {
		t.Errorf("hooks = %+v", hooks.Hooks)
	}

	// Logs come from the simulated containers.
	code, b = h.do("GET", "/api/stacks/rook/linkding/logs?tail=10", nil)
	if code != http.StatusOK || !strings.Contains(string(b), "Listening for connections") {
		t.Errorf("logs: %d %s", code, b)
	}
}

// Every lifecycle action runs against the simulation, through the real
// plan, approve and task path.
func TestDemoStackActions(t *testing.T) {
	h := newDemoStacks(t)
	linkding := stacks.Target("rook", "linkding")

	h.run(stacks.ActionStop, linkding, nil, "")
	if d := h.detail("rook", "linkding"); d.Status != stackproto.StatusStopped || d.Services[0].State != "exited" {
		t.Fatalf("after stop: %s %+v", d.Status, d.Services)
	}
	h.run(stacks.ActionStart, linkding, nil, "")
	h.run(stacks.ActionRestart, linkding, nil, "")
	if d := h.detail("rook", "linkding"); d.Status != stackproto.StatusRunning || d.Services[0].Health != "healthy" {
		t.Fatalf("after start: %s %+v", d.Status, d.Services)
	}

	// Its tag moved in the registry: Update recreates it and commits.
	task := h.run(stacks.ActionUpdate, linkding, nil, "")
	d := h.detail("rook", "linkding")
	if d.History[0].Kind != stackproto.KindUpdate || !strings.HasPrefix(d.History[0].Subject, "Update linkding: recreate linkding · by sam via web") || len(task.Log) == 0 {
		t.Fatalf("after update: %+v, log %q", d.History[0], task.Log)
	}
	var check stackproto.UpdateCheck
	raw, err := h.ds.Node.Call(t.Context(), "rook", stackproto.VerbUpdateCheck, stackproto.UpdateCheckRequest{Name: "linkding"}, nil)
	if err != nil || json.Unmarshal(raw, &check) != nil || check.Services[0].Moved {
		t.Fatalf("update check after: %s %v", raw, err)
	}

	// Down keeps the volumes; Start deploys the commit again.
	h.run(stacks.ActionDown, stacks.Target("rook", "karakeep"), nil, "")
	if d := h.detail("rook", "karakeep"); d.Status != stackproto.StatusDown || len(d.Volumes) != 1 {
		t.Fatalf("after down: %s, volumes %v", d.Status, d.Volumes)
	}
	h.run(stacks.ActionStart, stacks.Target("rook", "karakeep"), nil, "")
	if d := h.detail("rook", "karakeep"); d.Status != stackproto.StatusRunning || len(d.Services) != 3 {
		t.Fatalf("after start from down: %s %+v", d.Status, d.Services)
	}

	// Media's draft needs radarr_api_key: set it, then deploy the draft.
	if code, b := h.do("PUT", "/api/stacks/secrets/radarr_api_key", map[string]string{"value": "fedcba9876543210fedcba9876543210"}); code != http.StatusNoContent {
		t.Fatalf("put secret: %d %s", code, b)
	}
	h.run(stacks.ActionDeploy, stacks.Target("magpie", "media"), nil, "")
	media := h.detail("magpie", "media")
	if media.Draft != nil || !slices.ContainsFunc(media.Services, func(s stackproto.Service) bool { return s.Name == "recyclarr" && s.State == "running" }) ||
		!strings.HasPrefix(media.History[0].Subject, "Deploy media: create recyclarr · by sam via web") {
		t.Fatalf("after deploy: draft %v, services %+v, head %+v", media.Draft, media.Services, media.History[0])
	}
	// And roll it back to before Recyclarr.
	h.run(stacks.ActionRollback, stacks.Target("magpie", "media"), map[string]string{"commit": media.History[1].Commit}, "")
	if media = h.detail("magpie", "media"); len(media.Services) != 4 || media.History[0].Kind != stackproto.KindRollback {
		t.Fatalf("after rollback: %+v", media.History[0])
	}

	// Paperless's edits made on rook: accepting them clears the drift.
	h.run(stacks.ActionAdopt, stacks.Target("rook", "paperless"), nil, "")
	if pl := h.detail("rook", "paperless"); pl.Drift || pl.History[0].Kind != stackproto.KindAccept || !strings.Contains(pl.Content, "PAPERLESS_OCR_LANGUAGE") {
		t.Fatalf("after accept: drift %v, %+v", pl.Drift, pl.History[0])
	}

	// Nextcloud, running from /srv: adopt it in place, then stop managing it.
	h.run(stacks.ActionAdopt, stacks.Target("rook", "nextcloud"), nil, "")
	if nc := h.detail("rook", "nextcloud"); !nc.Managed || nc.Location != stackproto.LocationExternal || nc.Path != "/srv/nextcloud" {
		t.Fatalf("after adopt: %+v", nc)
	}
	h.run(stacks.ActionUnadopt, stacks.Target("rook", "nextcloud"), nil, "")
	if ns := h.list(); !slices.ContainsFunc(ns["rook"].Detected, func(d stackproto.Detected) bool { return d.Name == "nextcloud" }) {
		t.Fatalf("nextcloud isn't offered again: %+v", ns["rook"].Detected)
	}
	// Moving it into the root instead rewrites its relative binds.
	var mv struct {
		OK       bool
		Rewrites []stackproto.Rewrite
		Path     string
	}
	code, b := h.do("POST", "/api/stacks/rook/nextcloud/move/preview", map[string]string{"from_path": "/srv/nextcloud/compose.yaml"})
	if code != http.StatusOK || json.Unmarshal(b, &mv) != nil || !mv.OK || len(mv.Rewrites) != 2 || mv.Rewrites[0].To != "/srv/nextcloud/html" || mv.Path != "/opt/stacks/nextcloud" {
		t.Fatalf("move preview: %d %s", code, b)
	}
	h.run(stacks.ActionMove, stacks.Target("rook", "nextcloud"), map[string]string{"from_path": "/srv/nextcloud/compose.yaml"}, "")
	if nc := h.detail("rook", "nextcloud"); nc.Location != stackproto.LocationRoot || nc.MovedFrom == nil || !strings.Contains(nc.Content, "/srv/nextcloud/html:/var/www/html") {
		t.Fatalf("after move: %+v", nc)
	}

	// Remove (T3, typed) on rook, whose policy allows it; Undo restores it.
	kk := stacks.Target("rook", "karakeep")
	h.run(stacks.ActionRemove, kk, nil, "karakeep")
	if ns := h.list(); slices.ContainsFunc(ns["rook"].Stacks, func(s stacks.StackView) bool { return s.Name == "karakeep" }) {
		t.Fatal("karakeep is still listed after remove")
	}
	removed := kkHead(t, h)
	raw, err = h.ds.Node.Call(t.Context(), "rook", stackproto.VerbGet, stackproto.GetRequest{Stack: "karakeep", At: removed}, nil)
	var old stackproto.Stack
	if err != nil || json.Unmarshal(raw, &old) != nil || old.History[0].Kind != stackproto.KindRemove || !strings.Contains(old.Content, "karakeep:0.31.0") {
		t.Fatalf("removed karakeep at its last commit: %v %s", err, raw)
	}
	h.run(stacks.ActionRollback, kk, map[string]string{"commit": removed}, "")
	if d := h.detail("rook", "karakeep"); d.Status != stackproto.StatusRunning || !strings.HasPrefix(d.History[0].Subject, "Restore karakeep from ") {
		t.Fatalf("after restore: %s %+v", d.Status, d.History[0])
	}

	// magpie's policy refuses Remove before anything is asked.
	_, err = h.eng.Plan(t.Context(), demoOwner, action.PlanRequest{Action: stacks.ActionRemove, Target: stacks.Target("magpie", "mealie")})
	var ref *action.Refusal
	if !errors.As(err, &ref) || !strings.Contains(ref.Message, "magpie's policy doesn't allow stacks.remove") {
		t.Fatalf("remove on magpie: %v", err)
	}
	// The hub's own stack is view-only.
	_, err = h.eng.Plan(t.Context(), demoOwner, action.PlanRequest{Action: stacks.ActionStop, Target: stacks.Target("rook", "chadash")})
	if !errors.As(err, &ref) {
		t.Fatalf("stop chadash: %v", err)
	}
}

// kkHead is karakeep's last commit, read from the node's history.
func kkHead(t *testing.T, h *demoStacks) string {
	t.Helper()
	h.ds.Node.mu.Lock()
	defer h.ds.Node.mu.Unlock()
	return h.ds.Node.nodes["rook"].stacks["karakeep"].head().Commit.Commit
}

// Reset puts everything back: the node's stacks and history, the drafts,
// the secrets and the hooks, and drops what a visitor added.
func TestDemoStacksReset(t *testing.T) {
	h := newDemoStacks(t)
	_, before := h.do("GET", "/api/stacks", nil)
	_, secretsBefore := h.do("GET", "/api/stacks/secrets", nil)

	h.run(stacks.ActionStop, stacks.Target("magpie", "mealie"), nil, "")
	h.do("DELETE", "/api/stacks/magpie/media/draft", nil)
	h.do("PUT", "/api/stacks/rook/linkding", map[string]any{"content": linkdingFile + "# a note\n", "revision": 0})
	h.do("DELETE", "/api/stacks/secrets/gluetun_wireguard_key", nil)
	h.do("PUT", "/api/stacks/secrets/new_one", map[string]string{"value": "x"})
	if code, b := h.do("POST", "/api/stacks/hooks", map[string]any{"url": "https://git.home.example/family/other.git", "branch": "main", "sender": "gitea"}); code != http.StatusCreated {
		t.Fatalf("create hook: %d %s", code, b)
	}
	if _, after := h.do("GET", "/api/stacks", nil); bytes.Equal(after, before) {
		t.Fatal("nothing changed")
	}

	if err := h.ds.Reset(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, after := h.do("GET", "/api/stacks", nil); !bytes.Equal(after, before) {
		t.Errorf("stacks after reset:\n%s\nwant\n%s", after, before)
	}
	var a, b struct{ Secrets []stacks.SecretItem }
	h.get("/api/stacks/secrets", &a)
	json.Unmarshal(secretsBefore, &b)
	if !slices.Equal(names(a.Secrets, func(s stacks.SecretItem) string { return s.Name }), names(b.Secrets, func(s stacks.SecretItem) string { return s.Name })) {
		t.Errorf("secrets after reset = %+v", a.Secrets)
	}
	var hooks struct{ Hooks []stacks.HookView }
	h.get("/api/stacks/hooks", &hooks)
	if len(hooks.Hooks) != 1 {
		t.Errorf("hooks after reset = %+v", hooks.Hooks)
	}
}

// The fake git server answers the one repository, and says what it has.
func TestDemoStacksFollowGit(t *testing.T) {
	h := newDemoStacks(t)
	var got struct{ SHA, Branch string }
	code, b := h.do("POST", "/api/stacks/magpie/media/sync/check", map[string]any{"url": demoRemote + ".git", "branch": "main", "path": "media/compose.yaml", "auth": map[string]string{"kind": "none"}})
	if code != http.StatusOK || json.Unmarshal(b, &got) != nil || got.SHA != demoRemoteTip.sha {
		t.Fatalf("check: %d %s", code, b)
	}
	code, b = h.do("POST", "/api/stacks/magpie/media/sync/check", map[string]any{"url": demoRemote + ".git", "branch": "main", "path": "nope/compose.yaml", "auth": map[string]string{"kind": "none"}})
	if code != http.StatusNotFound || !strings.Contains(string(b), "no_file") {
		t.Errorf("missing file: %d %s", code, b)
	}
	code, b = h.do("POST", "/api/stacks/magpie/media/sync/check", map[string]any{"url": "https://git.example/elsewhere.git", "branch": "main", "auth": map[string]string{"kind": "none"}})
	if code != http.StatusNotFound || !strings.Contains(string(b), "one repository") {
		t.Errorf("another remote: %d %s", code, b)
	}
}

// A restart (the admin's reset, the public demo's hourly one) puts the
// stacks back too, reading the simulated clock as it does.
func TestRestartResetsTheStacks(t *testing.T) {
	d, tp, _ := newDriver(t, Options{Seed: 1, At: DefaultAt})
	ds, err := NewStacks(t.Context(), StacksOptions{Path: filepath.Join(t.TempDir(), "demo-stacks.db"), Now: d.Now, Graph: tp.Graph, Inbox: tp.Inbox})
	if err != nil {
		t.Fatal(err)
	}
	defer ds.Close()
	d.OnRestart(func() error { return ds.Reset(t.Context()) })
	if _, err := ds.Node.Call(t.Context(), "rook", stackproto.VerbStop, stackproto.LifecycleRequest{Name: "linkding"}, nil); err != nil {
		t.Fatal(err)
	}
	if err := d.Restart(); err != nil {
		t.Fatal(err)
	}
	var st stackproto.Stack
	raw, err := ds.Node.Call(t.Context(), "rook", stackproto.VerbGet, stackproto.GetRequest{Stack: "linkding"}, nil)
	if err != nil || json.Unmarshal(raw, &st) != nil || st.Status != stackproto.StatusRunning {
		t.Fatalf("linkding after the restart: %s %v", raw, err)
	}
}

// Karakeep's alternative "Roll Karakeep back to 0.30.2" is stack.rollback
// on app:karakeep, which the simulator doesn't run. With the stacks'
// actions registered too, planning it gets the Demo Home's plain sentence,
// not the stack action's complaint about a missing commit; the stack
// action itself still checks its params and runs on a stack target.
func TestKarakeepRollbackAlternativeRefusesPlainly(t *testing.T) {
	d, tp, _ := newDriver(t, Options{Seed: 1, At: DefaultAt})
	ds, err := NewStacks(t.Context(), StacksOptions{Path: filepath.Join(t.TempDir(), "demo-stacks.db"), Now: d.Now, Graph: tp.Graph, Inbox: tp.Inbox})
	if err != nil {
		t.Fatal(err)
	}
	defer ds.Close()
	st, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "chadash.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	reg := action.NewRegistry()
	if err := reg.Register(ActionSource, d.Actions()...); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(stacks.ActionSource, d.GuardAlternatives(ds.Service.Actions())...); err != nil {
		t.Fatal(err)
	}
	e, err := action.New(t.Context(), action.Options{Store: st, Audit: audit.New(st), Registry: reg, Policy: action.OwnerOnly{}, Graph: tp.Graph})
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()

	alt := incident(t, tp, "karakeep-api-changed").Alternatives[0]
	if alt.ID != stacks.ActionRollback || alt.Target != "app:karakeep" {
		t.Fatalf("alternative = %s on %s", alt.ID, alt.Target)
	}
	_, err = e.Plan(t.Context(), demoOwner, action.PlanRequest{Action: alt.ID, Target: alt.Target})
	var ref *action.Refusal
	if !errors.As(err, &ref) || ref.Code != "unavailable" || ref.Message != "The Demo Home doesn't run this one. Update the Karakeep integration instead." {
		t.Fatalf("plan the alternative: %v", err)
	}

	// On its own target, stack.rollback still wants a commit, and plans with one.
	kk := stacks.Target("rook", "karakeep")
	if _, err := e.Plan(t.Context(), demoOwner, action.PlanRequest{Action: stacks.ActionRollback, Target: kk}); !errors.As(err, &ref) || ref.Code != "invalid" || !strings.Contains(ref.Message, "commit must be a commit hash") {
		t.Fatalf("rollback without a commit: %v", err)
	}
	if _, err := e.Plan(t.Context(), demoOwner, action.PlanRequest{Action: stacks.ActionRollback, Target: kk, Params: json.RawMessage(`{"commit":"zz"}`)}); !errors.As(err, &ref) || ref.Code != "invalid" {
		t.Fatalf("rollback with a bad commit: %v", err)
	}
	raw, err := ds.Node.Call(t.Context(), "rook", stackproto.VerbGet, stackproto.GetRequest{Stack: "karakeep"}, nil)
	var got stackproto.Stack
	if err != nil || json.Unmarshal(raw, &got) != nil {
		t.Fatal(err)
	}
	p, err := e.Plan(t.Context(), demoOwner, action.PlanRequest{Action: stacks.ActionRollback, Target: kk, Params: json.RawMessage(`{"commit":"` + got.History[1].Commit + `"}`)})
	if err != nil || p.Target != kk {
		t.Fatalf("rollback to 0.30.2 on its stack: %+v %v", p, err)
	}
}
