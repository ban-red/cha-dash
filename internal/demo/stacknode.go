package demo

// The Demo Home's chadash-node, simulated. It answers the stack verbs of
// internal/stackproto from state it keeps in memory, so the hub's real
// stacks service (internal/stacks) runs over it unchanged: drafts, the
// secrets' used_by, validate's plan and diff, and every stack action go
// through the same code as on a real hub, and nothing touches an engine.
//
// It plays two nodes, rook (the hub's host) and magpie (the Unraid box),
// seeded by stackseed.go. Its containers are its own: stopping a stack
// here doesn't change the Home Graph, which the simulator owns.

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	"go.yaml.in/yaml/v3"

	"dash.cha.sh/internal/nodeproto"
	"dash.cha.sh/internal/nodes"
	"dash.cha.sh/internal/stackproto"
	"dash.cha.sh/internal/stacks"
)

// StackNodes is the simulated node, as a nodes.Caller.
type StackNodes struct {
	now  func() time.Time
	pace time.Duration // between a long verb's steps; 0 in tests

	mu     sync.Mutex
	nodes  map[string]*simNode
	latest map[string]int // image → the registry's generation of its tag now
}

var _ nodes.Caller = (*StackNodes)(nil)

type simNode struct {
	id, name, root string
	allow          []string // the policy's stacks.allow, as permissions
	stacks         map[string]*simStack
}

// simStack is a stack on a simulated node: managed (with its history), a
// compose project nobody adopted yet (detected), or one removed.
type simStack struct {
	name, location, dir, file string
	managed, protected        bool
	removed                   bool
	disk                      string // the file on disk; differs from the head's content when edited outside Cha Dash
	env                       stackproto.EnvInfo
	history                   []simCommit // oldest first
	containers                []simContainer
	volumes                   []string
	untracked                 []string
	movedFrom                 string
	busy                      bool
	// For a project that isn't managed: whether it can be adopted or
	// moved, and why not.
	adoptable   bool
	reason      string
	moveable    bool
	moveRefusal string
}

type simCommit struct {
	stackproto.Commit
	content string // the file at this commit; "" for a remove
}

type simContainer struct {
	service, container, image string
	state, health             string
	gen                       int    // the image's registry generation it runs
	hash                      string // of the service's text it was created from
}

const protectedReason = "This is Cha Dash's own stack. It can be viewed and diffed here, not deployed: Cha Dash changes its own image by self-update (Update Cha Dash) instead."

func newStackNodes(now func() time.Time, pace time.Duration) *StackNodes {
	s := &StackNodes{now: now, pace: pace}
	s.reset()
	return s
}

// reset puts every node back as stackseed.go seeds it.
func (s *StackNodes) reset() {
	ns, latest := seedStackNodes(s.now().UTC())
	s.mu.Lock()
	s.nodes, s.latest = ns, latest
	s.mu.Unlock()
}

// Nodes lists the simulated nodes for the stacks service, both online.
func (s *StackNodes) Nodes(context.Context) ([]stacks.Node, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]stacks.Node, 0, len(s.nodes))
	for _, id := range sortedKeys(s.nodes) {
		out = append(out, stacks.Node{ID: id, Name: s.nodes[id].name, Online: true})
	}
	return out, nil
}

// Verbs is what each node told the hub it serves, with its policy, as a
// real node's record carries it.
func (s *StackNodes) Verbs(_ context.Context, node string) []nodeproto.VerbInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.nodes[node]
	if n == nil {
		return nil
	}
	out := make([]nodeproto.VerbInfo, 0, len(verbPerm))
	for _, v := range sortedKeys(verbPerm) {
		out = append(out, nodeproto.VerbInfo{Name: v, Policy: verbPerm[v], Allowed: n.allows(verbPerm[v])})
	}
	return out
}

// verbPerm is the local-policy permission each verb needs.
var verbPerm = map[string]string{
	stackproto.VerbList: stackproto.PermRead, stackproto.VerbGet: stackproto.PermRead, stackproto.VerbValidate: stackproto.PermRead,
	stackproto.VerbPlan: stackproto.PermRead, stackproto.VerbDetect: stackproto.PermRead,
	stackproto.VerbDeploy: stackproto.PermDeploy, stackproto.VerbRollback: stackproto.PermDeploy,
	stackproto.VerbStop: stackproto.PermDeploy, stackproto.VerbStart: stackproto.PermDeploy, stackproto.VerbRestart: stackproto.PermDeploy,
	stackproto.VerbDown: stackproto.PermDeploy, stackproto.VerbUpdateCheck: stackproto.PermDeploy, stackproto.VerbUpdate: stackproto.PermDeploy,
	stackproto.VerbAdopt: stackproto.PermAdopt, stackproto.VerbUnadopt: stackproto.PermAdopt, stackproto.VerbMove: stackproto.PermAdopt,
	stackproto.VerbRemoteCheck: stackproto.PermSync, stackproto.VerbFetch: stackproto.PermSync,
	stackproto.VerbSelfUpdate: stackproto.PermSelfUpdate, stackproto.VerbSelfUpdateResult: stackproto.PermSelfUpdate,
	stackproto.VerbRemove: stackproto.PermRemove,
	"container.logs":      "docker.logs",
}

func (n *simNode) allows(perm string) bool {
	return perm == "docker.logs" || slices.Contains(n.allow, perm)
}

