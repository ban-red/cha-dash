package demo

import (
	"context"
	"encoding/json"
	"net/http"

	"dash.cha.sh/internal/action"
	"dash.cha.sh/internal/topics"
	"dash.cha.sh/sim"
)

// GuardAlternatives wraps the hub's own Defs (the stacks' actions) for the
// Demo Home. An incident's alternative can share an ID with one of them
// while naming a target they don't take: Karakeep's "Roll Karakeep back to
// 0.30.2" is stack.rollback on app:karakeep, with no commit. The simulator
// doesn't run alternatives, so planning one is refused with a plain
// sentence that points at the incident's suggested action, before the
// action's own checks (its params, then its target) can say something
// stranger.
//
// It refuses in the Def's Resolve, so a Def without one (the engine reads
// its target from the graph) is left as it is; every stack action has one.
// The engine checks params before anything sees the target, so a Def with
// params gets a schema that passes empty params and leaves the real check
// to its preconditions, which run only once the target resolved as one of
// the Def's own.
func (d *Driver) GuardAlternatives(defs []action.Def) []action.Def {
	out := make([]action.Def, len(defs))
	for i, def := range defs {
		resolve, pre, schema := def.Resolve, def.Preconditions, def.Params
		if resolve != nil {
			def.Resolve = func(ctx context.Context, target string) (action.Target, error) {
				if why, ok := d.alternativeOnly(def.ID, target); ok {
					return action.Target{}, action.Unavailable(why, "")
				}
				return resolve(ctx, target)
			}
		}
		if schema != nil {
			def.Params = lenientParams{schema}
			def.Preconditions = func(ctx context.Context, req action.Request) error {
				m := map[string]any{}
				_ = json.Unmarshal(req.Params, &m)
				if errs := schema.Validate(m); len(errs) > 0 {
					return &action.Refusal{Status: http.StatusUnprocessableEntity, Code: "invalid", Message: errs[0].Message, Fields: errs}
				}
				if pre == nil {
					return nil
				}
				return pre(ctx, req)
			}
		}
		out[i] = def
	}
	return out
}

// alternativeOnly says whether id on target is only ever an open
// incident's alternative, never its suggested action, and the sentence
// that refuses it.
func (d *Driver) alternativeOnly(id, target string) (string, bool) {
	_, doc := d.t.Inbox.Snapshot()
	items, _ := doc[topics.Incidents].(map[string]json.RawMessage)
	why, found := "", false
	for _, raw := range items {
		var in sim.Incident
		if json.Unmarshal(raw, &in) != nil || in.Status != sim.StatusOpen {
			continue
		}
		if in.Suggested.ID == id && in.Suggested.Target == target {
			return "", false
		}
		for _, alt := range in.Alternatives {
			if alt.ID != id || alt.Target != target {
				continue
			}
			found = true
			if in.Suggested.Label != "" && why == "" {
				why = "The Demo Home doesn't run this one. " + in.Suggested.Label + " instead."
			}
		}
	}
	if found && why == "" {
		why = "The Demo Home doesn't run this one."
	}
	return why, found
}

// lenientParams is a schema that lets empty params through, so a target
// can be refused first; GuardAlternatives checks them in preconditions.
type lenientParams struct{ action.Schema }

func (p lenientParams) Validate(params map[string]any) []action.FieldError {
	if len(params) == 0 {
		return nil
	}
	return p.Schema.Validate(params)
}
