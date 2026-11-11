package stacks

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/compose-spec/compose-go/v2/types"
	cerrdefs "github.com/containerd/errdefs"
	"github.com/distribution/reference"
	"github.com/docker/cli/cli/command"
	"github.com/docker/cli/cli/config"
	"github.com/docker/cli/cli/config/configfile"
	clitypes "github.com/docker/cli/cli/config/types"
	"github.com/docker/cli/cli/flags"
	"github.com/docker/compose/v5/pkg/api"
	"github.com/docker/compose/v5/pkg/compose"
	"github.com/moby/moby/client"

	noderegistry "dash.cha.sh/internal/node/registry"
)

// SDK is Docker through the Compose SDK, in process: no docker CLI, the
// same reconciler and config hashes as `docker compose` (ADR-0020). It
// needs a daemon, so it's exercised by the engine tests (engine_test.go,
// bun run test:engine), not by a plain `go test`.
type SDK struct {
	cli command.Cli
	// Logins are the registry logins pulls and the dry run may use (the
	// node's Docker config, filtered by images.registries). Nil: none.
	// The Compose SDK never sees the host's own ~/.docker config, so no
	// other login is ever sent.
	Logins *noderegistry.Logins
}

var _ Docker = (*SDK)(nil)

// NewSDK connects to host (unix:///var/run/docker.sock, tcp://…), or the
// usual way when it's empty (DOCKER_HOST, or the default socket). The node
// passes the host its Docker module uses, so both reach the same daemon.
func NewSDK(host string) (*SDK, error) {
	if err := privateConfigDir(); err != nil {
		return nil, err
	}
	cli, err := command.NewDockerCli()
	if err != nil {
		return nil, err
	}
	opts := &flags.ClientOptions{}
	if host != "" {
		opts.Hosts = []string{host}
	}
	if err := cli.Initialize(opts); err != nil {
		return nil, err
	}
	return &SDK{cli: cli}, nil
}

// privateConfigDir points the Docker CLI's default config directory at an
// empty one of the node's own, once. Compose's dry run builds a Docker CLI
// of its own with the default config, which would otherwise be the host's
// ~/.docker (or DOCKER_CONFIG's), logins and helpers included; the node's
// logins reach Compose only through loginCli.
func privateConfigDir() error {
	configDirOnce.Do(func() {
		var dir string
		if dir, configDirErr = os.MkdirTemp("", "chadash-node-docker-config-"); configDirErr == nil {
			config.SetDir(dir)
		}
	})
	return configDirErr
}

var (
	configDirOnce sync.Once
	configDirErr  error
)

// service is a Compose service whose events go to progress. Each operation
// gets its own, so concurrent stacks don't mix their progress.
func (d *SDK) service(progress func(Event), dryRun bool) (api.Compose, error) {
	opts := []compose.Option{compose.WithPrompt(compose.AlwaysOkPrompt()), compose.WithEventProcessor(events{progress})}
	if dryRun {
		opts = append(opts, compose.WithDryRun)
	}
	return compose.NewComposeService(loginCli{d.cli, d.configFile()}, opts...)
}

// loginCli is the Docker CLI with the node's logins as its config file:
// Compose asks it for a registry's login on every pull, and the dry run's
// registry lookups too.
type loginCli struct {
	command.Cli
	cf *configfile.ConfigFile
}

func (c loginCli) ConfigFile() *configfile.ConfigFile { return c.cf }

// configFile is a config file holding only the logins the node may use, a
// new one per operation so a `docker login` on the host counts at once.
func (d *SDK) configFile() *configfile.ConfigFile {
	cf := configfile.New("")
	for host, lg := range d.Logins.All() {
		addr := noderegistry.ServerAddress(host)
		cf.AuthConfigs[addr] = clitypes.AuthConfig{Username: lg.Username, Password: lg.Password, ServerAddress: addr}
	}
	return cf
}

// loginError says a refusal for a missing login in the registry sentence:
// the registry of the first image, among those the error names or else
// all of them, whose registry wants a login. Anything else passes through.
func (d *SDK) loginError(p *types.Project, services []string, err error) error {
	if err == nil || !noderegistry.IsAuthError(err) {
		return err
	}
	if len(services) == 0 {
		services = sortedKeys(p.Services)
	}
	var domains []string
	for _, s := range services {
		n, perr := reference.ParseNormalizedNamed(p.Services[s].Image)
		if perr != nil {
			continue
		}
		dom := reference.Domain(n)
		if strings.Contains(err.Error(), dom) || strings.Contains(err.Error(), reference.FamiliarName(n)) {
			domains = append([]string{dom}, domains...)
		} else {
			domains = append(domains, dom)
		}
	}
	if len(domains) == 0 {
		return err
	}
	_, have := d.Logins.For(domains[0])
	return d.Logins.Describe(noderegistry.LoginErrorFor(err, domains[0], have))
}