// Call runs a verb on a simulated node. The request goes through JSON, as
// it would over the node's channel.
func (s *StackNodes) Call(ctx context.Context, node, verb string, req any, progress func(json.RawMessage)) (json.RawMessage, error) {
	if progress == nil {
		progress = func(json.RawMessage) {}
	}
	s.mu.Lock()
	n := s.nodes[node]
	s.mu.Unlock()
	if n == nil {
		return nil, nodes.ErrNotConnected
	}
	perm, known := verbPerm[verb]
	if !known {
		return nil, nodeproto.Errorf(nodeproto.CodeNotFound, "the node doesn't serve %s", verb)
	}
	if !n.allows(perm) {
		return nil, nodeproto.Errorf(nodeproto.CodeForbidden, "%s's policy doesn't allow %s", n.name, perm)
	}
	raw, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	emit := func(p stackproto.Progress) {
		b, _ := json.Marshal(p)
		progress(b)
	}
	var out any
	switch verb {
	case stackproto.VerbList:
		out, err = s.list(n)
	case stackproto.VerbDetect:
		out, err = s.detect(n)
	case stackproto.VerbGet:
		out, err = call(raw, func(r stackproto.GetRequest) (any, error) { return s.get(n, r) })
	case stackproto.VerbValidate:
		out, err = call(raw, func(r stackproto.ValidateRequest) (any, error) { return s.validate(n, r) })
	case stackproto.VerbPlan:
		out, err = call(raw, func(r stackproto.PlanRequest) (any, error) { return s.plan(n, r) })
	case stackproto.VerbDeploy:
		out, err = call(raw, func(r stackproto.DeployRequest) (any, error) { return s.deploy(ctx, n, r, emit) })
	case stackproto.VerbRollback:
		out, err = call(raw, func(r stackproto.RollbackRequest) (any, error) { return s.rollback(ctx, n, r, emit) })
	case stackproto.VerbAdopt:
		out, err = call(raw, func(r stackproto.AdoptRequest) (any, error) { return s.adopt(n, r) })
	case stackproto.VerbUnadopt:
		out, err = call(raw, func(r stackproto.UnadoptRequest) (any, error) { return s.unadopt(n, r) })
	case stackproto.VerbStop, stackproto.VerbStart, stackproto.VerbRestart, stackproto.VerbDown:
		out, err = call(raw, func(r stackproto.LifecycleRequest) (any, error) { return s.lifecycle(ctx, n, verb, r, emit) })
	case stackproto.VerbRemove:
		out, err = call(raw, func(r stackproto.RemoveRequest) (any, error) { return s.remove(ctx, n, r, emit) })
	case stackproto.VerbUpdateCheck:
		out, err = call(raw, func(r stackproto.UpdateCheckRequest) (any, error) { return s.updateCheck(n, r) })
	case stackproto.VerbUpdate:
		out, err = call(raw, func(r stackproto.UpdateRequest) (any, error) { return s.update(ctx, n, r, emit) })
	case stackproto.VerbMove:
		out, err = call(raw, func(r stackproto.MoveRequest) (any, error) { return s.move(n, r) })
	case stackproto.VerbRemoteCheck:
		out, err = call(raw, func(r stackproto.RemoteCheckRequest) (any, error) { return remoteCheck(r) })
	case stackproto.VerbFetch:
		out, err = call(raw, func(r stackproto.FetchRequest) (any, error) { return remoteFetch(r) })
	case stackproto.VerbSelfUpdateResult:
		out = stackproto.SelfUpdateResult{Unavailable: "This is the Demo Home: Cha Dash can't update itself here.", Running: chadashImage}
	case stackproto.VerbSelfUpdate:
		err = stackproto.Errorf(stackproto.CodeConflict, "This is the Demo Home: Cha Dash can't update itself here.")
	case "container.logs":
		return s.logs(ctx, n, raw, progress)
	}
	if err != nil {
		return nil, err
	}
	return json.Marshal(out)
}

func call[T any](raw []byte, f func(T) (any, error)) (any, error) {
	var r T
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, stackproto.Errorf(stackproto.CodeInvalid, "The request doesn't parse: %v.", err)
	}
	return f(r)
}

// ── reading ──────────────────────────────────────────────────────────────

func (st *simStack) head() *simCommit {
	if len(st.history) == 0 {
		return nil
	}
	return &st.history[len(st.history)-1]
}

func (st *simStack) headContent() string {
	if h := st.head(); h != nil {
		return h.content
	}
	return ""
}

func (st *simStack) drift() bool { return st.managed && !st.removed && st.disk != st.headContent() }

func (st *simStack) status() string {
	if len(st.containers) == 0 {
		return stackproto.StatusDown
	}
	running := st.running()
	switch {
	case running == len(st.containers):
		return stackproto.StatusRunning
	case running == 0:
		return stackproto.StatusStopped
	}
	return stackproto.StatusPartial
}

func (st *simStack) running() int {
	n := 0
	for _, c := range st.containers {
		if c.state == "running" {
			n++
		}
	}
	return n
}

func (st *simStack) container(service string) *simContainer {
	for i := range st.containers {
		if st.containers[i].service == service {
			return &st.containers[i]
		}
	}
	return nil
}

func (s *StackNodes) services(st *simStack) []stackproto.Service {
	out := make([]stackproto.Service, 0, len(st.containers))
	for _, c := range st.containers {
		out = append(out, stackproto.Service{Name: c.service, Container: c.container, Image: c.image, State: c.state, Health: c.health})
	}
	return out
}

func (s *StackNodes) summary(st *simStack) stackproto.Summary {
	content := st.headContent()
	if !st.managed {
		content = st.disk
	}
	sum := stackproto.Summary{
		Name: st.name, Status: st.status(), Services: len(readCompose(st.name, st.dir, content).services), Running: st.running(),
		Location: st.location, Path: st.dir, File: st.file, Protected: st.protected, Drift: st.drift(),
	}
	if h := st.head(); h != nil && st.managed {
		c := h.Commit
		sum.Head = &c
		sum.SecretNames = secretNames(content)
	}
	return sum
}

func (s *StackNodes) list(n *simNode) (stackproto.ListResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := stackproto.ListResponse{Root: n.root, Stacks: []stackproto.Summary{}}
	for _, name := range sortedKeys(n.stacks) {
		if st := n.stacks[name]; st.managed && !st.removed {
			out.Stacks = append(out.Stacks, s.summary(st))
		}
	}
	return out, nil
}

