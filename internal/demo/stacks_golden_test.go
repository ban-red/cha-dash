package demo

import (
	"bytes"
	"encoding/json"
	"flag"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var updateStacks = flag.Bool("update-stacks", false, "rewrite testdata/stacks from the Demo Home's stacks API")

// stackFixtures are what the web's tests read (web/test/demo-stacks.test.ts):
// the stacks API's answers on the Demo Home at 14:05, as the hub serves
// them. Regenerate after changing the seed:
//
//	go test ./internal/demo -run TestStackFixtures -update-stacks
var stackFixtures = []struct{ file, method, path, body string }{
	{"list.json", "GET", "/api/stacks", ""},
	{"media.json", "GET", "/api/stacks/magpie/media", ""},
	{"media-validate.json", "POST", "/api/stacks/magpie/media/validate", "draft"},
	{"media-sync.json", "GET", "/api/stacks/magpie/media/sync", ""},
	{"karakeep.json", "GET", "/api/stacks/rook/karakeep", ""},
	{"karakeep-validate.json", "POST", "/api/stacks/rook/karakeep/validate", "committed"},
	{"chadash.json", "GET", "/api/stacks/rook/chadash", ""},
	{"chadash-validate.json", "POST", "/api/stacks/rook/chadash/validate", "committed"},
	{"secrets.json", "GET", "/api/stacks/secrets", ""},
	{"hooks.json", "GET", "/api/stacks/hooks", ""},
	{"syncs.json", "GET", "/api/stacks/syncs", ""},
}

func TestStackFixtures(t *testing.T) {
	h := newDemoStacks(t)
	for _, f := range stackFixtures {
		var body any
		// The page checks what its editor shows: the draft, or the
		// committed file when there's none.
		if f.body != "" {
			parts := strings.Split(f.path, "/") // /api/stacks/{node}/{stack}/validate
			d := h.detail(parts[3], parts[4])
			content := d.Content
			if f.body == "draft" {
				content = d.Draft.Content
			}
			body = map[string]string{"content": content}
		}
		code, b := h.do(f.method, f.path, body)
		if code != http.StatusOK {
			t.Fatalf("%s %s: %d %s", f.method, f.path, code, b)
		}
		got := normalizeFixture(t, b)
		file := filepath.Join("testdata", "stacks", f.file)
		if *updateStacks {
			if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(file, got, 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		want, err := os.ReadFile(file)
		if err != nil {
			t.Fatalf("%v (run with -update-stacks)", err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s is out of date: run go test ./internal/demo -run TestStackFixtures -update-stacks", file)
		}
	}
}

// normalizeFixture indents b and pins the vault's own write times, the one
// clock the stacks service doesn't take from the Demo Home's.
func normalizeFixture(t *testing.T, b []byte) []byte {
	t.Helper()
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if m, ok := v.(map[string]any); ok {
		if secrets, ok := m["secrets"].([]any); ok {
			for _, s := range secrets {
				if s, ok := s.(map[string]any); ok && s["updated_at"] != nil {
					s["updated_at"] = stacksAt.Format(time.RFC3339)
				}
			}
		}
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}
