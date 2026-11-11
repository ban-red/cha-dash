package server

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"dash.cha.sh/internal/audit"
	"dash.cha.sh/internal/demo"
	"dash.cha.sh/internal/graph"
	"dash.cha.sh/internal/store"
	"dash.cha.sh/internal/topics"
)

// Reset puts the Demo Home back as it started: fixes undone, so the
// incident can be fixed again, and the boards back to an unsaved Home.
func TestDemoReset(t *testing.T) {
	wall := time.Now()
	drv, err := demo.New(topics.New(graph.New(), wall), demo.Options{Seed: 5, At: demo.DefaultAt, Clock: func() time.Time { return wall }})
	if err != nil {
		t.Fatal(err)
	}
	var st *store.Store
	e := newEnvWith(t, func(d *Deps) { d.Demo = drv; st = d.Store; d.Audit = audit.New(d.Store) })
	c := signIn(t, e)

	// A fix pressed and a board saved.
	const repair = "prowlarr-key-revoked"
	if err := drv.Fix(repair); err != nil {
		t.Fatal(err)
	}
	if drv.CanFix(repair) == nil {
		t.Fatal("the incident can still be fixed after its fix")
	}
	var boards struct{ Boards []struct{ ID string } }
	json.Unmarshal(mustBody(t, e.request(t, c, "GET", "/api/boards", nil, nil)), &boards)
	before := boards.Boards[0].ID
	save := map[string]any{"revision": 0, "format_version": 1, "layout": map[string]any{"items": []any{}}}
	if resp := e.request(t, c, "PUT", "/api/boards/"+before+"/layout", save, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("save: %d", resp.StatusCode)
	}

	resp := e.request(t, c, "POST", "/api/demo/reset", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reset: %d", resp.StatusCode)
	}
	if m := decode(t, resp); m["now"] != "2026-10-03T14:05:00Z" {
		t.Fatalf("reset answered %v, want the day's starting moment", m)
	}
	if err := drv.CanFix(repair); err != nil {
		t.Fatalf("after the reset the incident should be open to fix again: %v", err)
	}
	json.Unmarshal(mustBody(t, e.request(t, c, "GET", "/api/boards", nil, nil)), &boards)
	if len(boards.Boards) != 1 || boards.Boards[0].ID == before {
		t.Fatalf("boards after the reset: %+v, want one new Home", boards.Boards)
	}
	if m := decode(t, e.request(t, c, "GET", "/api/boards/"+boards.Boards[0].ID+"/layout", nil, nil)); m["revision"] != 0.0 {
		t.Fatalf("the new Home has a saved layout: %v", m)
	}
	if ev, ok := lastAudit(t, st, "demo.reset"); !ok || ev.Result != audit.OK || ev.Target != "demo:home" {
		t.Fatalf("no demo.reset audit event: %+v", ev)
	}
}

func mustBody(t *testing.T, resp *http.Response) []byte {
	t.Helper()
	defer resp.Body.Close()
	var raw json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		t.Fatal(err)
	}
	return raw
}
