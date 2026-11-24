package stacks

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"dash.cha.sh/internal/stackproto"
)

// stack.get lists what in a root stack's folder git doesn't hold, so the
// hub can say what Remove deletes for good: a bind-mounted data directory
// and a stray file, never the committed file or the .env files remove
// keeps. A directory holding only tracked files isn't listed.
func TestGetListsUntracked(t *testing.T) {
	n := newTestNode(t)
	n.deploy("media", v1, nil)
	dir := filepath.Join(n.root, "media")

	var st stackproto.Stack
	n.must("stack.get", stackproto.GetRequest{Stack: "media"}, &st)
	if len(st.Untracked) != 0 {
		t.Fatalf("a fresh stack has nothing untracked: %v", st.Untracked)
	}

	for _, f := range []string{"config/app.ini", "data/db/main.sqlite", "notes.txt", ".env", "db.env"} {
		p := filepath.Join(dir, filepath.FromSlash(f))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(f), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(dir, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	n.must("stack.get", stackproto.GetRequest{Stack: "media"}, &st)
	if want := []string{"config/", "data/", "notes.txt"}; !slices.Equal(st.Untracked, want) {
		t.Fatalf("untracked %v, want %v", st.Untracked, want)
	}
}

// untracked itself: a directory whose files are all tracked isn't listed,
// one with a single untracked file among tracked ones is.
func TestUntrackedDirectories(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"compose.yaml", "conf/a.yml", "conf/b.yml", "mixed/tracked.yml", "mixed/new.txt"} {
		p := filepath.Join(dir, filepath.FromSlash(f))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	tracked := map[string]bool{"media/compose.yaml": true, "media/conf/a.yml": true, "media/conf/b.yml": true, "media/mixed/tracked.yml": true}
	if got := untracked("media", dir, tracked); !slices.Equal(got, []string{"mixed/"}) {
		t.Fatalf("untracked %v, want [mixed/]", got)
	}
	if got := untracked("media", filepath.Join(dir, "missing"), tracked); got != nil {
		t.Fatalf("a missing folder lists %v", got)
	}
}
