// bun run lab:push [hub|node|both] [--off]: run this checkout on the lab hub.
//
// It builds the hub (with the SPA) and the node for linux on this machine,
// copies them to <dir>/bin on the lab host, and restarts the service in its
// released image with an override (compose.dev.yaml) that runs the copied
// binary instead of the image's own. Data, sessions and passkeys stay; the
// commit it reports (/api/version) is checked before it says done.
//
//   bun run lab:push           hub (with the SPA) and node: the default
//   bun run lab:push hub       the hub (and the SPA) only
//   bun run lab:push node      the node only
//   bun run lab:push --off     back to the pinned release images
//
// It builds and writes to the lab: AGENTS.md says when that needs asking.
//
// Before a push whose migrations differ from what runs there, it stops the
// hub and copies its /data to <dir>/backups/<time> (mode 700: it holds the
// vault key), because a migration can't be undone by going back.
//
// Settings, from .env.local (Bun loads it) or the environment:
//   CHADASH_LAB_SSH   ssh host, default pvedocker
//   CHADASH_LAB_DIR   the hub's compose folder there, default /opt/chadash
//   CHADASH_LAB_URL, CHADASH_LAB_TOKEN   the hub and any API token, for /api/version
//   CHADASH_LAB_ARCH  GOARCH, default amd64

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const OVERRIDE = 'compose.dev.yaml';

/** compose.dev.yaml: the released images, running ./bin's binaries. Setting entrypoint clears CMD, so it's set again. */
export const OVERRIDE_YAML = `# Written by bun run lab:push: run ./bin's binaries in the released images.
# Off: bun run lab:push --off (drops this file from COMPOSE_FILE in .env).
services:
  chadash:
    entrypoint: ["/dev-bin/chadash"]
    command: ["serve"]
    healthcheck:
      test: ["CMD", "/dev-bin/chadash", "healthcheck"]
    volumes:
      - ./bin:/dev-bin:ro
  chadash-node:
    entrypoint: ["/dev-bin/chadash-node"]
    command: ["serve"]
    healthcheck:
      test: ["CMD", "/dev-bin/chadash-node", "healthcheck"]
    volumes:
      - ./bin:/dev-bin:ro
`;

/** .env with compose.dev.yaml added to (on) or dropped from (off) COMPOSE_FILE, last so it wins. */
export function withOverride(env: string, on: boolean): string {
  const lines = env.split('\n');
  const i = lines.findIndex((l) => l.startsWith('COMPOSE_FILE='));
  if (i < 0) throw new Error('.env has no COMPOSE_FILE line');
  const files = lines[i]!.slice('COMPOSE_FILE='.length).split(':').filter((f) => f && f !== OVERRIDE);
  if (on) files.push(OVERRIDE);
  lines[i] = `COMPOSE_FILE=${files.join(':')}`;
  return lines.join('\n');
}

/** "0.5.1-dev.4+1f09e61" from `git describe --tags --long --dirty` ("v0.5.1-4-g1f09e61[-dirty]"). */
export function devVersion(describe: string): string {
  const m = /^v?(.+)-(\d+)-g([0-9a-f]+)(-dirty)?$/.exec(describe.trim());
  if (!m) return `0.0.0-dev+${describe.trim()}`;
  return `${m[1]}-dev.${m[2]}+${m[3]}${m[4] ? '.dirty' : ''}`;
}

/**
 * What to build from the arguments: both by default, the hub (with the SPA
 * built into it) and the node. A side the lab has no binary for yet is
 * added by main(), since the override runs both from ./bin.
 */
export function targets(args: string[]): Set<'hub' | 'node'> {
  const what = args.find((a) => !a.startsWith('-')) ?? 'both';
  if (what === 'both') return new Set(['hub', 'node']);
  if (what === 'hub' || what === 'node') return new Set([what]);
  throw new Error(`hub, node or both, not ${what}`);
}

