package stacks

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"dash.cha.sh/internal/action"
	"dash.cha.sh/internal/stackproto"
)

func stepLabels(p *action.Plan) string {
	var out []string
	for _, s := range p.Steps {
		out = append(out, s.Label)
	}
	return strings.Join(out, "\n")
}

func (h *hubEnv) history(name string) []stackproto.Commit {
	h.t.Helper()
	return decode[struct{ History []stackproto.Commit }](h.t, h.do("GET", "/api/stacks/local/"+name, nil)).History
}

// stack.redeploy with no draft deploys the committed file again, where
// stack.deploy refuses: the plan says every container is recreated and
// every image pulled again, then the gate and the rollback; the node's
// commit says Redeploy.
func TestRedeployTheCommittedFile(t *testing.T) {
	h := newHub(t)
	target := Target("local", "media")
	plain := strings.Replace(good, "${secret:db_password}", "plain", 1)
	h.saveDraft("media", plain)
	if _, task := h.run(ActionDeploy, target, ""); task.State != action.StateSucceeded {
		t.Fatalf("deploy: %+v", task.Error)
	}
	head := h.history("media")[0].Commit
	if _, err := h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionDeploy, Target: target}); err == nil {
		t.Fatal("stack.deploy without a draft should refuse")
	}
	h.docker.Reset()
	p, task := h.run(ActionRedeploy, target, "")
	if task.State != action.StateSucceeded {
		t.Fatalf("redeploy: %+v", task.Error)
	}
	if p.Tier != action.T2 || p.Label != "Force re-deploy media" || p.Undo == nil || p.Undo.Action != ActionRollback || !strings.Contains(string(p.Undo.Params), head) {
		t.Errorf("plan %+v", p)
	}
	steps := stepLabels(p)
	for _, want := range []string{
		"Deploy the file media runs now, unchanged, as a new commit",
		"Pull every image again, even where the tag is the same: nginx:1.27",
		"Recreate every container, changed or not: web",
		"every container must stay up for 20s",
		"roll back on its own",
	} {
		if !strings.Contains(steps, want) {
			t.Errorf("steps lack %q:\n%s", want, steps)
		}
	}
	if h.docker.Called("pull media web") != 1 || h.docker.Called("up media --force-recreate") != 1 {
		t.Errorf("the node should pull and recreate: pulls %d, forced ups %d", h.docker.Called("pull media web"), h.docker.Called("up media --force-recreate"))
	}
	hist := h.history("media")
	if len(hist) != 2 || hist[0].Kind != stackproto.KindDeploy || !strings.HasPrefix(hist[0].Subject, "Redeploy media: recreate web") {
		t.Errorf("history %+v", hist)
	}
}

// With a saved draft, stack.redeploy deploys the draft, forced, and
// clears it as a deploy does.
func TestRedeployADraft(t *testing.T) {
	h := newHub(t)
	target := Target("local", "media")
	plain := strings.Replace(good, "${secret:db_password}", "plain", 1)
	h.saveDraft("media", plain)
	h.run(ActionDeploy, target, "")
	h.saveDraft("media", plain) // the same as what runs: stack.deploy says nothing to deploy
	p, task := h.run(ActionRedeploy, target, "")
	if task.State != action.StateSucceeded {
		t.Fatalf("redeploy: %+v", task.Error)
	}
	if !strings.Contains(stepLabels(p), "Deploy the saved draft of media") {
		t.Errorf("steps:\n%s", stepLabels(p))
	}
	if d, _ := h.svc.draft(t.Context(), "local", "media"); d != nil {
		t.Error("the deployed draft should be cleared")
	}
	if h.docker.Called("up media --force-recreate") != 1 {
		t.Error("the draft should go out forced")
	}
}

// A forced re-deploy whose pulled image fails the gate rolls back on its
// own, and the task says so.
func TestRedeployRollsBack(t *testing.T) {
	h := newHub(t)
	target := Target("local", "media")
	h.saveDraft("media", strings.Replace(good, "${secret:db_password}", "plain", 1))
	h.run(ActionDeploy, target, "")
	h.docker.Push("nginx:1.27", "unhealthy")
	_, task := h.run(ActionRedeploy, target, "")
	if task.State != action.StateFailed || task.Error == nil || task.Error.Code != "rolled_back" {
		t.Fatalf("task %+v", task)
	}
	if hist := h.history("media"); len(hist) != 3 || hist[0].Kind != stackproto.KindRollback || !strings.HasPrefix(hist[1].Subject, "Redeploy media") {
		t.Errorf("history %+v", hist)
	}
}

func TestRedeployRefusals(t *testing.T) {
	h := newHub(t)
	code := func(target string) (string, error) {
		_, err := h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionRedeploy, Target: target})
		if r, ok := errors.AsType[*action.Refusal](err); ok {
			return r.Code, err
		}
		return "", err
	}
	if c, err := code(Target("local", "media")); c != "not_found" {
		t.Errorf("no stack: %v", err)
	}
	// Running, but not adopted.
	mustWrite(t, filepath.Join(h.root, "notes", "compose.yaml"), "services:\n  app:\n    image: nginx:1\n")
	if c, err := code(Target("local", "notes")); c != "precondition" || !strings.Contains(err.Error(), "Adopt it first") {
		t.Errorf("unmanaged: %v", err)
	}
	// Edited outside Cha Dash.
	plain := strings.Replace(good, "${secret:db_password}", "plain", 1)
	h.saveDraft("media", plain)
	h.run(ActionDeploy, Target("local", "media"), "")
	mustWrite(t, filepath.Join(h.root, "media", "compose.yaml"), plain+"# edited\n")
	if c, err := code(Target("local", "media")); c != "precondition" || !strings.Contains(err.Error(), "edited outside Cha Dash") {
		t.Errorf("drift: %v", err)
	}
}