func (s *StackNodes) detect(n *simNode) (stackproto.DetectResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := stackproto.DetectResponse{Projects: []stackproto.Detected{}}
	for _, name := range sortedKeys(n.stacks) {
		st := n.stacks[name]
		if st.managed || st.removed {
			continue
		}
		sum := s.summary(st)
		out.Projects = append(out.Projects, stackproto.Detected{
			Name: st.name, Status: sum.Status, Services: sum.Services, Running: sum.Running, Path: st.dir,
			ConfigFiles: []string{path.Join(st.dir, st.file)}, Adoptable: st.adoptable, Reason: st.reason,
			Moveable: st.moveable, MoveRefusal: st.moveRefusal,
		})
	}
	return out, nil
}

func notFound(n *simNode, name string) error {
	return stackproto.Errorf(stackproto.CodeNotFound, "There's no stack named %s on %s.", name, n.name)
}

func (s *StackNodes) get(n *simNode, r stackproto.GetRequest) (stackproto.Stack, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := n.stacks[r.Stack]
	if st == nil || (st.removed && r.At == "") {
		return stackproto.Stack{}, notFound(n, r.Stack)
	}
	out := stackproto.Stack{
		Summary: s.summary(st), Managed: st.managed, Content: st.headContent(), Env: st.env,
		Containers: s.services(st), MovedFrom: st.movedFrom, Volumes: slices.Clone(st.volumes), Untracked: slices.Clone(st.untracked),
	}
	if out.Env.Keys == nil {
		out.Env.Keys = []string{}
	}
	if out.Volumes == nil {
		out.Volumes = []string{}
	}
	if !st.managed {
		out.Content = st.disk
	}
	if st.protected {
		out.ProtectedReason = protectedReason
	}
	for i := len(st.history) - 1; i >= 0 && len(out.History) < 50; i-- {
		out.History = append(out.History, st.history[i].Commit)
	}
	if r.At != "" {
		c := st.commitAt(r.At)
		if c == nil {
			return stackproto.Stack{}, stackproto.Errorf(stackproto.CodeNotFound, "There's no commit %s in %s's history.", r.At, st.name)
		}
		out.Content = c.content
	}
	out.Meta = readCompose(st.name, st.dir, out.Content).meta
	if out.Meta == nil {
		out.Meta = map[string]any{}
	}
	out.Secrets = secretNames(out.Content)
	return out, nil
}

// commitAt finds a commit by its hash or a prefix of it. A remove stands
// for the version before it, the one a restore brings back.
func (st *simStack) commitAt(at string) *simCommit {
	for i := len(st.history) - 1; i >= 0; i-- {
		if strings.HasPrefix(st.history[i].Commit.Commit, at) {
			for j := i; j >= 0; j-- {
				if st.history[j].Kind != stackproto.KindRemove {
					return &st.history[j]
				}
			}
			return nil
		}
	}
	return nil
}

// dirFor is where a stack's file is, or would be in the root.
func (n *simNode) dirFor(name string) string {
	if st := n.stacks[name]; st != nil && st.dir != "" {
		return st.dir
	}
	return path.Join(n.root, name)
}

func (s *StackNodes) validate(n *simNode, r stackproto.ValidateRequest) (stackproto.ValidateResponse, error) {
	s.mu.Lock()
	dir := n.dirFor(r.Stack)
	s.mu.Unlock()
	f := readCompose(r.Stack, dir, r.Content)
	out := stackproto.ValidateResponse{OK: f.ok(), Messages: f.messages, Secrets: secretNames(r.Content), Meta: f.meta}
	if out.Messages == nil {
		out.Messages = []stackproto.Message{}
	}
	if out.Meta == nil {
		out.Meta = map[string]any{}
	}
	return out, nil
}

// checked reads content and refuses what a deploy or plan would: an
// invalid file, or a secret it references that didn't come along.
func checked(name, dir, content string, secrets stackproto.Secrets) (composeFile, error) {
	f := readCompose(name, dir, content)
	if !f.ok() {
		for _, m := range f.messages {
			if m.Severity == stackproto.SeverityError {
				return f, stackproto.Errorf(stackproto.CodeInvalid, "%s", m.Message)
			}
		}
	}
	for _, sec := range secretNames(content) {
		if _, ok := secrets[sec]; !ok {
			return f, stackproto.Errorf(stackproto.CodeInvalid, "the secret %q wasn't provided", sec)
		}
	}
	return f, nil
}

func (s *StackNodes) plan(n *simNode, r stackproto.PlanRequest) (stackproto.Plan, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f, err := checked(r.Stack, n.dirFor(r.Stack), r.Content, r.Secrets)
	if err != nil {
		return stackproto.Plan{}, err
	}
	st := n.stacks[r.Stack]
	p := s.planFor(st, r.Content, f, r.Hold, false)
	if st != nil && st.protected && p.touches() {
		return stackproto.Plan{}, stackproto.Errorf(stackproto.CodeProtected, "%s", protectedReason)
	}
	return p.Plan, nil
}

// simPlan is a plan with what the simulated node needs to carry it out.
type simPlan struct {
	stackproto.Plan
	file composeFile
}

func (p simPlan) touches() bool {
	return slices.ContainsFunc(p.Services, func(sp stackproto.ServicePlan) bool { return sp.Action != stackproto.ActionUnchanged })
}

