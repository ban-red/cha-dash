package stacks

// The sandbox: the Demo Home runs this service against a store and vault of
// its own (internal/demo), so what a visitor saves there never reaches the
// hub's database, and a reset can wipe it.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"dash.cha.sh/internal/auth"
)

// Seed is what a sandboxed service starts with: drafts, stack secrets, the
// grants earlier deploys would have recorded, and deploy webhooks.
type Seed struct {
	Drafts  []SeedDraft
	Secrets map[string]string // name → value, stored as stacks/<name>
	Grants  []SeedGrant
	Hooks   []SeedHook
}

// SeedDraft is a saved, undeployed file.
type SeedDraft struct {
	Node, Stack, Content, By string
}

// SeedGrant records that deploys sent these secrets to a stack on a node.
type SeedGrant struct {
	Node, Stack string
	Names       []string
}

// SeedHook is a deploy webhook. ID is kept as given ("whk_…"), so fixtures
// stay stable; its secret is new each time.
type SeedHook struct {
	ID, URL, Branch, Sender string
}

// ErrNotSandboxed is Reseed on a service whose store is the hub's own.
var ErrNotSandboxed = errors.New("stacks: Reseed needs a sandboxed service (Options.Sandbox)")

// Reseed deletes every draft, grant, sync, hook and stack secret the
// service holds, then writes seed. Only a sandboxed service does it: on the
// hub's own store it would delete real work.
func (s *Service) Reseed(ctx context.Context, seed Seed) error {
	if !s.sandbox {
		return ErrNotSandboxed
	}
	if s.vault == nil {
		return errors.New("stacks: Reseed needs a vault")
	}
	names, err := s.vault.List(ctx)
	if err != nil {
		return err
	}
	for _, n := range names {
		if strings.HasPrefix(n, secretPrefix) || strings.HasPrefix(n, "stacksync/") || strings.HasPrefix(n, "stackhook/") {
			if err := s.vault.Delete(ctx, n); err != nil {
				return err
			}
		}
	}
	for _, table := range []string{"stack_drafts", "stack_secret_grants", "stack_syncs", "stack_hooks"} {
		if _, err := s.st.Writer().ExecContext(ctx, `DELETE FROM `+table); err != nil {
			return fmt.Errorf("stacks: reseed %s: %w", table, err)
		}
	}
	for _, d := range seed.Drafts {
		if _, err := s.saveDraft(ctx, d.Node, d.Stack, d.Content, d.By, SourceWeb, 0); err != nil {
			return fmt.Errorf("stacks: seed draft %s/%s: %w", d.Node, d.Stack, err)
		}
	}
	for _, name := range sortedKeys(seed.Secrets) {
		if !secretNameRE.MatchString(name) {
			return fmt.Errorf("stacks: seed secret %q: bad name", name)
		}
		if err := s.vault.Put(ctx, secretPrefix+name, []byte(seed.Secrets[name])); err != nil {
			return err
		}
	}
	for _, g := range seed.Grants {
		if err := s.grantSecrets(ctx, g.Node, g.Stack, g.Names); err != nil {
			return err
		}
	}
	for _, h := range seed.Hooks {
		raw, err := checkRemoteURL(h.URL)
		if err != nil {
			return fmt.Errorf("stacks: seed hook %s: %w", h.ID, err)
		}
		if err := s.vault.Put(ctx, hookSecretName(h.ID), []byte(newHookSecret())); err != nil {
			return err
		}
		at := s.now().UTC().Truncate(time.Millisecond).UnixMilli()
		if _, err := s.st.Writer().ExecContext(ctx, `INSERT INTO stack_hooks (id, url, branch, sender, created_by, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL, ?, 0)`,
			h.ID, normalizeURL(raw), h.Branch, h.Sender, at); err != nil {
			return fmt.Errorf("stacks: seed hook %s: %w", h.ID, err)
		}
	}
	return nil
}

// mirrorUsers copies each signed-in caller into a sandboxed store's users
// table before the handler runs. Syncs and hooks name their owner by a
// foreign key into it, and the hooks list shows the owner's name; the
// users themselves live in the hub's own store.
func (s *Service) mirrorUsers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if id, ok := auth.FromContext(r.Context()); ok && id.User.ID != "" {
			if err := s.mirrorUser(r.Context(), id.User); err != nil {
				s.log.Warn("stacks: copying the caller into the sandbox failed", "err", err)
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Service) mirrorUser(ctx context.Context, u auth.User) error {
	now := s.now().UnixMilli()
	// A name another ID held (a user deleted and made again) goes first:
	// usernames are unique.
	if _, err := s.st.Writer().ExecContext(ctx, `DELETE FROM users WHERE username = ? AND id != ?`, u.Username, u.ID); err != nil {
		return err
	}
	// The role is never read here (a sync's owner is checked against the
	// hub's own users), so every copy is an admin: one owner at a time is
	// the users table's rule, and ownership can move.
	_, err := s.st.Writer().ExecContext(ctx, `INSERT INTO users (id, username, role, created_at, updated_at) VALUES (?, ?, 'admin', ?, ?)
		ON CONFLICT (id) DO UPDATE SET username = excluded.username, updated_at = excluded.updated_at`,
		u.ID, u.Username, now, now)
	return err
}
