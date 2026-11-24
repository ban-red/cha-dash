package stacks

import (
	"strings"
	"testing"

	"dash.cha.sh/internal/action"
)

// POST …/validate with {"at": "<commit>"} checks an earlier version's file:
// the diff against the committed file and the plan are what rolling back
// to it changes, shown on the stack's page before the hold.
func TestValidateAnEarlierCommit(t *testing.T) {
	h := newHub(t)
	target := Target("local", "media")
	if w := h.do("PUT", "/api/stacks/secrets/db_password", map[string]string{"value": secretValue}); w.Code != 204 {
		t.Fatalf("set secret: %d", w.Code)
	}
	h.saveDraft("media", good)
	if _, task := h.run(ActionDeploy, target, ""); task.State != action.StateSucceeded {
		t.Fatalf("first deploy: %+v", task.Error)
	}
	next := strings.Replace(good, "nginx:1.27", "nginx:1.28", 1)
	h.saveDraft("media", next)
	if _, task := h.run(ActionDeploy, target, ""); task.State != action.StateSucceeded {
		t.Fatalf("second deploy: %+v", task.Error)
	}
	d := decode[StackDetail](t, h.do("GET", "/api/stacks/local/media", nil))
	if len(d.History) != 2 {
		t.Fatalf("history %+v", d.History)
	}
	first := d.History[1].Commit

	v := decode[Validation](t, h.do("POST", "/api/stacks/local/media/validate", map[string]string{"at": first[:7]}))
	if !v.OK || v.Plan == nil {
		t.Fatalf("the earlier file is valid and plans: %+v", v)
	}
	var removed, added bool
	for _, l := range v.Diff {
		removed = removed || (l.Op == "-" && strings.Contains(l.Text, "nginx:1.28"))
		added = added || (l.Op == "+" && strings.Contains(l.Text, "nginx:1.27"))
	}
	if !removed || !added {
		t.Fatalf("the diff goes from the committed file to the earlier one: %+v", v.Diff)
	}
	if strings.Contains(h.do("POST", "/api/stacks/local/media/validate", map[string]string{"at": first[:7]}).Body.String(), secretValue) {
		t.Fatal("the answer holds the secret")
	}

	for _, body := range []map[string]string{{"at": "XYZ"}, {"at": first[:7], "content": good}} {
		if w := h.do("POST", "/api/stacks/local/media/validate", body); w.Code != 422 {
			t.Errorf("%v: %d, want 422", body, w.Code)
		}
	}
	if w := h.do("POST", "/api/stacks/local/media/validate", map[string]string{"at": strings.Repeat("0", 40)}); w.Code < 400 {
		t.Errorf("an unknown commit: %d", w.Code)
	}
}