// Projects implements Docker.
func (d *SDK) Projects(ctx context.Context) ([]Project, error) {
	svc, err := d.service(nil, false)
	if err != nil {
		return nil, err
	}
	list, err := svc.List(ctx, api.ListOptions{All: true})
	if err != nil {
		return nil, err
	}
	out := make([]Project, 0, len(list))
	for _, l := range list {
		p := Project{Name: l.Name, Status: l.Status, ConfigFiles: splitFiles(l.ConfigFiles)}
		if cs, err := svc.Ps(ctx, l.Name, api.PsOptions{All: true}); err == nil && len(cs) > 0 {
			p.WorkingDir = cs[0].Labels[api.WorkingDirLabel]
		}
		out = append(out, p)
	}
	return out, nil
}

// splitFiles reads Compose's comma-separated config_files label.
func splitFiles(label string) []string {
	var out []string
	for f := range strings.SplitSeq(label, ",") {
		if f = strings.TrimSpace(f); f != "" {
			out = append(out, f)
		}
	}
	return out
}

// Containers implements Docker.
func (d *SDK) Containers(ctx context.Context, project string) ([]Container, error) {
	svc, err := d.service(nil, false)
	if err != nil {
		return nil, err
	}
	cs, err := svc.Ps(ctx, project, api.PsOptions{All: true})
	if err != nil {
		return nil, err
	}
	out := make([]Container, 0, len(cs))
	for _, c := range cs {
		ct := Container{
			ID: c.ID, Name: c.Name, Service: c.Service, Image: c.Image,
			State: string(c.State), Health: string(c.Health), ExitCode: c.ExitCode,
			ConfigHash:  c.Labels[api.ConfigHashLabel],
			ConfigFiles: splitFiles(c.Labels[api.ConfigFilesLabel]),
			Created:     time.Unix(c.Created, 0),
		}
		info, err := d.cli.Client().ContainerInspect(ctx, c.ID, client.ContainerInspectOptions{})
		if err != nil {
			return nil, err
		}
		ct.RestartCount = info.Container.RestartCount
		// The list names the image by ID once its tag has moved (a pull
		// for an update, say); the config keeps the reference it was
		// created from.
		if cfg := info.Container.Config; cfg != nil && cfg.Image != "" {
			ct.Image = cfg.Image
		}
		// Compose's list can leave Health empty, say while a container
		// restarts, and empty reads as "no healthcheck". Inspect knows.
		if st := info.Container.State; st != nil && st.Health != nil {
			ct.Health = string(st.Health.Status)
		}
		out = append(out, ct)
	}
	return out, nil
}

func upOptions(p *types.Project, wait time.Duration) api.UpOptions {
	return upOptionsWith(p, wait, api.RecreateDiverged)
}

func upOptionsWith(p *types.Project, wait time.Duration, recreate string) api.UpOptions {
	return api.UpOptions{
		Create: api.CreateOptions{
			Recreate:             recreate,
			RecreateDependencies: recreate,
			RemoveOrphans:        true, // for an owned stack, the file is the whole truth
			QuietPull:            true,
		},
		Start: api.StartOptions{Project: p, Wait: wait > 0, WaitTimeout: wait},
	}
}

// DryRun implements Docker.
func (d *SDK) DryRun(ctx context.Context, p *types.Project) error {
	svc, err := d.service(nil, true)
	if err != nil {
		return err
	}
	if err := svc.Up(ctx, p, upOptions(p, 0)); err != nil {
		if unreachable(err) {
			return fmt.Errorf("%w: %v", ErrUnchecked, err)
		}
		return d.loginError(p, nil, err)
	}
	return nil
}

// unreachable tells "couldn't ask the registry" from "the registry said no".
func unreachable(err error) bool {
	s := strings.ToLower(err.Error())
	for _, w := range []string{"dial tcp", "no such host", "i/o timeout", "tls handshake timeout", "connection refused", "network is unreachable", "context deadline exceeded"} {
		if strings.Contains(s, w) {
			return true
		}
	}
	return false
}

// Pull implements Docker.
func (d *SDK) Pull(ctx context.Context, p *types.Project, services []string, progress func(Event)) error {
	sub, err := p.WithSelectedServices(services)
	if err != nil {
		return err
	}
	svc, err := d.service(progress, false)
	if err != nil {
		return err
	}
	return d.loginError(p, services, svc.Pull(ctx, sub, api.PullOptions{Quiet: true}))
}

// Up implements Docker.
func (d *SDK) Up(ctx context.Context, p *types.Project, wait time.Duration, progress func(Event)) error {
	svc, err := d.service(progress, false)
	if err != nil {
		return err
	}
	return d.loginError(p, nil, svc.Up(ctx, p, upOptions(p, wait)))
}

// Recreate implements Docker.
func (d *SDK) Recreate(ctx context.Context, p *types.Project, wait time.Duration, progress func(Event)) error {
	svc, err := d.service(progress, false)
	if err != nil {
		return err
	}
	return d.loginError(p, nil, svc.Up(ctx, p, upOptionsWith(p, wait, api.RecreateForce)))
}

