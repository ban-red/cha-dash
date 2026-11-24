package stacks

import (
	"cmp"
	"context"
	"strings"

	"dash.cha.sh/internal/action"
	"dash.cha.sh/internal/msg"
	"dash.cha.sh/internal/nodeproto"
	"dash.cha.sh/internal/nodes"
	"dash.cha.sh/internal/stackproto"
)

// A node's own policy.yaml decides which verbs it serves (internal/node,
// Policy), and the node says so at hello: each verb and whether it's
// allowed (nodeproto.VerbInfo, kept in the node's record, which Settings →
// Nodes shows). The hub reads that here so the stack page can hide or
// disable what the node will refuse (StackDetail.Refuses), and so a plan
// refuses at once instead of after a typed confirm and a step-up.

// actionVerb is the node verb each stack action needs.
var actionVerb = map[string]string{
	ActionDeploy:   stackproto.VerbDeploy,
	ActionRedeploy: stackproto.VerbDeploy,
	ActionRollback: stackproto.VerbRollback,
	ActionAdopt:    stackproto.VerbAdopt,
	ActionUnadopt:  stackproto.VerbUnadopt,
	ActionStop:     stackproto.VerbStop,
	ActionStart:    stackproto.VerbStart,
	ActionRestart:  stackproto.VerbRestart,
	ActionDown:     stackproto.VerbDown,
	ActionRemove:   stackproto.VerbRemove,
	ActionUpdate:   stackproto.VerbUpdate,
	ActionMove:     stackproto.VerbMove,
}

// nodeRecords is what the nodes hub offers to read a node's record; the
// Caller in production is that hub.
type nodeRecords interface {
	Get(ctx context.Context, id string) (nodes.Record, error)
}

var _ nodeRecords = (*nodes.Hub)(nil)

// verbsOf is what node said it serves, or nil when the hub can't say.
func (s *Service) verbsOf(ctx context.Context, node string) []nodeproto.VerbInfo {
	if s.verbs != nil {
		return s.verbs(ctx, node)
	}
	if rs, ok := s.caller.(nodeRecords); ok {
		if rec, err := rs.Get(ctx, node); err == nil {
			return rec.Verbs
		}
	}
	return nil
}

// refusals maps each stack action node's policy refuses to its sentence.
// Nil when the hub can't know: a node that never listed its verbs, or a
// verb it didn't list (an older node), is left out.
func (s *Service) refusals(ctx context.Context, node string) map[string]string {
	verbs := s.verbsOf(ctx, node)
	if len(verbs) == 0 {
		return nil
	}
	byName := map[string]nodeproto.VerbInfo{}
	for _, v := range verbs {
		byName[v.Name] = v
	}
	var out map[string]string
	name := s.nodeName(ctx, node)
	for _, id := range sortedKeys(actionVerb) {
		v, ok := byName[actionVerb[id]]
		if !ok || v.Allowed {
			continue
		}
		if out == nil {
			out = map[string]string{}
		}
		out[id] = policySentence(name, cmp.Or(v.Policy, v.Name))
	}
	return out
}

// refusal is the sentence for one action, or "".
func (s *Service) refusal(ctx context.Context, node, id string) string {
	return s.refusals(ctx, node)[id]
}

// policySentence says a node's policy refuses perm ("stacks.remove"), and
// how to allow it when it's a stacks grant.
func policySentence(node, perm string) string {
	if grant, ok := strings.CutPrefix(perm, "stacks."); ok {
		return msg.New("stacks.policy_refuses", "node", node, "perm", perm, "grant", grant).Text()
	}
	return msg.New("stacks.policy_refuses_any", "node", node, "perm", perm).Text()
}

// withPolicy makes each def's preconditions refuse first when the target's
// node won't run its verb, so the plan says so before any confirm.
func (s *Service) withPolicy(defs []action.Def) []action.Def {
	for i := range defs {
		id, pre := defs[i].ID, defs[i].Preconditions
		if _, ok := actionVerb[id]; !ok {
			continue
		}
		defs[i].Preconditions = func(ctx context.Context, r action.Request) error {
			if node, _, ok := parseTarget(r.Target.ID); ok {
				if why := s.refusal(ctx, node, id); why != "" {
					return action.Unavailable(why, "")
				}
			}
			if pre == nil {
				return nil
			}
			return pre(ctx, r)
		}
	}
	return defs
}
