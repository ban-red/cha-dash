package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"dash.cha.sh/internal/config"
)

// In demo mode Settings → Stacks has the Demo Home's stacks: the real
// stacks API over the simulated node, its drafts in a private store the
// hub's own database never sees, and POST /api/demo/reset puts them back.
func TestDemoModeServesStacks(t *testing.T) {
	dir := t.TempDir()
	cfg := testConfig(t, dir)
	cfg.Demo, cfg.DemoAt, cfg.DemoSeed = true, config.DefaultDemoAt, 1
	a, err := newApp(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	closed := false
	t.Cleanup(func() {
		if !closed {
			a.close()
		}
	})
	srv := httptest.NewServer(a.handler)
	t.Cleanup(srv.Close)
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Jar: jar}
	do := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequestWithContext(t.Context(), method, srv.URL+path, r)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", srv.URL)
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != want {
			t.Fatalf("%s %s: %d %s", method, path, resp.StatusCode, raw)
		}
		var out map[string]any
		json.Unmarshal(raw, &out)
		return out
	}
	do("POST", "/api/setup", map[string]string{"username": "owner", "password": "correct horse battery staple"}, 201)

	list := do("GET", "/api/stacks", nil, 200)
	nodes, _ := list["nodes"].([]any)
	if len(nodes) != 2 || nodes[0].(map[string]any)["node"] != "magpie" || nodes[1].(map[string]any)["node"] != "rook" || nodes[0].(map[string]any)["error"] != nil {
		t.Fatalf("stacks = %v", list)
	}
	if ids := a.actions.Registry().IDs(); !slices.Contains(ids, "stack.deploy") || !slices.Contains(ids, "pve.guest.restart") {
		t.Fatalf("actions = %v", ids)
	}

	// Karakeep's alternative "Roll Karakeep back to 0.30.2" shares the stack
	// action's ID on a target it doesn't take: it's refused plainly.
	planned := do("POST", "/api/actions/plan", map[string]string{"action": "stack.rollback", "target": "app:karakeep"}, 409)
	if e, _ := planned["error"].(map[string]any); e["code"] != "unavailable" || e["message"] != "The Demo Home doesn't run this one. Update the Karakeep integration instead." {
		t.Fatalf("plan the alternative = %v", planned)
	}

	// A draft goes to the private store, not the hub's.
	do("PUT", "/api/stacks/rook/linkding", map[string]any{"content": "services:\n  linkding:\n    image: sissbruecker/linkding:1.43\n", "revision": 0}, 200)
	var n int
	if err := a.store.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM stack_drafts`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("the hub's own store has %d drafts (%v)", n, err)
	}
	// The hooks list names who made a hook: the caller is copied into the
	// private store's users.
	made := do("POST", "/api/stacks/hooks", map[string]any{"url": "https://git.home.example/family/stacks-two.git", "branch": "main", "sender": "gitea"}, 201)
	if hook, _ := made["hook"].(map[string]any); hook["created_by"] != "owner" {
		t.Fatalf("hook = %v", made)
	}

	do("POST", "/api/demo/reset", nil, 200)
	if d := do("GET", "/api/stacks/rook/linkding", nil, 200); d["draft"] != nil {
		t.Fatalf("the draft survived the reset: %v", d["draft"])
	}
	if hooks, _ := do("GET", "/api/stacks/hooks", nil, 200)["hooks"].([]any); len(hooks) != 1 {
		t.Fatalf("hooks after reset = %v", hooks)
	}

	closed = true
	if err := a.close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "demo-stacks.db")); !os.IsNotExist(err) {
		t.Fatalf("the private store is still there: %v", err)
	}
}
