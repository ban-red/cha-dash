package stacks

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"dash.cha.sh/internal/auth"
	"dash.cha.sh/internal/store"
	"dash.cha.sh/internal/vault"
)

type noCaller struct{}

func (noCaller) Call(context.Context, string, string, any, func(json.RawMessage)) (json.RawMessage, error) {
	return nil, errors.New("no nodes here")
}

func sandboxService(t *testing.T, sandbox bool) (*Service, *store.Store, *vault.Vault) {
	t.Helper()
	st, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "chadash.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if _, err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	v, err := vault.New(st, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(Options{Store: st, Vault: v, Caller: noCaller{}, Nodes: func(context.Context) ([]Node, error) { return nil, nil }, Sandbox: sandbox})
	if err != nil {
		t.Fatal(err)
	}
	return s, st, v
}

// Reseed wipes what it holds, so only a sandboxed service (the Demo Home's
// private copy) does it: on the hub's own store it refuses and touches
// nothing.
func TestReseedOnlyInASandbox(t *testing.T) {
	s, _, v := sandboxService(t, false)
	if err := v.Put(t.Context(), secretPrefix+"real", []byte("x")); err != nil {
		t.Fatal(err)
	}
	if err := s.Reseed(t.Context(), Seed{}); !errors.Is(err, ErrNotSandboxed) {
		t.Fatalf("Reseed on the hub's own store: %v", err)
	}
	if got, err := v.Get(t.Context(), secretPrefix+"real"); err != nil || string(got) != "x" {
		t.Fatalf("the secret after a refused Reseed: %q %v", got, err)
	}
}

func TestReseedReplacesEverything(t *testing.T) {
	s, st, v := sandboxService(t, true)
	ctx := t.Context()
	for _, n := range []string{secretPrefix + "old", "stacksync/syn_x/credential", "stackhook/whk_x", "instance/i1/token"} {
		if err := v.Put(ctx, n, []byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.saveDraft(ctx, "n1", "old", "services: {}\n", "sam", SourceWeb, 0); err != nil {
		t.Fatal(err)
	}
	seed := Seed{
		Drafts:  []SeedDraft{{Node: "n1", Stack: "media", Content: "services:\n  web:\n    image: nginx\n", By: "alex"}},
		Secrets: map[string]string{"api_key": "fake"},
		Grants:  []SeedGrant{{Node: "n1", Stack: "media", Names: []string{"api_key"}}},
		Hooks:   []SeedHook{{ID: "whk_aaaaaaaaaaaaaaaaaaaaaaaaaa", URL: "https://git.home.example/family/stacks.git", Branch: "main", Sender: "forgejo"}},
	}
	if err := s.Reseed(ctx, seed); err != nil {
		t.Fatal(err)
	}
	names, _ := v.List(ctx)
	want := map[string]bool{secretPrefix + "api_key": true, "stackhook/whk_aaaaaaaaaaaaaaaaaaaaaaaaaa": true, "instance/i1/token": true}
	if len(names) != len(want) {
		t.Fatalf("vault = %v", names)
	}
	for _, n := range names {
		if !want[n] {
			t.Fatalf("vault = %v", names)
		}
	}
	if d, _ := s.draft(ctx, "n1", "old"); d != nil {
		t.Fatal("the old draft survived")
	}
	if d, _ := s.draft(ctx, "n1", "media"); d == nil || d.UpdatedBy != "alex" || d.Revision != 1 {
		t.Fatalf("seeded draft = %+v", d)
	}
	if g, _ := s.granted(ctx, "n1", "media"); !g["api_key"] {
		t.Fatalf("grants = %v", g)
	}
	var url string
	if err := st.Reader().QueryRowContext(ctx, `SELECT url FROM stack_hooks WHERE id = 'whk_aaaaaaaaaaaaaaaaaaaaaaaaaa'`).Scan(&url); err != nil || url != "https://git.home.example/family/stacks" {
		t.Fatalf("hook url = %q %v", url, err)
	}
}

// A sandboxed service copies each signed-in caller into its own users, so
// a hook it makes names who made it; outside a sandbox nothing is copied.
func TestSandboxCopiesTheCaller(t *testing.T) {
	for _, sandbox := range []bool{true, false} {
		s, st, _ := sandboxService(t, sandbox)
		mux := http.NewServeMux()
		s.Register(mux, func(h http.Handler) http.Handler { return h })
		// No identity in the context: nothing to copy, and the route still runs.
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), "GET", "/api/stacks/hooks", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("sandbox %v: %d %s", sandbox, rec.Code, rec.Body)
		}
		if !sandbox {
			continue
		}
		if err := s.mirrorUser(t.Context(), authUser("u_1", "sam")); err != nil {
			t.Fatal(err)
		}
		// Renamed, and a later account reusing the old name.
		if err := s.mirrorUser(t.Context(), authUser("u_1", "samantha")); err != nil {
			t.Fatal(err)
		}
		if err := s.mirrorUser(t.Context(), authUser("u_2", "samantha")); err != nil {
			t.Fatal(err)
		}
		var n int
		st.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM users`).Scan(&n)
		if n != 1 || s.username(t.Context(), "u_2") != "samantha" {
			t.Fatalf("users = %d, u_2 = %q", n, s.username(t.Context(), "u_2"))
		}
	}
}

func authUser(id, name string) auth.User { return auth.User{ID: id, Username: name, Role: "admin"} }
