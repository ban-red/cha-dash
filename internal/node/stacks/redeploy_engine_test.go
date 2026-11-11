//go:build engine

package stacks

import (
	"testing"

	"dash.cha.sh/internal/stackproto"
	"dash.cha.sh/internal/testengine"
)

// A forced re-deploy through the real Compose SDK: the same file, a tag
// moved in the registry since. The image is pulled again and the
// container recreated (up --force-recreate), where a plain deploy says
// unchanged and leaves it.
func TestEngineForcedRedeploy(t *testing.T) {
	e := testengine.New(t)
	reg := e.Registry()
	ref := reg.Ref("app", "1")
	e.Push(reg, ref, testengine.Healthy, "1")
	n := engineNode(t, e)
	stack := e.Project("app")
	if res := n.deploy(stack, appFile(ref), nil); res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("v1: %s: %s", res.Outcome, res.Reason)
	}
	moved := e.Push(reg, ref, testengine.Healthy, "2")
	before := projectContainers(t, e, stack)
	if res := n.deploy(stack, appFile(ref), nil); res.Outcome != stackproto.OutcomeUnchanged {
		t.Fatalf("without force: %s: %s", res.Outcome, res.Reason)
	}
	res := n.redeploy(stack, appFile(ref))
	if res.Outcome != stackproto.OutcomeDeployed {
		t.Fatalf("forced: %s: %s", res.Outcome, res.Reason)
	}
	after := projectContainers(t, e, stack)
	if len(after) != 1 || len(before) != 1 || after[0] == before[0] {
		t.Errorf("the container should be new: %v → %v", before, after)
	}
	ctx, cancel := e.Ctx()
	defer cancel()
	refs, err := n.m.docker.ImageRefs(ctx, stack)
	if err != nil {
		t.Fatal(err)
	}
	if digestPart(refs["web"]) != digestPart(moved) {
		t.Errorf("web runs %q, want the pulled %q", refs["web"], moved)
	}
	if h := n.history(stack); len(h) != 2 || h[0][:len("deploy Redeploy ")] != "deploy Redeploy " {
		t.Errorf("history %q", h)
	}
}