// Down implements Docker.
func (d *SDK) Down(ctx context.Context, project string, progress func(Event)) error {
	svc, err := d.service(progress, false)
	if err != nil {
		return err
	}
	return svc.Down(ctx, project, api.DownOptions{RemoveOrphans: true})
}

// Stop implements Docker.
func (d *SDK) Stop(ctx context.Context, project string, progress func(Event)) error {
	svc, err := d.service(progress, false)
	if err != nil {
		return err
	}
	return svc.Stop(ctx, project, api.StopOptions{})
}

// Start implements Docker. With no project given, Compose rebuilds it
// from the containers' labels, so no file or secret is needed.
func (d *SDK) Start(ctx context.Context, project string, progress func(Event)) error {
	svc, err := d.service(progress, false)
	if err != nil {
		return err
	}
	return svc.Start(ctx, project, api.StartOptions{})
}

// Restart implements Docker.
func (d *SDK) Restart(ctx context.Context, project string, progress func(Event)) error {
	svc, err := d.service(progress, false)
	if err != nil {
		return err
	}
	return svc.Restart(ctx, project, api.RestartOptions{})
}

// Volumes implements Docker: the volumes labelled with the project, as
// Compose labels the named volumes it creates. External ones carry no
// such label.
func (d *SDK) Volumes(ctx context.Context, project string) ([]string, error) {
	vs, err := d.cli.Client().VolumeList(ctx, client.VolumeListOptions{Filters: make(client.Filters).Add("label", api.ProjectLabel+"="+project)})
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(vs.Items))
	for _, v := range vs.Items {
		out = append(out, v.Name)
	}
	slices.Sort(out)
	return out, nil
}

// RemoveVolumes implements Docker. It never forces: a volume a container
// still uses stays, and the error says so.
func (d *SDK) RemoveVolumes(ctx context.Context, names []string) error {
	var errs []error
	for _, n := range names {
		if _, err := d.cli.Client().VolumeRemove(ctx, n, client.VolumeRemoveOptions{}); err != nil {
			errs = append(errs, fmt.Errorf("remove volume %s: %w", n, err))
		}
	}
	return errors.Join(errs...)
}

// ImageRefs implements Docker: per service, the registry digest of the
// image its container runs, from the image's RepoDigests.
func (d *SDK) ImageRefs(ctx context.Context, project string) (map[string]string, error) {
	svc, err := d.service(nil, false)
	if err != nil {
		return nil, err
	}
	cs, err := svc.Ps(ctx, project, api.PsOptions{All: true})
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, c := range cs {
		info, err := d.cli.Client().ContainerInspect(ctx, c.ID, client.ContainerInspectOptions{})
		if err != nil {
			return nil, err
		}
		img, err := d.cli.Client().ImageInspect(ctx, info.Container.Image)
		if err != nil {
			continue // removed since, or never pulled from a registry
		}
		ref := c.Image
		if cfg := info.Container.Config; cfg != nil && cfg.Image != "" {
			ref = cfg.Image // as in Containers: the list's may be an ID
		}
		for _, rd := range img.RepoDigests {
			if sameRepo(ref, rd) {
				out[c.Service] = rd
				break
			}
		}
		if _, ok := out[c.Service]; !ok {
			// The containerd image store keeps no RepoDigests once the tag
			// moves on; the image's own digest is the registry's.
			if d := noderegistry.Digest(nil, img.Descriptor, stripTag(strings.SplitN(ref, "@", 2)[0])); d != "" {
				out[c.Service] = stripTag(strings.SplitN(ref, "@", 2)[0]) + "@" + d
			}
		}
	}
	return out, nil
}

// ImageDigest implements Docker: the repo digest of the image the engine
// has for the reference, for the same repository.
func (d *SDK) ImageDigest(ctx context.Context, image string) (string, error) {
	img, err := d.cli.Client().ImageInspect(ctx, image)
	if cerrdefs.IsNotFound(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	for _, rd := range img.RepoDigests {
		if sameRepo(image, rd) {
			return rd, nil
		}
	}
	repo := stripTag(strings.SplitN(image, "@", 2)[0])
	if d := noderegistry.Digest(nil, img.Descriptor, repo); d != "" {
		return repo + "@" + d, nil
	}
	return "", nil
}

// events adapts Compose's event processor to a progress callback.
type events struct{ fn func(Event) }

func (e events) Start(context.Context, string) {}
func (e events) Done(string, bool)             {}
func (e events) On(rs ...api.Resource) {
	if e.fn == nil {
		return
	}
	for _, r := range rs {
		st := "done"
		switch r.Status {
		case api.Working:
			st = "working"
		case api.Warning:
			st = "warning"
		case api.Error:
			st = "error"
		}
		e.fn(Event{ID: r.ID, Text: strings.TrimSpace(r.Text + " " + r.Details), Status: st})
	}
}
