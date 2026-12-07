package stacks

import (
	"cmp"
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"dash.cha.sh/internal/authz"
	"dash.cha.sh/internal/httpx"
	"dash.cha.sh/internal/msg"
	"dash.cha.sh/internal/stackproto"
	"dash.cha.sh/internal/vault"
)

// Stack secrets as a list: each one the vault holds and each one a stack
// references but the vault doesn't, with the stacks that use it, so
// Settings → Stacks can say what a delete breaks and offer to set a
// missing one (GET and DELETE /api/stacks/secrets…).

// SecretUse is a stack whose committed file or draft references a secret.
type SecretUse struct {
	Node     string `json:"node"`
	NodeName string `json:"node_name,omitempty"`
	Stack    string `json:"stack"`
}

// SecretItem is one row of GET /api/stacks/secrets. Never a value.
type SecretItem struct {
	Name      string      `json:"name"`
	Set       bool        `json:"set"`
	UpdatedAt *time.Time  `json:"updated_at,omitempty"`
	UsedBy    []SecretUse `json:"used_by"`
}

// secretUses maps each secret name to the stacks that reference it: the
// committed file of each managed stack (the node's list names them) and
// each draft the hub holds. It never fails the list. A node that is
// offline or doesn't answer, or is too old to name a file's secrets,
// counts by what the hub's deploys sent its stacks (stack_secret_grants),
// so a delete still warns about a stack the hub can't read right now.
func (s *Service) secretUses(ctx context.Context) map[string][]SecretUse {
	ns, err := s.nodes(ctx)
	if err != nil {
		s.log.Warn("stacks: list nodes for secret use", "err", err)
		return map[string][]SecretUse{}
	}
	per := make([]map[string][]SecretUse, len(ns))
	var wg sync.WaitGroup
	for i, n := range ns {
		wg.Go(func() { per[i] = s.nodeSecretUses(ctx, n) })
	}
	wg.Wait()
	out := map[string][]SecretUse{}
	for _, m := range per {
		for name, uses := range m {
			out[name] = append(out[name], uses...)
		}
	}
	for name := range out {
		slices.SortFunc(out[name], func(a, b SecretUse) int {
			return cmp.Or(strings.Compare(cmp.Or(a.NodeName, a.Node), cmp.Or(b.NodeName, b.Node)), strings.Compare(a.Stack, b.Stack))
		})
	}
	return out
}

func (s *Service) nodeSecretUses(ctx context.Context, n Node) map[string][]SecretUse {
	refs := map[string]map[string]bool{} // stack → names
	add := func(stack string, names []string) {
		for _, name := range names {
			if !secretNameRE.MatchString(name) {
				continue
			}
			if refs[stack] == nil {
				refs[stack] = map[string]bool{}
			}
			refs[stack][name] = true
		}
	}
	if drafts, err := s.drafts(ctx, n.ID); err == nil {
		for stack, d := range drafts {
			add(stack, secretRefs(d.Content))
		}
	} else {
		s.log.Warn("stacks: list drafts for secret use", "node", n.ID, "err", err)
	}
	grants := func() map[string][]string {
		g, err := s.nodeGrants(ctx, n.ID)
		if err != nil {
			s.log.Warn("stacks: read secret grants for secret use", "node", n.ID, "err", err)
		}
		return g
	}
	listed := false
	if n.Online {
		var list stackproto.ListResponse
		if err := s.call(ctx, n.ID, stackproto.VerbList, stackproto.ListRequest{}, &list, s.timeout, nil); err == nil {
			listed = true
			// A node older than secret_names leaves them out for every
			// stack: what deploys sent each listed stack stands in.
			names := slices.ContainsFunc(list.Stacks, func(st stackproto.Summary) bool { return len(st.SecretNames) > 0 })
			var g map[string][]string
			if !names {
				g = grants()
			}
			for _, st := range list.Stacks {
				if names {
					add(st.Name, st.SecretNames)
				} else {
					add(st.Name, g[st.Name])
				}
			}
		} else {
			s.log.Warn("stacks: list a node's stacks for secret use", "node", n.ID, "err", err)
		}
	}
	if !listed {
		for stack, names := range grants() {
			add(stack, names)
		}
	}
	out := map[string][]SecretUse{}
	for stack, names := range refs {
		for name := range names {
			out[name] = append(out[name], SecretUse{Node: n.ID, NodeName: n.Name, Stack: stack})
		}
	}
	return out
}

