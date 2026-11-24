# internal/node/stacks

The node's stacks module. Cha Dash owns compose stacks on the host the node runs on ([ADR-0006](../../../docs/adr/0006-owned-stacks-and-thin-node.md)) and deploys them with the Compose SDK and go-git ([ADR-0020](../../../docs/adr/0020-node-deploys-with-compose-sdk-and-go-git.md)). Only `chadash-node` links this package. The hub talks to it through the verbs in [`internal/stackproto`](../../stackproto).

## Layout

- The stacks root defaults to `/opt/stacks`. It uses Dockge's layout: `<root>/<stack>/compose.yaml` and an optional `.env`. `compose.yml`, `docker-compose.yaml` and `docker-compose.yml` work too.
- The root is a git repository, created on first use with a `.gitignore` that keeps `.env` files out. Every change Cha Dash makes is a commit.
- A stack adopted in place **outside** the root is listed in `.chadash/stacks.json`. A shadow copy of its file at `.chadash/shadow/<stack>/<file>` is what git versions. The real file stays where it is, and a deploy writes it there.
- Commits carry trailers the module reads back: `Chadash-Kind` (deploy, rollback, adopt, unadopt, accept, self-update, remove), `Chadash-Stack`, `Chadash-Actor`, on deploys `Chadash-Previous-Image: <service>=<repo>@sha256:…` for each image that was running when the deploy started, and on a move `Chadash-Moved-From: <the old file>`. A deploy a git sync started also carries `Chadash-Source: <url>@<sha>`, and its subject reads "by git sync for sam".
- Files are staged by writing the git index directly. `Worktree.Add` would walk the whole worktree, and a stack directory often holds its data too.

## Verbs