const sh = (cmd: string[], opts: { cwd?: string; env?: Record<string, string>; quiet?: boolean; stdin?: string } = {}): string => {
  const p = Bun.spawnSync(cmd, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin === undefined ? 'inherit' : Buffer.from(opts.stdin),
    stdout: 'pipe',
    stderr: opts.quiet ? 'pipe' : 'inherit',
  });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed (${p.exitCode})${opts.quiet ? `: ${p.stderr.toString().trim()}` : ''}`);
  return p.stdout.toString();
};

async function main(): Promise<void> {
  const ROOT = dirname(import.meta.dir);
  const args = process.argv.slice(2);
  const off = args.includes('--off');
  const builds: Set<string> = targets(args);
  const host = process.env['CHADASH_LAB_SSH'] || 'pvedocker';
  const dir = process.env['CHADASH_LAB_DIR'] || '/opt/chadash';
  const arch = process.env['CHADASH_LAB_ARCH'] || 'amd64';
  // The script goes to sh on stdin: the login shell there may not be sh (fish is), and nothing needs quoting twice.
  const ssh = (script: string, quiet = false) => sh(['ssh', '-o', 'BatchMode=yes', host, 'sh -eu'], { quiet, stdin: `cd '${dir}'\n${script}\n` });
  const remoteEnv = () => ssh('cat .env', true);
  const putEnv = (env: string) => ssh(`cat > .env.tmp <<'LAB_PUSH_EOF'\n${env.replace(/\n+$/, '')}\nLAB_PUSH_EOF\nmv -f .env.tmp .env`);

  if (off) {
    putEnv(withOverride(remoteEnv(), false));
    ssh('docker compose up -d && docker compose ps');
    console.log('Back on the pinned release images. ./bin stays; delete it when done.');
    return;
  }

  const head = sh(['git', 'rev-parse', 'HEAD'], { cwd: ROOT, quiet: true }).trim();
  const dirty = sh(['git', 'status', '--porcelain'], { cwd: ROOT, quiet: true }).trim() !== '';
  const commit = head + (dirty ? '-dirty' : '');
  const version = devVersion(sh(['git', 'describe', '--tags', '--long', '--dirty'], { cwd: ROOT, quiet: true }));

  // What runs there now: the binaries' stamp, and whether both exist (the override needs both).
  const have = ssh('ls bin 2>/dev/null; cat bin/.commit 2>/dev/null || true', true);
  if (!/^chadash$/m.test(have)) builds.add('hub');
  if (!/^chadash-node$/m.test(have)) builds.add('node');

  const out = join(ROOT, '.lab-push');
  mkdirSync(out, { recursive: true });
  const ldflags = `-s -w -X dash.cha.sh/internal/buildinfo.Version=${version} -X dash.cha.sh/internal/buildinfo.Commit=${commit}`;
  const goEnv = { CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch };
  if (builds.has('hub')) {
    console.log('Building the SPA…');
    sh(['bun', 'run', 'build'], { cwd: ROOT });
    console.log(`Building the hub ${version}…`);
    sh(['go', 'build', '-tags', 'webui', '-trimpath', '-ldflags', ldflags, '-o', join(out, 'chadash'), './cmd/chadash'], { cwd: ROOT, env: goEnv });
  }
  if (builds.has('node')) {
    console.log(`Building the node ${version}…`);
    sh(['go', 'build', '-trimpath', '-ldflags', ldflags, '-o', join(out, 'chadash-node'), './cmd/chadash-node'], { cwd: ROOT, env: goEnv });
  }

  // A migration only goes forward: copy the data first when they differ from what runs there.
  if (builds.has('hub')) {
    const before = /^([0-9a-f]{40})/m.exec(have)?.[1];
    const base = before ?? sh(['git', 'describe', '--tags', '--abbrev=0'], { cwd: ROOT, quiet: true }).trim();
    const changed = sh(['git', 'diff', '--name-only', base, '--', 'internal/store/migrations'], { cwd: ROOT, quiet: true }).trim();
    if (changed) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      console.log(`Migrations differ from ${base.slice(0, 12)}: stopping the hub and copying /data to ${dir}/backups/${stamp}…`);
      ssh(`install -d -m 700 backups && docker compose stop chadash && docker cp "$(docker compose ps -aq chadash)":/data backups/${stamp} && chmod -R go-rwx backups/${stamp}`);
    }
  }

  console.log(`Copying to ${host}:${dir}/bin…`);
  ssh('install -d -m 755 bin');
  const files = [...builds].map((b) => join(out, b === 'hub' ? 'chadash' : 'chadash-node'));
  sh(['rsync', '-z', '--chmod=F755', ...files, `${host}:${dir}/bin/`]);
  ssh(`printf '%s\\n' '${commit}' > bin/.commit\ncat > ${OVERRIDE} <<'LAB_PUSH_EOF'\n${OVERRIDE_YAML}LAB_PUSH_EOF`);
  putEnv(withOverride(remoteEnv(), true));

  const services = [...builds].map((b) => (b === 'hub' ? 'chadash' : 'chadash-node'));
  console.log(`Restarting ${services.join(' and ')}…`);
  ssh(`docker compose config -q && docker compose up -d --force-recreate --wait --wait-timeout 90 ${services.join(' ')}`);

  const url = process.env['CHADASH_LAB_URL'];
  const token = process.env['CHADASH_LAB_TOKEN'];
  if (builds.has('hub') && url && token) {
    // The proxy in front can answer with its own page for a few seconds while it finds the new container.
    let v: { version?: string; commit?: string } = {};
    for (let i = 0; i < 30 && v.commit !== commit; i++) {
      if (i) await Bun.sleep(1000);
      try {
        const res = await fetch(`${url}/api/version`, { headers: { Authorization: `Bearer ${token}` } });
        if (res.ok && res.headers.get('content-type')?.startsWith('application/json')) v = (await res.json()) as typeof v;
      } catch {
        /* not reachable yet */
      }
    }
    if (v.commit !== commit) throw new Error(`the hub says commit ${v.commit ?? '(none)'}, not ${commit}`);
    console.log(`Live: ${url} runs ${v.version} (${commit.slice(0, 12)}${dirty ? ', dirty' : ''}).`);
  } else if (builds.has('hub')) {
    console.log('Healthy. Set CHADASH_LAB_URL and CHADASH_LAB_TOKEN to check the version it reports.');
  }
  if (builds.has('node')) console.log(ssh('docker compose logs --no-log-prefix --since 2m chadash-node | tail -5', true).trim());
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
