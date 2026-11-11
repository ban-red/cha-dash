// Package dockerapi is the seam between the stacks module and the Docker
// daemon: the Docker interface the module calls and the shapes it uses.
// The stacks package implements it with the Compose SDK (stacks.SDK);
// stackstest has a fake for tests that need no daemon.
package dockerapi

import (
	"context"
	"errors"
	"time"

	"github.com/compose-spec/compose-go/v2/types"
	"github.com/distribution/reference"

	"dash.cha.sh/internal/node/registry"
)

// Docker is everything the stacks module asks of the Docker daemon,
// through the Compose SDK. stacks.SDK implements it; tests use
// stackstest.Docker, so the whole pipeline (plan, preflight, commit, gate,
// rollback) runs without a daemon.
type Docker interface {
	// Projects lists the compose projects Docker knows about, from their
	// containers' labels (compose ls --all).
	Projects(ctx context.Context) ([]Project, error)
	// Containers lists a project's containers, stopped ones included, with
	// their restart counts (compose ps --all, plus an inspect each).
	Containers(ctx context.Context, project string) ([]Container, error)
	// DryRun runs `up` through Compose's reconciler without applying it.
	// It resolves every image against its registry, so a missing tag fails
	// here. Wrap ErrUnchecked when the registry couldn't be reached.
	DryRun(ctx context.Context, p *types.Project) error
	// Pull pulls the named services' images.
	Pull(ctx context.Context, p *types.Project, services []string, progress func(Event)) error
	// Up applies the project, removing orphans, and waits up to wait for
	// every container to run (and be healthy, where it has a healthcheck).
	Up(ctx context.Context, p *types.Project, wait time.Duration, progress func(Event)) error
	// Recreate is Up with every container recreated, whether its config
	// changed or not (up --force-recreate): a forced re-deploy.
	Recreate(ctx context.Context, p *types.Project, wait time.Duration, progress func(Event)) error
	// Down removes the project's containers and networks (never volumes).
	Down(ctx context.Context, project string, progress func(Event)) error
	// Stop stops the project's containers and leaves them (compose stop).
	Stop(ctx context.Context, project string, progress func(Event)) error
	// Start starts the project's existing containers (compose start). It
	// creates none.
	Start(ctx context.Context, project string, progress func(Event)) error
	// Restart restarts the project's containers (compose restart).
	Restart(ctx context.Context, project string, progress func(Event)) error
	// Volumes lists the project's named volumes by their Docker names
	// (those labelled with the compose project), sorted.
	Volumes(ctx context.Context, project string) ([]string, error)
	// RemoveVolumes removes the named volumes. Each must be unused.
	RemoveVolumes(ctx context.Context, names []string) error
	// ImageRefs is, per service, the image its container runs as a
	// pullable digest reference ("nginx@sha256:…"), for pinning rollbacks.
	// Services whose image has no registry digest are left out.
	ImageRefs(ctx context.Context, project string) (map[string]string, error)
	// ImageDigest is the registry digest reference ("nginx@sha256:…") of
	// the image the engine has for image ("nginx:1.27"), as a pull left
	// it: what a container created from image now would run. "" when the
	// engine has no such image, or it has no registry digest (built or
	// loaded locally).
	ImageDigest(ctx context.Context, image string) (string, error)
}

// Registry answers what a tag's registry has for it now, without pulling:
// a HEAD for its manifest (registry.Checker, with the node's logins and
// its cache). stack.update.check asks it. stackstest.Docker fakes it.
type Registry interface {
	Ask(ctx context.Context, tagged reference.NamedTagged, fresh bool) registry.Answer
}

// SelfUpdater is what Cha Dash updating itself asks of Docker beyond
// Docker: the hub's container is recreated on its own, from the config it
// runs with, so the node never needs the hub's compose files and never
// touches any other service (its own included). The node's Docker module
// implements it; stackstest.Docker fakes it.
type SelfUpdater interface {
	// PullImage pulls ref and returns the digest reference it resolved to
	// ("ghcr.io/ban-red/chadash@sha256:…"), sending each progress line.
	PullImage(ctx context.Context, ref string, progress func(line string)) (string, error)
	// RecreateImage replaces the container id with one from the same
	// config (name, labels, networks, volumes) running image, and returns
	// the new container's ID. If it fails after stopping the old one, it
	// puts the old one back.
	RecreateImage(ctx context.Context, id, image string, progress func(line string)) (string, error)
	// RollbackImage is RecreateImage for a rollback: the new container
	// starts even when the one it replaces has stopped (the update crashed).
	RollbackImage(ctx context.Context, id, image string, progress func(line string)) (string, error)
}

// ErrUnchecked marks a preflight that couldn't reach a registry: "couldn't
// check" is not "would fail", and the message says which.
var ErrUnchecked = errors.New("couldn't reach the registry to check the images")

// Project is a compose project as Docker's labels describe it.
type Project struct {
	Name        string
	Status      string   // Compose's own summary: "running(2)", "exited(1)"
	ConfigFiles []string // absolute paths
	WorkingDir  string
}

// Container is one container of a project.
type Container struct {
	ID           string
	Name         string
	Service      string
	Image        string // as configured: "nginx:1.28"
	State        string // running, exited, restarting, created, paused, dead
	Health       string // healthy, unhealthy, starting, "" without a healthcheck
	ExitCode     int
	RestartCount int
	ConfigHash   string // com.docker.compose.config-hash
	// ConfigFiles are the compose files it was created from, as its
	// com.docker.compose.project.config_files label names them ("-" for
	// standard input).
	ConfigFiles []string
	Created     time.Time
}

// Event is one Compose progress event: "web  Recreated".
type Event struct {
	ID     string
	Text   string
	Status string // working, done, warning, error
}