// nodeGrants is every stack's granted secret names on a node.
func (s *Service) nodeGrants(ctx context.Context, node string) (map[string][]string, error) {
	out := map[string][]string{}
	rows, err := s.st.Reader().QueryContext(ctx, `SELECT stack, name FROM stack_secret_grants WHERE node = ?`, node)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var stack, name string
		if err := rows.Scan(&stack, &name); err != nil {
			return out, err
		}
		out[stack] = append(out[stack], name)
	}
	return out, rows.Err()
}

// secretTimes is when each stack secret was last set, read from the vault's
// table (the vault's API has names and values only). A failure leaves the
// times out: they're a hint, never the list.
func (s *Service) secretTimes(ctx context.Context) map[string]time.Time {
	out := map[string]time.Time{}
	if s.vault == nil {
		return out
	}
	rows, err := s.st.Reader().QueryContext(ctx, `SELECT name, updated_at FROM vault_secrets WHERE substr(name, 1, 7) = 'stacks/'`)
	if err != nil {
		s.log.Warn("stacks: read secret times", "err", err)
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var at int64
		if rows.Scan(&name, &at) == nil {
			out[strings.TrimPrefix(name, secretPrefix)] = time.UnixMilli(at).UTC()
		}
	}
	if err := rows.Err(); err != nil {
		s.log.Warn("stacks: iterate secret times", "err", err)
	}
	return out
}

// handleSecrets is GET /api/stacks/secrets: {secrets: [SecretItem]}, sorted
// by name. A name a stack references that the vault doesn't hold is listed
// with set false.
func (s *Service) handleSecrets(w http.ResponseWriter, r *http.Request) {
	have, err := s.secretNames(r.Context())
	if err != nil {
		s.log.Error("stacks: list secrets", "err", err)
		httpx.Say(w, http.StatusInternalServerError, "internal", msg.New("hub.internal_error"))
		return
	}
	uses := s.secretUses(r.Context())
	times := s.secretTimes(r.Context())
	names := map[string]bool{}
	for n := range have {
		names[n] = true
	}
	for n := range uses {
		names[n] = true
	}
	out := []SecretItem{}
	for _, n := range sortedKeys(names) {
		it := SecretItem{Name: n, Set: have[n], UsedBy: uses[n]}
		if it.UsedBy == nil {
			it.UsedBy = []SecretUse{}
		}
		if at, ok := times[n]; ok && it.Set {
			it.UpdatedAt = &at
		}
		out = append(out, it)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"secrets": out})
}

// handleDeleteSecret is DELETE /api/stacks/secrets/{name}. A secret a stack
// uses answers 409 secret_in_use, naming the stacks, unless ?force=1: its
// value can't be read back, so a delete by mistake is for good.
func (s *Service) handleDeleteSecret(w http.ResponseWriter, r *http.Request) {
	name, ok := s.secretName(w, r)
	if !ok {
		return
	}
	force := r.URL.Query().Get("force") == "1"
	// Read even when forced, so the audit record says what the override broke.
	uses := s.secretUses(r.Context())[name]
	if !force && len(uses) > 0 {
		stacks := make([]map[string]string, len(uses))
		for i, u := range uses {
			stacks[i] = map[string]string{"node": u.Node, "stack": u.Stack}
		}
		httpx.WriteJSON(w, http.StatusConflict, map[string]any{
			"error":  httpx.Detail("secret_in_use", msg.New("stacks.secret_in_use", "name", name, "stacks", usesText(uses))),
			"stacks": stacks,
		})
		return
	}
	if err := s.vault.Delete(r.Context(), secretPrefix+name); err != nil && !errors.Is(err, vault.ErrNotFound) {
		s.log.Error("stacks: delete secret", "name", name, "err", err)
		httpx.Say(w, http.StatusInternalServerError, "internal", msg.New("hub.internal_error"))
		return
	}
	params := map[string]any{"name": name}
	if force {
		params["force"] = true
		if len(uses) > 0 {
			params["used_by"] = usesText(uses)
		}
	}
	s.Audit.Change(r, "settings.stacks.secret.delete", "secret:"+secretPrefix+name, params, authz.T1, nil)
	w.WriteHeader(http.StatusNoContent)
}

// usesText names stacks in a sentence: "media on jupiter and dns on
// saturn".
func usesText(uses []SecretUse) string {
	parts := make([]string, len(uses))
	for i, u := range uses {
		parts[i] = u.Stack + " on " + cmp.Or(u.NodeName, u.Node)
	}
	return andList(parts)
}

func andList(parts []string) string {
	switch len(parts) {
	case 0:
		return ""
	case 1:
		return parts[0]
	}
	return strings.Join(parts[:len(parts)-1], ", ") + " and " + parts[len(parts)-1]
}
