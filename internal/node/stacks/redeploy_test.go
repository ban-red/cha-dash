package stacks

import (
	"context"
	"strings"
	"testing"

	"dash.cha.sh/internal/stackproto"
)

func (n *testNode) redeploy(stack, content string, hold ...string) stackproto.DeployResult {
	n.t.Helper()
	var res stackproto.DeployResult
	n.must("stack.deploy", stackproto.DeployRequest{Stack: stack, Content: content, By: "sam", Via: "web", Ref: "t_force", Force: true, Hold: hold}, &res)
	return res
}

// A forced re-deploy of the file that runs doesn't stop at "unchanged": it
// pulls every image again, recreates every container and holds them to the
// gate, as a commit that says so.
func TestForcedRedeployRecreatesTheSameFile(t *testing.T) {
	n := newTestNode(t)
	if res := n.deploy("media", v1, nil); res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("v1: %+v", res)
	}
	if res := n.deploy("media", v1, nil); res.Outcome != stackproto.OutcomeUnchanged {
		t.Fatalf("without force the same file is unchanged: %+v", res)
	}
	before := n.containerIDs("media")
	pulls := n.docker.Called("pull media web")
	// The tag moved in the registry since: the pull brings the new digest.
	moved := n.docker.Push("nginx:1.27")

	res := n.redeploy("media", v1)
	if res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("forced: %s: %s", res.Outcome, res.Reason)
	}
	if len(res.Plan.Services) != 1 || res.Plan.Services[0].Action != stackproto.ActionRecreate || !res.Plan.Services[0].Pull ||
		res.Plan.Services[0].Reason != "forced re-deploy" || res.Plan.RecreateAll {
		t.Errorf("plan %+v", res.Plan)
	}
	if n.docker.Called("pull media web") != pulls+1 {
		t.Error("a forced re-deploy pulls every image again")
	}
	if n.docker.Called("up media --force-recreate") != 1 {
		t.Error("a forced re-deploy recreates every container")
	}
	if after := n.containerIDs("media"); after["web"] == before["web"] {
		t.Errorf("web kept its container %s", after["web"])
	}
	refs, _ := n.docker.ImageRefs(context.Background(), "media")
	if refs["web"] != moved {
		t.Errorf("web runs %q, want the pulled %q", refs["web"], moved)
	}
	h := n.history("media")
	if len(h) != 2 || !strings.HasPrefix(h[0], "deploy Redeploy media: recreate web · by sam via web · t_force") {
		t.Errorf("history %q", h)
	}
	// The attempt still records what ran before it, for a rollback.
	if got := previousImages(headCommit(t, n.root, 0).Message)["web"]; got != digestOf("nginx:1.27") {
		t.Errorf("Chadash-Previous-Image = %q", got)
	}
	// Recreated even when nothing moved in the registry.
	before = n.containerIDs("media")
	if res := n.redeploy("media", v1); res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("again: %+v", res)
	}
	if after := n.containerIDs("media"); after["web"] == before["web"] {
		t.Error("the second forced re-deploy kept the container")
	}
}

// A forced re-deploy whose freshly pulled image fails the gate rolls back
// on its own to the digest that ran, as any deploy does.
func TestForcedRedeployRollsBackOnAFailedGate(t *testing.T) {
	n := newTestNode(t)
	if res := n.deploy("media", v1, nil); res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("v1: %+v", res)
	}
	n.docker.Push("nginx:1.27", "unhealthy")
	res := n.redeploy("media", v1)
	if res.Outcome != stackproto.OutcomeRolledBack || !strings.Contains(res.Reason, "is unhealthy") || res.RollbackCommit == "" {
		t.Fatalf("%s: %s", res.Outcome, res.Reason)
	}
	_, sum, _ := strings.Cut(digestOf("nginx:1.27"), "@")
	if got := n.docker.Running("media")["web"]; got != "nginx:1.27@"+sum {
		t.Errorf("after the rollback web runs %q, want v1 pinned to the digest it ran", got)
	}
	h := n.history("media")
	if len(h) != 3 || !strings.HasPrefix(h[0], "rollback Roll back media: ") || !strings.Contains(h[0], "(pinned web)") ||
		!strings.HasPrefix(h[1], "deploy Redeploy media: recreate web") {
		t.Errorf("history %q", h)
	}
}

// A held service is recreated on the image it runs, never pulled.
func TestForcedRedeployKeepsHeldServices(t *testing.T) {
	twoDB := strings.Replace(v1, "x-chadash:", "  db:\n    image: postgres:17\nx-chadash:", 1)
	n := newTestNode(t)
	if res := n.deploy("media", twoDB, nil); res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("first: %+v", res)
	}
	n.docker.Push("postgres:17")
	n.docker.Reset()
	before := n.containerIDs("media")
	res := n.redeploy("media", twoDB, "db")
	if res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("forced: %+v", res)
	}
	for _, s := range res.Plan.Services {
		if s.Action != stackproto.ActionRecreate || s.Pull != (s.Name == "web") {
			t.Errorf("plan for %s: %+v", s.Name, s)
		}
	}
	if n.docker.Called("pull ") != 1 || n.docker.Called("pull media web") != 1 {
		t.Error("only web is pulled; db is held")
	}
	_, sum, _ := strings.Cut(digestOf("postgres:17"), "@")
	if got := n.docker.Running("media")["db"]; got != "postgres:17@"+sum {
		t.Errorf("db runs %q, want the digest it ran", got)
	}
	if after := n.containerIDs("media"); after["db"] == before["db"] || after["web"] == before["web"] {
		t.Errorf("every container is recreated: %v → %v", before, after)
	}
}