| Verb | Policy | What it does |
|---|---|---|
| `stack.list` | `stacks.read` | Managed stacks: status from Docker, drift, protected, last commit, `secret_names` (the `${secret:…}` names the committed file references, for the hub's list of who uses a secret; the hub never sends one on its strength), and `up_from`: the compose file the containers were last brought up from when it isn't the stack's own (another tool deployed it last). Labels from before the stack moved into the root, its old file or `-` for standard input, don't count while the containers carrying them were created before the move; one another tool recreates after it does. `stack.get` says the same |
| `stack.detect` | `stacks.read` | Running compose projects that aren't managed yet (found by their labels), plus root directories nobody adopted. Each says whether it can be adopted, and why not. A running project with a directory of its name in the root is offered with that directory's file, whatever its labels say: that's how a project another tool deployed from inside its container is brought over |
| `stack.get` | `stacks.read` | One stack: the committed file (or the file at commit `at`), `.env` key names only, `x-chadash`, containers, the project's named volumes, the last 50 commits, referenced secrets, and for a root stack `untracked`: the folder's top-level entries git doesn't hold, `.env` files aside (a directory is listed when any file under it isn't tracked, and the walk stops at the first one), which `stack.remove` deletes for good. A stack `stack.remove` took out of the root answers `not_found`, except with `at`: then it's that version (the remove commit stands for the one before it) and its history, to restore from |
| `stack.validate` | `stacks.read` | Loads a proposed file with compose-go. Secret references are checked for syntax, never resolved. The guard's refusals are errors and its root-equivalent findings warnings (see "What a stack may do on the host"). Returns messages with line numbers |
| `stack.plan` | `stacks.read` | Compares config hashes (`compose.ServiceHash`) with the running containers' labels. Lists services to create, recreate (and pull) or remove, a downtime estimate, and `root_equivalent`: what the file does that amounts to root on the host. Refuses what the guard refuses (`invalid`) and recreating or removing a container `docker.protect` names (`protected`) |
| `stack.deploy` | `stacks.deploy` | The seven steps below. With `force` (the hub's `stack.redeploy`) the same file deploys too: every service's image is pulled again, but a held one's, and every container is recreated (`Docker.Recreate`, `up --force-recreate`). The commit reads "Redeploy <name>: …", kind `deploy` |
| `stack.rollback` | `stacks.deploy` | An earlier commit's file as a new commit, through the same steps. The services it recreates are pinned to the digests they last ran; the rest are left as they are. On a removed stack it restores the file ("Restore … from …"); the remove commit itself stands for the one before it |
| `stack.stop` | `stacks.deploy` | `compose stop`: the containers stay, stopped. The stack reads `stopped`, which is a state, not drift |
| `stack.start` | `stacks.deploy` | `compose start` of the containers there are. With none at all (never up, or down) it's `not_deployed`, and the hub deploys the current commit instead: a deploy of the file at HEAD isn't `unchanged` when the stack has no containers |
| `stack.restart` | `stacks.deploy` | `compose restart`, then the deploy's gate (every container running, and healthy where it has a check, within `wait`, then the soak). It only reports: `healthy`, and the services that failed in `unhealthy`. Nothing rolls back |
| `stack.down` | `stacks.deploy` | `compose down`: the containers and the project's networks go. Named volumes always stay (`volumes_kept`), and the stack stays managed at its commit |
| `stack.remove` | `stacks.remove` | Down, then the stack leaves the repo as a commit (`Chadash-Kind: remove`), so the history keeps it and `stack.rollback` restores it. In the root its folder is deleted, everything in it (data beside the file too), except its env files (`.env`, `*.env`), which git doesn't hold: they move to `<root>/.chadash/removed/<stack>/<commit>` (`env_kept`), `stack.rollback` restoring the stack puts the latest back, and a removal prunes any older than 30 days. A drifted file is refused (`drift`) rather than lose the edits. Adopted in place, its files stay where they are (`files_kept`) and only its registration and shadow copy go. Named volumes stay unless `volumes` is set, then they're removed (`volumes_removed`). Off by default |
| `stack.update.check` | `stacks.deploy` | For each service of the committed file, the digest its container runs (`current`, its image's repo digest) and the one its tag's registry has now (`latest`, a `HEAD` for the manifest, kept 6 hours as `image.check` keeps it; `fresh` asks again after a minute), and `moved`. Nothing is pulled. A service pinned by digest in the file, built locally, or with no container says why in `reason` (a hold is the hub's: it sends it with `stack.update`); a registry that needs a login says "ghcr.io needs a login, and this node has none for it." (`login: needed`), and `login: used` when the node logged in |
| `stack.update` | `stacks.deploy` | New images, the file unchanged (see "Updating a stack"). Answers a `DeployResult` whose plan lists the services recreated, each with `from` and `to` digests |
| `stack.adopt` | `stacks.adopt` | Adopt in place: commit a root directory, or register an external path and start its shadow history. Nothing moves and nothing restarts. On a drifted stack it accepts the edits made outside Cha Dash |
| `stack.unadopt` | `stacks.adopt` | Stop versioning a stack. Its files and containers stay as they are |
| `stack.remote.check` | `stacks.sync` | A branch's tip on a git remote, listed without fetching. Over SSH it also returns the host key the server presented, for the hub to pin |
| `stack.fetch` | `stacks.sync` | A shallow fetch of the branch into the node's cache, then one file at the tip: its content, the commit, its subject and author. Over SSH only the pinned host key is accepted |
| `stack.move` | `stacks.adopt` | Bring a project into the root, keeping its name (see "Moving into the root"). `dry_run` answers the same and leaves nothing behind |
| `stack.selfupdate` | `stacks.selfupdate` | Update the hub's container to a tag (see "Cha Dash updates itself"). Off by default |
| `stack.selfupdate.result` | `stacks.selfupdate` | The last self-update (`running` while one runs), whether this node can update the hub, and the hub's image now |

Errors are `stackproto.Error{code, message}`, and `Error()` reads `<code>: <message>`. `stackproto.ErrorFrom` gets the code back even if a transport passes only the text. Blocked, rolled back and stuck are outcomes in `DeployResult`, not errors.

## Moving into the root

`stack.move {stack, from_path | content, env?}` (`move.go`) copies a project's file into `<root>/<stack>/compose.yaml`, and its `.env` beside it, keeping the project name so volumes and networks stay.

- **From the node** (`from_path`): the file must be the one Docker's labels name for the running project (one file, readable, outside the node's own directories, as for adopting), or the registered file of a stack adopted in place. A path the hub makes up is refused. The `.env` beside it comes along. Both are read only as regular files: never through a symlink, never a FIFO or a device (`Lstat`, then `O_NOFOLLOW|O_NONBLOCK`, then a check that the opened file is the one seen), and a `.env` in the node's own directories is refused (`unadoptable`).
- **From the hub** (`content`, `env`): an importer's copy, validated like any draft.
- **Relative paths** become absolute against the old file's directory, each listed with its line: short and long bind sources (`./data` → `/srv/app/data`), `env_file`, `build` and `build.context`, and top-level `configs` and `secrets` files. Only those scalars change; quoting, comments and the rest stay. An `env_file` naming the `.env` that moves along stays relative. With supplied content the old directory isn't known, so a relative path refuses the move and names its line. An `env_file` made absolute is outside the stack's directory, which the guard refuses, so such a move is refused too.
- **Nothing runs.** The files are staged in `<root>/.chadash/move-*/<stack>`, which `stack.list` and `stack.detect` never look in, then validated, guarded (as at `<root>/<stack>`) and planned against the running containers. Only a real move renames the directory into place, then commits it as `Chadash-Kind: adopt` with `Chadash-Moved-From`. An in-place registration and its shadow copy go. A refusal or a dry run removes the staging directory, and the node removes any a crash left behind when it starts. The plan usually recreates everything once, because the containers' working-directory label changes.
- **Refused:** a stack already managed in the root, an existing `<root>/<stack>` (anything at all), a protected project, what the guard refuses, and an invalid file.
- `stack.detect` says `moveable`, or `move_refusal`. `stack.get` on a moved stack says `moved_from` while the old file is still there.

## Cha Dash updates itself

`stack.selfupdate {image, ref}` (`selfupdate.go`) runs only on a node in the hub's compose project (`Options.SelfProject`) that can recreate containers (`Options.SelfUpdate`, the node's Docker module). The hub is the one running container in that project whose image is `ghcr.io/ban-red/chadash`, leaving out stopped leftovers a recreate couldn't remove (`<name>-chadash-old-<time>`); `chadash-node` is never touched. The hub's image must have a registry digest to roll back to: a hub built or loaded on the host is refused (`conflict`) before anything changes, since its tag is the one the pull moves.

1. `image` is a tag, or `ghcr.io/ban-red/chadash:<tag>`. Another repository or a digest is `invalid`.
2. The result is written to `.chadash/selfupdate.json` as `running`, with the hub's task ID, before anything changes.
3. Pull the tag and pin its digest (`…:0.3.0@sha256:…`). A failed pull is `blocked`. The digest the hub already runs is `unchanged`.
4. Recreate the hub's container from its own config with the pinned image (`RecreateImage`; a failure puts the old container back: `blocked`).
5. Gate: the new container, by the ID `RecreateImage` returned, must report healthy within 120 s. Exited, restarting or unhealthy fails at once.
6. On failure, recreate that container with the previous digest and gate the one that returns: `rolled_back`, or `stuck`.
7. Commit `.chadash/selfupdate.json` with `Chadash-Kind: self-update` under the project's name, so it shows in that stack's history, then write the final result.

The work runs on even when the request's context ends: the hub that asked is the one going away. `stack.selfupdate.result` reads the file. A `running` record that no update holds means the node stopped mid-update, and it reads as `stuck` with a sentence. The policy grant is off by default. `deploy/compose.yaml` turns it on for the node beside the hub with `CHADASH_NODE_SELFUPDATE`.

## The deploy pipeline

1. **Validate.** The loader, secret references, `x-chadash`, the guard. Every reference must come with the request. The guard runs again on the file loaded with the real secret values, since a value can be a path.
2. **Plan** from config hashes against the running containers. A file equal to the last commit is `unchanged`, and nothing happens, unless the deploy is forced: then every service is planned as a recreate ("forced re-deploy") and a pull (`forceAll` in `plan.go`). A plan that recreates or removes a protected container (`docker.protect`, the hub, the node) is refused (`protected`).
3. **Preflight.** A dry run through Compose's reconciler resolves every image, so a bad tag is `blocked` before anything stops. A registry the node can't reach reads "couldn't check", not "would fail".
4. **Commit** the attempt (`Deploy media: recreate web · by sam via web · t_…`), recording the images running now.
5. **Pull** what changed, then **up --wait**. Progress streams as `stackproto.Progress`.
6. **Health gate.** A soak (default 20 s; `x-chadash.soak`) fails on any exit, restart or unhealthy state, or on `restarting`. `--wait` alone passed a crash loop in spike 4.6.
7. **Keep it, or roll back.** The previous file comes back as a new commit, with the image of each service it recreates pinned to the digest it last ran (only the image scalar changes, so comments stay). A service the attempt didn't touch still runs that file, so it isn't pinned or recreated. It goes through the same gate with a shorter soak (default 5 s; `x-chadash.rollback_soak`). If that fails too, the outcome is `stuck`. A brand-new stack that fails is taken down again and leaves the repo; the hub keeps its draft.

Other rules:
- One operation per stack at a time (`busy`). The lifecycle verbs hold the same lock, check `expect_head` the same way, and refuse (`protected`) Cha Dash's own stack and a stack with any container `docker.protect` names, since they touch every container. A name that isn't a stack is `not_found`; one that exists but isn't adopted is `not_managed`.
- `expect_head` refuses a deploy planned against an older commit (`conflict`).
- A file on disk that differs from its last commit refuses a deploy (`drift`) until the edits are accepted with `stack.adopt`.

## Updating a stack

`stack.update {name, expect_head, services?, hold?, expect?, secrets, by, via, ref}` (`update.go`) takes a managed stack through the deploy's steps with its committed file:

1. **Validate** the committed file, loaded with the secrets the request carries.
2. **Plan**: the services to update are the running ones on a registry tag, limited to `services` when set, without those in `hold`. Pinned by digest, built locally (no repo digest) and held services are left alone, and a service whose container runs a held digest stays on it.
3. **Preflight**: the dry run, as for a deploy.
4. **Pull** those tags, before any commit (pulling changes no container). A failed pull is `blocked`, and a registry that wants a login the node hasn't got says so in its sentence. The services whose image digest moved are the update; the plan lists only them, with `from` and `to`. A digest other than `expect` (what the hub planned from the check) still updates, and the plan's reason says so. Nothing moved: `unchanged`, and no commit. A service outside the update whose tag moved anyway (it shares the image) is kept on the digest it runs.
5. **Commit** with no file change (`Chadash-Kind: update`, a `Chadash-Previous-Image` trailer per moved service): `Update media: web sha256:abc1234 → sha256:def5678 · by sam via web · t_…`.
6. **Up --wait** recreates what moved (Compose compares each container's image digest), then the **health gate**.
7. **Roll back** on failure: the moved services back on the digests they ran, through the gate, as a rollback commit that leaves the file as it was (the digests are pinned in memory, as a hold keeps them, so the next update asks about the tags again); `stuck` if that fails too.

A later `stack.rollback` to the commit before an update pins the old digests from the update's trailers: a rollback keeps the pin of a service that runs another digest than its pin, even when its config is unchanged. It refuses what a deploy refuses (`busy`, `conflict`, `protected` for Cha Dash's own stack or a moved service's container in `docker.protect`, `not_managed`, `not_found`, `invalid`), a drifted file (`drift`: an update runs the committed file, not the edited one), and a stack with no containers (`not_deployed`). `stack.update.check` refuses the same, but takes no lock and no head.

## Private registries

The node logs in to a registry only when the policy lists it in `images.registries` and its Docker config file has a login for it (`/etc/chadash-node/docker-config.json`, `CHADASH_NODE_DOCKER_CONFIG`; `internal/node/registry`). Deploy, rollback and update pulls and the dry run use those logins: `SDK.Logins` gives the Compose SDK a config file holding only them, never the host's own `~/.docker`; `NewSDK` points the Docker CLI's default config directory at an empty one of its own, so Compose's dry run, which builds a CLI with the default config, doesn't read it either. `stack.update.check` logs in through the same checker as `image.check`. A login never reaches the hub: replies, progress, errors, logs and commits carry the sentence "<registry> needs a login, and this node has none for it." at most.

## What a stack may do on the host

`stacks.deploy` runs the compose files the hub sends, and a compose file can mount the host's disk, run privileged or share the host's namespaces. **An admin who can deploy is root on the node's host, by design** (stacks need bind mounts for media libraries and `cap_add` for VPN containers). The guard (`guard.go`) holds back what would hand a stack the node's own keys:

- **Always refused**, whatever the policy says: binding the Docker socket (`/var/run/docker.sock`, `/run/docker.sock`, `CHADASH_NODE_DOCKER_HOST`'s path), `/`, the node's directory (`/etc/chadash-node`, its identity) or the pairing volume (`/pairing`), or any path that contains one of them; the node's own volumes (by name, read from its container's mounts) and their host paths; local-driver volumes and file secrets or configs on those paths; `volumes_from` another container; `env_file` and `label_file` outside the stack's directory; `include`; `extends` from another file. The references the loader would read are checked in a first pass that reads no other file, so a refused `env_file` is never opened.
- **Denied by the policy, or flagged:** `privileged` (and `security_opt` that turns confinement off), `host_namespaces` (`network_mode`, `pid`, `ipc`, `uts`, `userns_mode` or `cgroup` set to `host` or another container), `devices` (also `device_cgroup_rules`, `gpus`), `cap_add`, and `host_binds` (host paths outside the stack's directory, or outside `stacks.bind_roots` when `host_binds` is denied). Nothing is denied by default; validation warns about each and the plan lists them as `root_equivalent`, which the hub shows at the top of the deploy confirmation.
- **Adopting** reads a running project's compose file only if it's an absolute `.yaml` or `.yml` path outside the node's own directories: anything that can start a container can set the labels that name it. A project started from stdin (labels name `-`, as Hawser does) uses the one compose file in its working directory instead, when there's exactly one; with none or several it says why. The first deploy's plan shows whether that file matches what runs.

To lock a node down, list features in `stacks.deny` (with `bind_roots` for the paths stacks may use), or remove `deploy` from `stacks.allow`.

## Git remotes

A stack that follows git ([ADR-0021](../../../docs/adr/0021-git-sync-and-deploy-webhooks.md)) reads one file from a remote. The remote is an input, never history to merge: the stacks root only changes when the hub deploys that content, like any deploy.

- **The cache** is in the node's own directory (`<CHADASH_NODE_DIR>/git-cache`), never under the stacks root. There's one bare, shallow repository per remote and branch, named by a hash of the normalized URL (lowercase scheme and host, no default port, no trailing `/` or `.git`) and the branch, so stacks that follow the same remote share it. A cache that fails to fetch is thrown away and fetched again once; if that fails too, the cache is removed. Caches no fetch used for 14 days are removed when the node starts, and at most hourly after a fetch.
- **Limits.** 60 s per call, 1 MiB per file and 64 MiB written per fetch (`Options.FetchTimeout`, `Options.MaxFile`, `Options.MaxFetch`). A fetch past 64 MiB is stopped (`invalid`) and its cache removed; the cap counts the pack go-git writes, so it holds over https, ssh and file alike. Only depth 1 of one branch is fetched, without tags.
- **Redirects.** Over HTTP, only the first request may redirect (go-git's default). With `stacks.remotes` set, the target must be in it (`forbidden` otherwise). A redirect never leaves https, and the credential is dropped when the host or port changes.
- **What it reaches.** `https://`, `http://` and `ssh://` only (`file://` is for tests). A URL with a user or password in it, or scp-style `git@host:path`, is refused (`invalid`): the user goes with the credential. The policy's `stacks.remotes` limits the hosts (`forbidden` outside it); an entry without a port matches any port. All of this is checked before any I/O.
- **Credentials.** The hub sends them with each call: none, an HTTPS user and token (the user defaults to `git`), or an SSH private key (the SSH user defaults to `git`). They stay in memory and are never logged; only the host is. Every error is scrubbed of the secret and of any `user:password@` a transport echoes.
- **SSH host keys.** `stack.remote.check` accepts the key the server presents and returns it (`ssh-ed25519 AAAA…`). `stack.fetch` requires a pinned key and accepts only that one; another key fails with a sentence saying it changed.

## Secrets

- A file references a secret as `${secret:name}`. The hub reads the values from its vault (`stacks/<name>`) and sends them with plan, deploy and rollback requests.
- The module substitutes them **inside each parsed string value**, never in the YAML text, so a value can't inject YAML. A `$` in a value is escaped, so Compose doesn't interpolate it again. `$${secret:x}` is a literal.
- Values reach Docker's container config, as with any compose environment, and nothing else. They're never in the stacks root, git, progress, results or errors: messages are scrubbed of every value of 4+ characters. `TestSecretsNeverTouchDisk` scans every file under the root, every git object and every progress message.
- `stackproto.Secrets` prints as `[N secrets redacted]` under `fmt` and `slog`.
- The node's own environment is left out of interpolation. Only the stack's `.env` is used, so a stack renders the same wherever the node runs.

## Protected stacks

**Held services** (the Update Center's holds) come with `stack.plan` and `stack.deploy` as `hold`. A held service the plan would recreate or re-pull is pinned to the registry digest it runs now, beside the tag it runs (`syslog-ng:latest@sha256:…`, as a rollback pins, so the Update Center can still ask about the tag once the hold is released), in the project the deploy applies, never in the committed file, and isn't pulled (`keepHeld` in `plan.go`); its plan line says "held: kept on the image it runs". One the plan leaves alone isn't touched, so a hold costs no recreate. A held service whose image has no registry digest (built locally) can't be kept, and its plan line says so.

Cha Dash's own stack can be viewed and diffed, not deployed (`protected`): `stack.selfupdate` changes the hub's image instead. A stack is protected when its name is in `Options.Protected` or is the node's own compose project (`Options.SelfProject`, asked again at most once a minute until Docker answers), or when a running container or the file uses an image starting with `ghcr.io/ban-red/chadash`. That holds for a running project the node can't adopt too, such as the hub's own with a `compose.override.yaml`: `stack.detect` lists it with `protected` and the reason, and `stack.get` returns a read-only view of it (its containers, no file) instead of `not_found`, so the hub takes no draft for it. Separately, `docker.protect` holds for stack verbs: a deploy, plan or rollback that would recreate or remove a protected container is refused (`Options.ProtectContainer`, the node's `Policy.Protected`).

## x-chadash

```yaml
x-chadash:
  soak: 20s           # every container must stay up this long after a deploy
  rollback_soak: 5s   # the same after an automatic rollback
  wait: 2m            # how long up --wait may take
  description: Media server
  tags: [media]
  household: false
```

Unknown keys and bad values are warnings, never errors.

## Tests

`go test` needs no daemon. `stackstest.Docker` is a fake that behaves by image name (`…unhealthy…`, `…crashloop…`, `…exits…`, `…missing…`) and stamps Compose's real config hashes. It has a registry too: `Push` moves a tag (optionally to an image that turns unhealthy or exits), `Pull` brings it to the engine, and `Up` recreates a container whose digest differs, as Compose does. The tests cover:
- the validator, safe secret substitution, and the hash planner, including foreign hashes meaning "recreate everything once";
- digest pinning, and history and rollback commits;
- blocked, stuck, and a new stack that fails;
- drift, conflict, protected, busy, and a missing secret;
- the guard: every always-refused path and reference (and that a refused `env_file` is never read), each policy denial, root-equivalent warnings in validation and the plan, a secret whose value is a private path, `docker.protect` on deploy, plan and rollback, the node's own project learned late, and adoption refusing the node's files;
- adopt in place (root and external), un-adopt, and accepting edits;
- the lifecycle verbs (`lifecycle_test.go`): stop as a state and not drift, start, restart's gate reporting an unhealthy service without rolling back, down keeping the volume, start after down (`not_deployed`) and a deploy of the same commit bringing it back; remove in the root and in place, with and without volumes, `stack.get` at a removed stack's commits, and the restore by rollback; each verb's refusals (not found, not managed, protected by name and by `docker.protect`, a stale head, busy, invalid) and the policy (`stacks.deploy`, `stacks.remove` off by default);
- git remotes: a fetch from a local repository over `file://` (go-git's in-process server), a new commit, a shared cache, the size, byte and time limits, pruning idle caches, redirects outside the allowlist, the URL and allowlist refusals, scrubbed errors, the auth each credential kind builds and SSH host-key pinning, and the `Chadash-Source` trailer;
- secrets never on disk;
- moving from another tool's file and from an in-place stack, supplied content, every rewrite, and each refusal (`move_test.go`); symlinked and FIFO files refused, and staging outside the stacks (`move_files_test.go`);
- a forced re-deploy (`redeploy_test.go`): the same file pulled and recreated as "Redeploy media", a moved tag's digest running after it, a recreate even when nothing moved, a failing gate rolled back pinned, and a held service recreated on its digest, not pulled;
- updates (`update_test.go`): the check before and after a tag moves, an update recreating only the moved service as an empty commit with its trailer, nothing moved (no commit), a rollback to the commit before it bringing the old digest back, a broken image rolled back pinned, `services` and `hold`, pinned and local images, a registry that needs a login (the check's sentence, the update blocked), secrets, and each refusal of both verbs;
- self-update: a good image, a bad one rolled back, the node's own image and other refusals, the policy grant, and the result while it runs and after the node stopped mid-update (`selfupdate_test.go`); no registry digest to roll back to, and stopped leftovers of earlier recreates (`selfupdate_refs_test.go`).

**The Done-when scenario** is `TestBadDeployRollsBackOnItsOwn`. v1 is healthy. v2 fails its healthcheck, or crash-loops. The gate catches it, and v1 comes back as a new commit pinned to its digest, comments kept. The failed attempt stays in the history, and a good deploy works afterwards. `internal/stacks`'s `TestScenarioBadDeployRollsBackOnItsOwn` runs the same scenario end to end through the action engine.

## What needs a real daemon

## Engine tests

`sdk.go` (the `Docker` implementation over the Compose SDK) runs against a real Docker Engine in `engine_test.go` (`bun run test:engine`, the `engine` build tag, [plan 17](../../../docs/plan/17-test-automation.md#layers)). Images come from a throwaway registry, as canaries committed from a pinned busybox ([`internal/testengine`](../../testengine)). They cover:
- a deploy, an unchanged redeploy, and a good deploy after rollbacks;
- a bad deploy rolling back on its own, for an image that never turns healthy and one that exits at once: pinned to the digest v1 ran (`RepoDigests` give pullable pins, and the rollback pulls by digest), comments kept, the failed attempt in the history;
- the dry run blocking a missing tag, with no commit and the container untouched;
- a new stack whose first deploy fails being taken down, its file removed;
- the lifecycle (`lifecycle_engine_test.go`): stop keeps the same containers, stopped, and the list says stopped without drift; start runs the same ones; restart passes the gate; down removes the containers and the network and keeps the named volume; a never-healthy service fails restart's gate and nothing is rolled back; remove deletes the folder as a commit, keeps the volume, and a rollback restores it; remove with volumes removes them.

- a forced re-deploy (`redeploy_engine_test.go`): the same file, unchanged without force, gets a new container and the moved tag's digest with it;
- updates (`update_engine_test.go`): a stack on a tag, a new image pushed to it, the check saying it moved, the update recreating only that service, a never-healthy image on the tag rolled back to the digest that ran, and a rollback to the commit before the update running the first digest again;
- a private registry behind htpasswd: blocked at the dry run with the login sentence when `images.registries` doesn't list it (the config's login is never sent), deployed, checked (`login: used`) and updated when it does, and the password in no reply, progress line, error, log line or commit.

Not covered yet, each a test to write rather than a run to make: hash parity between `compose.ServiceHash` on a project loaded from memory and labels the CLI stamped; the "couldn't check" classification of registry errors; `docker compose ls` showing node-deployed stacks at their paths; external paths seen from the node's container; self-update (`PullImage`, `RecreateImage`) recreating a container with its labels, networks and volumes; a move of a project another tool started from a host path.