// planFor compares f with the stack's containers: create what has none,
// recreate (and pull) what runs another image, or the same image from
// other text, and remove what the file no longer has. st may be nil.
func (s *StackNodes) planFor(st *simStack, content string, f composeFile, hold []string, force bool) simPlan {
	p := simPlan{file: f, Plan: stackproto.Plan{Services: []stackproto.ServicePlan{}, RootEquivalent: rootEquivalent(f)}}
	var cs []simContainer
	if st != nil {
		if h := st.head(); h != nil && !st.removed {
			p.Head = h.Commit.Commit
		}
		cs = st.containers
		p.Changed = st.removed || content != st.headContent()
	} else {
		p.Changed = true
	}
	recreated := 0
	for _, svc := range f.services {
		sp := stackproto.ServicePlan{Name: svc.name, Image: svc.image}
		var c *simContainer
		for i := range cs {
			if cs[i].service == svc.name {
				c = &cs[i]
			}
		}
		held := slices.Contains(hold, svc.name)
		switch {
		case c == nil:
			sp.Action, sp.Pull = stackproto.ActionCreate, true
		case force:
			sp.Action, sp.Pull, sp.Reason = stackproto.ActionRecreate, !held, "forced re-deploy"
		case c.image != svc.image && held:
			sp.Action, sp.Reason = stackproto.ActionUnchanged, "held on its image"
		case c.image != svc.image:
			sp.Action, sp.Pull, sp.Reason = stackproto.ActionRecreate, true, "its image changes from "+c.image
		case c.hash != svc.hash:
			sp.Action, sp.Reason = stackproto.ActionRecreate, "its configuration changes"
		default:
			sp.Action = stackproto.ActionUnchanged
		}
		if sp.Action == stackproto.ActionRecreate {
			recreated++
		}
		p.Services = append(p.Services, sp)
	}
	for _, c := range cs {
		if _, ok := f.service(c.service); !ok {
			p.Services = append(p.Services, stackproto.ServicePlan{Name: c.service, Action: stackproto.ActionRemove, Image: c.image})
		}
	}
	slices.SortFunc(p.Services, func(a, b stackproto.ServicePlan) int { return strings.Compare(a.Name, b.Name) })
	p.DowntimeS = 1.5 * float64(recreated)
	return p
}

// ── changing ─────────────────────────────────────────────────────────────

// claim checks a managed stack can be changed now and marks it busy. The
// caller holds s.mu and calls release when done.
func claim(n *simNode, name, expectHead string, deploying bool) (*simStack, error) {
	st := n.stacks[name]
	if st == nil || st.removed {
		return nil, notFound(n, name)
	}
	if !st.managed {
		return nil, stackproto.Errorf(stackproto.CodeNotManaged, "%s isn't managed by Cha Dash yet. Adopt it first.", name)
	}
	if st.protected {
		return nil, stackproto.Errorf(stackproto.CodeProtected, "%s", protectedReason)
	}
	if deploying && st.drift() {
		return nil, stackproto.Errorf(stackproto.CodeDrift, "%s's file on %s was edited outside Cha Dash. Accept the edits, or undo them on the host, before deploying.", name, n.name)
	}
	if h := st.head(); expectHead != "" && (h == nil || h.Commit.Commit != expectHead) {
		return nil, stackproto.Errorf(stackproto.CodeConflict, "%s changed since this was planned.", name)
	}
	if st.busy {
		return nil, stackproto.Errorf(stackproto.CodeBusy, "Something else is running on %s. Try again when it's done.", name)
	}
	st.busy = true
	return st, nil
}

