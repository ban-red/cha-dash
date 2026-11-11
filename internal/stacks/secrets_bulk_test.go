package stacks

import (
	"strings"
	"testing"

	"dash.cha.sh/internal/vault"
)

// TestPutSecretsBulk: the bulk editor sets many secrets in one request, and
// a bad name, an empty value or an oversize value anywhere writes nothing.
func TestPutSecretsBulk(t *testing.T) {
	h := newHub(t)
	if w := h.do("PUT", "/api/stacks/secrets", map[string]any{"secrets": map[string]string{"db_password": secretValue, "api.key": otherValue}}); w.Code != 204 {
		t.Fatalf("bulk set: %d %s", w.Code, w.Body)
	}
	list := h.do("GET", "/api/stacks/secrets", nil).Body.String()
	for _, n := range []string{"db_password", "api.key"} {
		if !strings.Contains(list, `"`+n+`"`) {
			t.Fatalf("%s not listed: %s", n, list)
		}
	}
	if strings.Contains(list, secretValue) || strings.Contains(list, otherValue) {
		t.Fatalf("a value left the hub: %s", list)
	}

	for name, body := range map[string]map[string]string{
		"bad name":    {"fresh_one": "x", "-bad": "y"},
		"empty value": {"fresh_one": "x", "empty": ""},
		"too large":   {"fresh_one": "x", "huge": strings.Repeat("a", vault.MaxValueSize+1)},
	} {
		w := h.do("PUT", "/api/stacks/secrets", map[string]any{"secrets": body})
		if w.Code != 422 {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		if strings.Contains(h.do("GET", "/api/stacks/secrets", nil).Body.String(), "fresh_one") {
			t.Fatalf("%s: a valid secret was written beside an invalid one", name)
		}
	}
	if w := h.do("PUT", "/api/stacks/secrets", map[string]any{"secrets": map[string]string{}}); w.Code != 422 {
		t.Fatalf("empty set: %d", w.Code)
	}
}
