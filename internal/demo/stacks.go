package demo

// The Demo Home's owned stacks: the hub's real stacks service
// (internal/stacks) over a simulated node (stacknode.go), with its drafts,
// secrets, syncs and hooks in a database and vault of their own. Like the
// integrations' private graph, nothing a visitor does here reaches the
// hub's own store, and Reset puts it all back.

import (
	"context"
	"crypto/rand"
	"errors"
	"log/slog"
	"os"
	"time"

	"dash.cha.sh/internal/graph"
	"dash.cha.sh/internal/livedoc"
	"dash.cha.sh/internal/stacks"
	"dash.cha.sh/internal/store"
	"dash.cha.sh/internal/vault"
)

// StacksOptions configure the Demo Home's stacks.
type StacksOptions struct {
	// Path is the private database's file. Whatever is there is deleted
	// first: the simulated node starts afresh too.
	Path string
	// Now is the simulated clock (Driver.Now), for commits and drafts.
	Now func() time.Time
	// Graph and Inbox are the Demo Home's, for blast radii and the
	// stacks' Inbox items, as on a real hub.
	Graph *graph.Graph
	Inbox *livedoc.Doc
	Log   *slog.Logger
	// Pace is how long the simulated node takes over each step of a
	// deploy or a stop, so a task's steps can be watched. 0 is instant.
	Pace time.Duration
}

// DefaultStackPace is the pace `chadash serve --demo` runs at.
const DefaultStackPace = 700 * time.Millisecond

// Stacks is the Demo Home's stacks service and its simulated node.
type Stacks struct {
	// Service serves /api/stacks* and the stack actions.
	Service *stacks.Service
	Node    *StackNodes
	st      *store.Store
	path    string
}

// NewStacks opens the private store, seeds it and the simulated node, and
// returns the service over them.
func NewStacks(ctx context.Context, o StacksOptions) (*Stacks, error) {
	if o.Path == "" || o.Now == nil {
		return nil, errors.New("demo: the stacks need Path and Now")
	}
	removeDB(o.Path)
	st, err := store.Open(ctx, o.Path)
	if err != nil {
		return nil, err
	}
	if _, err := st.Migrate(ctx); err != nil {
		st.Close()
		return nil, err
	}
	// A key of its own, never written down: the private vault holds only
	// the Demo Home's fake values, and it starts again at each start.
	key := make([]byte, 32)
	rand.Read(key)
	v, err := vault.New(st, key)
	clear(key)
	if err != nil {
		st.Close()
		return nil, err
	}
	node := newStackNodes(o.Now, o.Pace)
	svc, err := stacks.New(stacks.Options{Store: st, Vault: v, Caller: node, Nodes: node.Nodes, Verbs: node.Verbs,
		Graph: o.Graph, Inbox: o.Inbox, Log: o.Log, Now: o.Now, Sandbox: true})
	if err != nil {
		st.Close()
		return nil, err
	}
	s := &Stacks{Service: svc, Node: node, st: st, path: o.Path}
	if err := s.Reset(ctx); err != nil {
		st.Close()
		return nil, err
	}
	return s, nil
}

// Reset puts the stacks back as they start: the simulated node's stacks
// and history, and the hub's drafts, secrets and hooks. Syncs and anything
// else a visitor made go.
func (s *Stacks) Reset(ctx context.Context) error {
	s.Node.reset()
	return s.Service.Reseed(ctx, stackHubSeed())
}

// Close closes the private store and deletes it.
func (s *Stacks) Close() error {
	err := s.st.Close()
	removeDB(s.path)
	return err
}

func removeDB(path string) {
	for _, suffix := range []string{"", "-wal", "-shm"} {
		_ = os.Remove(path + suffix)
	}
}