// steps streams a long verb's steps, pausing between them as a node would
// take time. It stops when ctx ends.
func (s *StackNodes) steps(ctx context.Context, emit func(stackproto.Progress), steps ...[]string) error {
	for i, st := range steps {
		if len(st) == 0 {
			continue
		}
		f := float64(i) / float64(len(steps))
		emit(stackproto.Progress{Step: st[0], Fraction: &f})
		for _, line := range st[1:] {
			emit(stackproto.Progress{Line: line})
		}
		if s.pace > 0 {
			t := time.NewTimer(s.pace)
			select {
			case <-ctx.Done():
				t.Stop()
				return ctx.Err()
			case <-t.C:
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	return nil
}

func (s *StackNodes) release(st *simStack) {
	s.mu.Lock()
	st.busy = false
	s.mu.Unlock()
}

// commit records a new commit on st. The caller holds s.mu.
func (s *StackNodes) commit(st *simStack, kind, subject, content string) simCommit {
	at := s.now().UTC().Truncate(time.Second)
	if h := st.head(); h != nil && !at.After(h.At) {
		at = h.At.Add(time.Second)
	}
	parent := ""
	if h := st.head(); h != nil {
		parent = h.Commit.Commit
	}
	c := newCommit(st.name, parent, kind, subject, content, at)
	st.history = append(st.history, c)
	return c
}

func newCommit(stack, parent, kind, subject, content string, at time.Time) simCommit {
	sum := sha1.Sum([]byte(strings.Join([]string{stack, parent, kind, subject, content, at.Format(time.RFC3339)}, "\x00")))
	h := hex.EncodeToString(sum[:])
	author := ""
	if _, who, ok := strings.Cut(subject, " · by "); ok {
		author, _, _ = strings.Cut(who, " via ")
		author, _, _ = strings.Cut(author, " · ")
	}
	return simCommit{Commit: stackproto.Commit{Commit: h, Short: h[:7], Subject: subject, Author: author, At: at, Kind: kind}, content: content}
}

func by(who, via string) string {
	switch {
	case who == "":
		return ""
	case via == "":
		return " · by " + who
	}
	return " · by " + who + " via " + via
}

func summarize(services []stackproto.ServicePlan) string {
	var parts []string
	for _, sp := range services {
		if sp.Action != stackproto.ActionUnchanged {
			parts = append(parts, sp.Action+" "+sp.Name)
		}
	}
	if len(parts) == 0 {
		return "no service changes"
	}
	return strings.Join(parts, ", ")
}

// digest is an image's digest at a registry generation.
func digest(image string, gen int) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%s\x00%d", image, gen))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// apply makes the stack's containers what p says, pulling what it pulls.
// The caller holds s.mu.
func (s *StackNodes) apply(st *simStack, p simPlan) {
	var out []simContainer
	for _, sp := range p.Services {
		if sp.Action == stackproto.ActionRemove {
			continue
		}
		svc, _ := p.file.service(sp.Name)
		old := st.container(sp.Name)
		if sp.Action == stackproto.ActionUnchanged && old != nil {
			c := *old
			c.hash = svc.hash
			out = append(out, c)
			continue
		}
		c := simContainer{service: svc.name, container: svc.container, image: svc.image, state: "running", health: "none", hash: svc.hash, gen: s.latest[svc.image]}
		if old != nil && !sp.Pull {
			c.image, c.gen = old.image, old.gen
		}
		if svc.healthcheck {
			c.health = "healthy"
		}
		out = append(out, c)
	}
	st.containers = out
	st.volumes = namedVolumes(st.name, p.file)
}

// namedVolumes are a file's top-level volumes by their Docker names.
func namedVolumes(stack string, f composeFile) []string {
	v := mapValue(f.root, "volumes")
	if v == nil || v.Kind != yaml.MappingNode {
		return []string{}
	}
	var out []string
	for i := 0; i+1 < len(v.Content); i += 2 {
		name := stack + "_" + v.Content[i].Value
		if n := mapValue(v.Content[i+1], "name"); n != nil {
			name = n.Value
		}
		out = append(out, name)
	}
	slices.Sort(out)
	return out
}

// pipeline is the deploy's steps, as a node streams them.
func pipeline(name string, p stackproto.Plan) [][]string {
	pull := []string{"Pull"}
	up := []string{"Up"}
	for _, sp := range p.Services {
		if sp.Pull {
			pull = append(pull, "Pull "+sp.Image)
		}
		if sp.Action != stackproto.ActionUnchanged {
			up = append(up, strings.ToUpper(sp.Action[:1])+sp.Action[1:]+" "+sp.Name)
		}
	}
	if len(pull) == 1 {
		pull = nil
	}
	return [][]string{
		{"Validate", "The file loads, and every secret it references came along."},
		{"Preflight", "Every image resolves."},
		pull, up,
		{"Health gate", "Every container of " + name + " is running, and healthy where it has a check."},
	}
}

func durationOf(p stackproto.Plan) int64 {
	n := int64(0)
	for _, sp := range p.Services {
		if sp.Action != stackproto.ActionUnchanged {
			n++
		}
	}
	return 4000 + 1500*n
}

func (s *StackNodes) deploy(ctx context.Context, n *simNode, r stackproto.DeployRequest, emit func(stackproto.Progress)) (stackproto.DeployResult, error) {
	s.mu.Lock()
	st := n.stacks[r.Stack]
	fresh := st == nil || st.removed
	if fresh {
		if st == nil {
			st = &simStack{name: r.Stack, location: stackproto.LocationRoot, dir: path.Join(n.root, r.Stack), file: "compose.yaml", env: stackproto.EnvInfo{Keys: []string{}}}
		}
		if st.busy {
			s.mu.Unlock()
			return stackproto.DeployResult{}, stackproto.Errorf(stackproto.CodeBusy, "Something else is running on %s. Try again when it's done.", r.Stack)
		}
		st.busy = true
	} else {
		var err error
		if st, err = claim(n, r.Stack, r.ExpectHead, true); err != nil {
			s.mu.Unlock()
			return stackproto.DeployResult{}, err
		}
	}
	f, err := checked(r.Stack, st.dir, r.Content, r.Secrets)
	if err != nil {
		st.busy = false
		s.mu.Unlock()
		return stackproto.DeployResult{}, err
	}
	p := s.planFor(st, r.Content, f, r.Hold, r.Force)
	if !fresh && !r.Force && !p.Changed && len(st.containers) > 0 {
		st.busy = false
		s.mu.Unlock()
		return stackproto.DeployResult{Outcome: stackproto.OutcomeUnchanged, Plan: p.Plan}, nil
	}
	s.mu.Unlock()
	defer s.release(st)
	if err := s.steps(ctx, emit, pipeline(r.Stack, p.Plan)...); err != nil {
		return stackproto.DeployResult{}, err
	}
	subject := "Deploy "
	if r.Force {
		subject = "Redeploy "
	}
	subject += r.Stack + ": " + summarize(p.Services) + by(r.By, r.Via)
	if r.Ref != "" {
		subject += " · " + r.Ref
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.commit(st, stackproto.KindDeploy, subject, r.Content)
	s.apply(st, p)
	st.disk, st.managed, st.removed = r.Content, true, false
	n.stacks[r.Stack] = st
	return stackproto.DeployResult{Outcome: stackproto.OutcomeDeployed, Commit: c.Commit.Commit, Plan: p.Plan, DurationMS: durationOf(p.Plan)}, nil
}

func (s *StackNodes) rollback(ctx context.Context, n *simNode, r stackproto.RollbackRequest, emit func(stackproto.Progress)) (stackproto.DeployResult, error) {
	s.mu.Lock()
	st := n.stacks[r.Stack]
	if st == nil {
		s.mu.Unlock()
		return stackproto.DeployResult{}, notFound(n, r.Stack)
	}
	restoring := st.removed
	if restoring {
		if st.busy {
			s.mu.Unlock()
			return stackproto.DeployResult{}, stackproto.Errorf(stackproto.CodeBusy, "Something else is running on %s. Try again when it's done.", r.Stack)
		}
		st.busy = true
	} else if _, err := claim(n, r.Stack, r.ExpectHead, true); err != nil {
		s.mu.Unlock()
		return stackproto.DeployResult{}, err
	}
	target := st.commitAt(r.Commit)
	if target == nil {
		st.busy = false
		s.mu.Unlock()
		return stackproto.DeployResult{}, stackproto.Errorf(stackproto.CodeNotFound, "There's no commit %s in %s's history.", r.Commit, r.Stack)
	}
	content := target.content
	f, err := checked(r.Stack, st.dir, content, r.Secrets)
	if err != nil {
		st.busy = false
		s.mu.Unlock()
		return stackproto.DeployResult{}, err
	}
	p := s.planFor(st, content, f, nil, false)
	short := target.Short
	s.mu.Unlock()
	defer s.release(st)
	if err := s.steps(ctx, emit, pipeline(r.Stack, p.Plan)...); err != nil {
		return stackproto.DeployResult{}, err
	}
	subject := fmt.Sprintf("Roll back %s to %s", r.Stack, short)
	if restoring {
		subject = fmt.Sprintf("Restore %s from %s", r.Stack, short)
	}
	subject += ": " + summarize(p.Services) + by(r.By, r.Via)
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.commit(st, stackproto.KindRollback, subject, content)
	s.apply(st, p)
	st.disk, st.removed = content, false
	return stackproto.DeployResult{Outcome: stackproto.OutcomeDeployed, Commit: c.Commit.Commit, Plan: p.Plan, DurationMS: durationOf(p.Plan)}, nil
}

func (s *StackNodes) adopt(n *simNode, r stackproto.AdoptRequest) (stackproto.AdoptResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := n.stacks[r.Stack]
	if st == nil || st.removed {
		return stackproto.AdoptResult{}, notFound(n, r.Stack)
	}
	if st.busy {
		return stackproto.AdoptResult{}, stackproto.Errorf(stackproto.CodeBusy, "Something else is running on %s. Try again when it's done.", r.Stack)
	}
	if st.managed {
		if !st.drift() {
			return stackproto.AdoptResult{}, stackproto.Errorf(stackproto.CodeExists, "%s is already managed by Cha Dash.", r.Stack)
		}
		c := s.commit(st, stackproto.KindAccept, fmt.Sprintf("Accept edits to %s made outside Cha Dash%s", r.Stack, by(r.By, r.Via)), st.disk)
		return stackproto.AdoptResult{Commit: c.Commit.Commit, Kind: stackproto.KindAccept, Location: st.location, Path: st.dir}, nil
	}
	if !st.adoptable {
		return stackproto.AdoptResult{}, stackproto.Errorf(stackproto.CodeUnadoptable, "%s", st.reason)
	}
	if f := readCompose(st.name, st.dir, st.disk); !f.ok() {
		return stackproto.AdoptResult{}, stackproto.Errorf(stackproto.CodeInvalid, "%s's file doesn't validate, so it can't be adopted yet.", r.Stack)
	}
	subject := fmt.Sprintf("Adopt %s in place%s", r.Stack, by(r.By, r.Via))
	st.location = stackproto.LocationRoot
	if !within(st.dir, n.root) {
		st.location = stackproto.LocationExternal
		subject = fmt.Sprintf("Adopt %s in place at %s%s", r.Stack, st.dir, by(r.By, r.Via))
	}
	c := s.commit(st, stackproto.KindAdopt, subject, st.disk)
	st.managed = true
	return stackproto.AdoptResult{Commit: c.Commit.Commit, Kind: stackproto.KindAdopt, Location: st.location, Path: st.dir}, nil
}

func (s *StackNodes) unadopt(n *simNode, r stackproto.UnadoptRequest) (stackproto.UnadoptResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := n.stacks[r.Stack]
	if st == nil || st.removed || !st.managed {
		return stackproto.UnadoptResult{}, stackproto.Errorf(stackproto.CodeNotManaged, "%s isn't managed by Cha Dash.", r.Stack)
	}
	if st.protected {
		return stackproto.UnadoptResult{}, stackproto.Errorf(stackproto.CodeProtected, "%s", protectedReason)
	}
	if st.busy {
		return stackproto.UnadoptResult{}, stackproto.Errorf(stackproto.CodeBusy, "Something else is running on %s. Try again when it's done.", r.Stack)
	}
	c := s.commit(st, stackproto.KindUnadopt, fmt.Sprintf("Unadopt %s%s", r.Stack, by(r.By, r.Via)), st.headContent())
	st.managed, st.adoptable, st.reason = false, true, ""
	st.moveable, st.moveRefusal = st.location == stackproto.LocationExternal, ""
	if !st.moveable {
		st.moveRefusal = st.name + " is already in the stacks root."
	}
	return stackproto.UnadoptResult{Commit: c.Commit.Commit}, nil
}

func (s *StackNodes) lifecycle(ctx context.Context, n *simNode, verb string, r stackproto.LifecycleRequest, emit func(stackproto.Progress)) (stackproto.LifecycleResult, error) {
	s.mu.Lock()
	st, err := claim(n, r.Name, r.ExpectHead, false)
	if err == nil && len(st.containers) == 0 && verb != stackproto.VerbDown {
		st.busy = false
		err = stackproto.Errorf(stackproto.CodeNotDeployed, "%s has no containers: deploy it to bring it back.", r.Name)
	}
	if err != nil {
		s.mu.Unlock()
		return stackproto.LifecycleResult{}, err
	}
	what := map[string]string{stackproto.VerbStop: "Stop", stackproto.VerbStart: "Start", stackproto.VerbRestart: "Restart", stackproto.VerbDown: "Remove"}[verb]
	step := []string{map[string]string{stackproto.VerbStop: "Stop", stackproto.VerbStart: "Start", stackproto.VerbRestart: "Restart", stackproto.VerbDown: "Down"}[verb]}
	for _, c := range st.containers {
		step = append(step, what+" "+c.container)
	}
	steps := [][]string{step}
	if verb == stackproto.VerbRestart {
		steps = append(steps, []string{"Health gate", "Every container of " + r.Name + " is running, and healthy where it has a check."})
	}
	s.mu.Unlock()
	defer s.release(st)
	if err := s.steps(ctx, emit, steps...); err != nil {
		return stackproto.LifecycleResult{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	head := readCompose(st.name, st.dir, st.headContent())
	out := stackproto.LifecycleResult{Name: r.Name}
	switch verb {
	case stackproto.VerbStop:
		for i := range st.containers {
			st.containers[i].state, st.containers[i].health = "exited", "none"
		}
	case stackproto.VerbStart, stackproto.VerbRestart:
		for i := range st.containers {
			c := &st.containers[i]
			c.state, c.health = "running", "none"
			if svc, ok := head.service(c.service); ok && svc.healthcheck {
				c.health = "healthy"
			}
		}
		if verb == stackproto.VerbRestart {
			ok := true
			out.Healthy = &ok
		}
	case stackproto.VerbDown:
		st.containers = nil
		out.VolumesKept = slices.Clone(st.volumes)
	}
	out.Status, out.Services = st.status(), s.services(st)
	return out, nil
}

func (s *StackNodes) remove(ctx context.Context, n *simNode, r stackproto.RemoveRequest, emit func(stackproto.Progress)) (stackproto.LifecycleResult, error) {
	s.mu.Lock()
	st, err := claim(n, r.Name, r.ExpectHead, false)
	if err == nil && st.drift() {
		st.busy = false
		err = stackproto.Errorf(stackproto.CodeDrift, "%s's file on %s was edited outside Cha Dash; removing the stack would lose the edits. Accept them, or undo them on the host, first.", r.Name, n.name)
	}
	if err != nil {
		s.mu.Unlock()
		return stackproto.LifecycleResult{}, err
	}
	down := []string{"Down"}
	for _, c := range st.containers {
		down = append(down, "Remove "+c.container)
	}
	s.mu.Unlock()
	defer s.release(st)
	if err := s.steps(ctx, emit, down, []string{"Remove", "Commit the removal"}); err != nil {
		return stackproto.LifecycleResult{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := stackproto.LifecycleResult{Name: r.Name, Status: stackproto.StatusDown, Services: []stackproto.Service{}}
	parts := []string{}
	if st.location == stackproto.LocationRoot {
		parts = append(parts, "folder deleted")
		if st.env.Present {
			out.EnvKept = []string{".env"}
		}
		st.untracked = nil
	} else {
		parts = append(parts, "files kept at "+st.dir)
		out.FilesKept = path.Join(st.dir, st.file)
	}
	if r.Volumes {
		out.VolumesRemoved = slices.Clone(st.volumes)
		st.volumes = nil
		if len(out.VolumesRemoved) > 0 {
			parts = append(parts, "volumes removed")
		}
	} else {
		out.VolumesKept = slices.Clone(st.volumes)
		if len(out.VolumesKept) > 0 {
			parts = append(parts, "volumes kept")
		}
	}
	c := s.commit(st, stackproto.KindRemove, fmt.Sprintf("Remove %s: down, %s%s", r.Name, strings.Join(parts, ", "), by(r.By, r.Via)), "")
	st.containers, st.removed = nil, true
	out.Commit = &c.Commit
	return out, nil
}

func (s *StackNodes) updateCheck(n *simNode, r stackproto.UpdateCheckRequest) (stackproto.UpdateCheck, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := n.stacks[r.Name]
	if st == nil || st.removed || !st.managed {
		return stackproto.UpdateCheck{}, stackproto.Errorf(stackproto.CodeNotManaged, "%s isn't managed by Cha Dash.", r.Name)
	}
	return s.moves(st), nil
}

// moves is stack.update.check's answer. The caller holds s.mu.
func (s *StackNodes) moves(st *simStack) stackproto.UpdateCheck {
	out := stackproto.UpdateCheck{Name: st.name, Services: []stackproto.ImageMove{}}
	if h := st.head(); h != nil {
		out.Head = h.Commit.Commit
	}
	for _, svc := range readCompose(st.name, st.dir, st.headContent()).services {
		m := stackproto.ImageMove{Service: svc.name, Image: svc.image}
		c := st.container(svc.name)
		switch {
		case strings.Contains(svc.image, "@sha256:"):
			m.Reason = "It's pinned by digest in the file."
		case c == nil:
			m.Reason = "It has no container."
		default:
			m.Current, m.Latest = digest(c.image, c.gen), digest(svc.image, s.latest[svc.image])
			m.Moved = c.image == svc.image && m.Current != m.Latest
		}
		out.Services = append(out.Services, m)
	}
	return out
}

func (s *StackNodes) update(ctx context.Context, n *simNode, r stackproto.UpdateRequest, emit func(stackproto.Progress)) (stackproto.DeployResult, error) {
	s.mu.Lock()
	st, err := claim(n, r.Name, r.ExpectHead, true)
	if err != nil {
		s.mu.Unlock()
		return stackproto.DeployResult{}, err
	}
	var moved []stackproto.ServicePlan
	for _, m := range s.moves(st).Services {
		if !m.Moved || slices.Contains(r.Hold, m.Service) || (len(r.Services) > 0 && !slices.Contains(r.Services, m.Service)) {
			continue
		}
		moved = append(moved, stackproto.ServicePlan{Name: m.Service, Action: stackproto.ActionRecreate, Pull: true, Image: m.Image, From: m.Current, To: m.Latest, Reason: "a new image for its tag"})
	}
	if len(moved) == 0 {
		st.busy = false
		s.mu.Unlock()
		return stackproto.DeployResult{Outcome: stackproto.OutcomeUnchanged, Plan: stackproto.Plan{Services: []stackproto.ServicePlan{}}}, nil
	}
	plan := stackproto.Plan{Services: moved, DowntimeS: 1.5 * float64(len(moved))}
	s.mu.Unlock()
	defer s.release(st)
	if err := s.steps(ctx, emit, pipeline(r.Name, plan)...); err != nil {
		return stackproto.DeployResult{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	subject := "Update " + r.Name + ": " + summarize(moved) + by(r.By, r.Via)
	if r.Ref != "" {
		subject += " · " + r.Ref
	}
	c := s.commit(st, stackproto.KindUpdate, subject, st.headContent())
	for _, sp := range moved {
		if ct := st.container(sp.Name); ct != nil {
			ct.gen, ct.state = s.latest[sp.Image], "running"
		}
	}
	return stackproto.DeployResult{Outcome: stackproto.OutcomeDeployed, Commit: c.Commit.Commit, Plan: plan, DurationMS: durationOf(plan)}, nil
}

func (s *StackNodes) move(n *simNode, r stackproto.MoveRequest) (stackproto.MoveResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := n.stacks[r.Stack]
	if st == nil || st.removed {
		return stackproto.MoveResult{}, notFound(n, r.Stack)
	}
	if r.Content != "" || r.FromPath == "" {
		return stackproto.MoveResult{}, stackproto.Errorf(stackproto.CodeInvalid, "The Demo Home's node moves only a file it has: name it in from_path.")
	}
	switch {
	case st.protected:
		return stackproto.MoveResult{}, stackproto.Errorf(stackproto.CodeProtected, "%s", protectedReason)
	case st.location == stackproto.LocationRoot && st.managed, within(st.dir, n.root):
		return stackproto.MoveResult{}, stackproto.Errorf(stackproto.CodeExists, "%s is already in the stacks root.", r.Stack)
	case !st.managed && !st.moveable:
		return stackproto.MoveResult{}, stackproto.Errorf(stackproto.CodeUnadoptable, "%s", st.moveRefusal)
	case path.Clean(r.FromPath) != path.Join(st.dir, st.file):
		return stackproto.MoveResult{}, stackproto.Errorf(stackproto.CodeInvalid, "%s isn't the file %s's containers were started from.", r.FromPath, r.Stack)
	case st.busy:
		return stackproto.MoveResult{}, stackproto.Errorf(stackproto.CodeBusy, "Something else is running on %s. Try again when it's done.", r.Stack)
	}
	content := st.disk
	f := readCompose(st.name, st.dir, content)
	if !f.ok() {
		return stackproto.MoveResult{}, stackproto.Errorf(stackproto.CodeInvalid, "%s's file doesn't validate, so it can't be moved.", r.Stack)
	}
	lines := strings.Split(content, "\n")
	rewrites := []stackproto.Rewrite{}
	for _, svc := range f.services {
		for _, b := range svc.binds {
			if strings.HasPrefix(b.source, "/") || b.line < 1 || b.line > len(lines) {
				continue
			}
			abs := path.Join(st.dir, b.source)
			lines[b.line-1] = strings.Replace(lines[b.line-1], b.source, abs, 1)
			rewrites = append(rewrites, stackproto.Rewrite{Line: b.line, From: b.source, To: abs})
		}
	}
	slices.SortFunc(rewrites, func(a, b stackproto.Rewrite) int { return a.Line - b.Line })
	moved := strings.Join(lines, "\n")
	dir := path.Join(n.root, r.Stack)
	nf := readCompose(r.Stack, dir, moved)
	plan := stackproto.Plan{Changed: true, Services: []stackproto.ServicePlan{}, RootEquivalent: rootEquivalent(nf)}
	for _, svc := range nf.services {
		plan.Services = append(plan.Services, stackproto.ServicePlan{Name: svc.name, Action: stackproto.ActionRecreate, Image: svc.image, Reason: "its working directory changes"})
	}
	plan.DowntimeS = 1.5 * float64(len(plan.Services))
	if r.DryRun {
		return stackproto.MoveResult{Rewrites: rewrites, Plan: plan, Path: dir}, nil
	}
	from := path.Join(st.dir, st.file)
	subject := fmt.Sprintf("Move %s into the stacks root from %s%s", r.Stack, st.dir, by(r.By, r.Via))
	st.location, st.dir, st.file, st.disk, st.movedFrom = stackproto.LocationRoot, dir, "compose.yaml", moved, from
	c := s.commit(st, stackproto.KindAdopt, subject, moved)
	st.managed = true
	for i := range st.containers {
		st.containers[i].hash = "" // the working-directory label changed: the first deploy recreates them
	}
	return stackproto.MoveResult{Commit: c.Commit.Commit, Rewrites: rewrites, Plan: plan, Path: dir}, nil
}

// logs answers container.logs with a few lines for a simulated container.
func (s *StackNodes) logs(ctx context.Context, n *simNode, raw []byte, progress func(json.RawMessage)) (json.RawMessage, error) {
	var req struct {
		ID     string `json:"id"`
		Tail   string `json:"tail"`
		Follow bool   `json:"follow"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, nodeproto.Errorf(nodeproto.CodeInvalid, "bad request")
	}
	s.mu.Lock()
	var found *simContainer
	for _, st := range n.stacks {
		for i := range st.containers {
			if st.containers[i].container == req.ID {
				c := st.containers[i]
				found = &c
			}
		}
	}
	now := s.now().UTC()
	s.mu.Unlock()
	if found == nil {
		return nil, nodeproto.Errorf(nodeproto.CodeNotFound, "no container %s", req.ID)
	}
	lines := []string{
		"Starting " + found.service + " (" + found.image + ")",
		"Loaded the configuration",
		"Listening for connections",
		"GET /health 200 in 2 ms",
	}
	if found.state != "running" {
		lines = append(lines, "Received SIGTERM, shutting down", "Stopped")
	}
	for i, l := range lines {
		at := now.Add(time.Duration(i-len(lines)) * 7 * time.Minute)
		b, _ := json.Marshal(map[string]string{"stream": "stdout", "line": at.Format(time.RFC3339Nano) + " " + l})
		progress(b)
	}
	if req.Follow {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return json.RawMessage(`{}`), nil
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}
