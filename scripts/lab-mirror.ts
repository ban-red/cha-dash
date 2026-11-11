// bun run lab:mirror [pull|node] [--yes] [--writable] [--name <node>]: the lab
// hub's configuration and Docker in your bun run dev:real.
//
//   bun run lab:mirror         pull, then node: the default
//   bun run lab:mirror pull    the lab's Home file (boards, instances and their
//                              secrets, settings) imported into the local hub
//   bun run lab:mirror node    a local chadash-node reading the lab's Docker
//                              through an SSH tunnel, until Ctrl-C
//
// Start bun run dev:real first: this script never starts the hub. It signs in
// to it with Login as Local Dev, so the hub must be the devlogin build that
// bun run dev makes, and it refuses a hub running the Demo Home.
//
// pull runs `chadash export --with-secrets` inside the lab's hub container
// over ssh, with a passphrase made for this run and never written down, shows
// the import's dry run and applies it after you say yes (--yes skips the
// question). Nothing is deleted locally, and users, history, notification
// channels and nodes don't come across. It only reads the lab.
//
// node builds chadash-node for this machine, forwards the lab's Docker socket
// to 127.0.0.1, and runs the node there with its identity in
// <data>/lab-node. It pairs through the hub's local pairing file, which
// bun run dev:real turns on, and takes the node name the imported Docker
// instances use (node://local, as the lab's compose file names it), so they
// read the lab's engine unchanged. Its policy only reads: docker.read and
// docker.logs, stacks.read. --writable adds docker.lifecycle and
// docker.update, which restart and update the lab's real containers; stacks
// never deploy from here.
//
// Settings, from .env.local (Bun loads it) or the environment:
//   CHADASH_LAB_SSH          ssh host, default pvedocker
//   CHADASH_LAB_DIR          the hub's compose folder there, default /opt/chadash
//   CHADASH_LAB_DOCKER_SOCK  the Docker socket there, default /var/run/docker.sock
//   CHADASH_MIRROR_PORT      the tunnel's local port, default 23750
//   CHADASH_LISTEN, CHADASH_DATA_DIR, CHADASH_NODE_PAIRING_FILE  as bun run dev:real uses them

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

export type Mode = 'both' | 'pull' | 'node';

export interface Options {
  mode: Mode;
  yes: boolean;
  writable: boolean;
  name?: string;
}

/** The command line: a mode (both by default) and the flags. */
export function parseArgs(args: string[]): Options {
  const o: Options = { mode: 'both', yes: false, writable: false };
  let mode: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--writable') o.writable = true;
    else if (a === '--name') {
      const v = args[++i];
      if (!v || v.startsWith('-')) throw new Error('--name needs a node name');
      o.name = v;
    } else if (a.startsWith('--name=')) o.name = a.slice('--name='.length);
    else if (a.startsWith('-')) throw new Error(`unknown flag ${a}`);
    else if (mode) throw new Error(`one mode only, not ${mode} and ${a}`);
    else mode = a;
  }
  if (mode !== undefined) {
    if (mode !== 'both' && mode !== 'pull' && mode !== 'node') throw new Error(`pull, node or both, not ${mode}`);
    o.mode = mode;
  }
  if (o.name !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(o.name)) throw new Error(`--name ${o.name}: 1–63 letters, digits, dots, dashes or underscores`);
  return o;
}

/** A passphrase for one export: 32 random bytes, base64url, so it needs no quoting in sh. */
export function newPassphrase(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The sh script, sent on ssh's stdin so the passphrase is in no command line,
 * that prints the lab hub's Home file with its secrets bundle. It runs the
 * binary the container runs: lab:push's /dev-bin/chadash while its override
 * is on, else the image's /chadash, so the export reads the database with the
 * migrations it has.
 */
export function exportScript(dir: string, passphrase: string): string {
  if (!/^[A-Za-z0-9_-]{16,}$/.test(passphrase)) throw new Error('the passphrase must be base64url');
  if (dir.includes("'")) throw new Error('CHADASH_LAB_DIR must not contain a quote');
  return [
    `cd '${dir}'`,
    `c=$(docker compose ps -q chadash)`,
    `[ -n "$c" ] || { echo "the chadash service isn't running in ${dir}" >&2; exit 1; }`,
    `b=/chadash`,
    `if grep -q '^COMPOSE_FILE=.*compose\\.dev\\.yaml' .env 2>/dev/null; then b=/dev-bin/chadash; fi`,
    `CHADASH_EXPORT_PASSPHRASE='${passphrase}'`,
    `export CHADASH_EXPORT_PASSPHRASE`,
    `exec docker exec -e CHADASH_EXPORT_PASSPHRASE "$c" "$b" export --with-secrets`,
    '',
  ].join('\n');
}

/** The node names Docker instances read through (node://<name>), sorted, once each. */
export function nodeNames(instances: { integration: string; config?: Record<string, unknown> }[]): string[] {
  const names = new Set<string>();
  for (const i of instances) {
    if (i.integration !== 'docker') continue;
    const m = /^node:\/\/([a-zA-Z0-9][a-zA-Z0-9._-]*)$/.exec(String(i.config?.['endpoint'] ?? ''));
    if (m) names.add(m[1]!);
  }
  return [...names].sort();
}

/** The name the mirror node takes: --name, else the one the instances use, else local. */
export function pickName(flag: string | undefined, names: string[]): string {
  if (flag) return flag;
  if (names.length > 1) throw new Error(`the Docker instances read through ${names.map((n) => `node://${n}`).join(', ')}: pick one with --name`);
  return names[0] ?? 'local';
}

/** The mirror node's policy: reads only, unless writable, and never a stack deploy. */
export function policyYaml(stacksRoot: string, writable: boolean): string {
  const docker = writable ? 'read, logs, lifecycle, update' : 'read, logs';
  return [
    '# Written by bun run lab:mirror. This node reads the lab\'s Docker through',
    '# an SSH tunnel; it is rewritten on every run.',
    writable ? '# --writable: lifecycle and update change the lab\'s real containers.' : '# It changes nothing there: no lifecycle, update, exec or deploy.',
    'docker:',
    `  allow: [${docker}]`,
    'stacks:',
    `  root: ${JSON.stringify(stacksRoot)}`,
    '  allow: [read]',
    'images:',
    '  allow: []',
    '',
  ].join('\n');
}

interface Plan {
  changes?: { kind?: string; action?: string; name?: string; id?: string; skipped?: string }[];
  summary?: { create: number; update: number; unchanged: number; stale: number; secrets_restored: number; secrets_needed: number };
  warnings?: { message: string }[];
  bundle?: { present: boolean; unlocked: boolean; secrets: number };
}

/** The dry run in a few lines: the counts, then each change that isn't unchanged. */
export function describePlan(plan: Plan): string[] {
  const s = plan.summary;
  const out: string[] = [];
  if (s) {
    out.push(`${s.create} to create, ${s.update} to update, ${s.unchanged} unchanged, ${s.stale} stale; ${s.secrets_restored} secrets restored, ${s.secrets_needed} still needed`);
  }
  for (const c of plan.changes ?? []) {
    if (c.action === 'unchanged' && !c.skipped) continue;
    const what = [c.action ?? '?', c.kind ?? '?', c.name ?? c.id].filter(Boolean).join(' ');
    out.push(`  ${what}${c.skipped ? ` (skipped: ${c.skipped})` : ''}`);
  }
  for (const w of plan.warnings ?? []) out.push(`  warning: ${w.message}`);
  return out;
}

/** "a=1; b=2" from Set-Cookie headers. */
export function cookieHeader(setCookies: string[]): string {
  return setCookies.map((c) => c.split(';', 1)[0]!.trim()).filter(Boolean).join('; ');
}

// ── Running it ──────────────────────────────────────────────────────────────

const ROOT = dirname(import.meta.dir);
const LISTEN = process.env['CHADASH_LISTEN'] ?? '127.0.0.1:3696';
const HUB = `http://${LISTEN.startsWith(':') ? '127.0.0.1' + LISTEN : LISTEN}`;
const DATA = process.env['CHADASH_DATA_DIR'] ?? join(ROOT, 'data-real');

class Hub {
  private cookie = '';

  async signIn(): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${HUB}/api/auth/dev-login`, { method: 'POST' });
    } catch {
      throw new Error(`no hub answers at ${HUB}: start bun run dev:real first`);
    }
    if (res.status === 404) throw new Error(`the hub at ${HUB} has no Login as Local Dev: start it with bun run dev:real`);
    if (!res.ok) throw new Error(`dev login at ${HUB}: ${res.status} ${await res.text()}`);
    this.cookie = cookieHeader(res.headers.getSetCookie());
    const history = await this.json<{ demo?: boolean }>('GET', '/api/settings/history');
    if (history.demo) throw new Error(`the hub at ${HUB} runs the Demo Home: stop it and start bun run dev:real`);
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${HUB}${path}`, {
      method,
      headers: { Cookie: this.cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        const e = JSON.parse(text) as { message?: string; error?: string };
        message = e.message ?? e.error ?? text;
      } catch {
        /* not JSON */
      }
      throw new Error(`${method} ${path}: ${res.status} ${message}`);
    }
    return JSON.parse(text) as T;
  }
}

const lab = {
  host: process.env['CHADASH_LAB_SSH'] || 'pvedocker',
  dir: process.env['CHADASH_LAB_DIR'] || '/opt/chadash',
  sock: process.env['CHADASH_LAB_DOCKER_SOCK'] || '/var/run/docker.sock',
};

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

async function pull(hub: Hub, o: Options): Promise<void> {
  const passphrase = newPassphrase();
  console.log(`Exporting the lab hub (${lab.host}:${lab.dir}) with its secrets…`);
  const p = Bun.spawnSync(['ssh', '-o', 'BatchMode=yes', lab.host, 'sh -eu'], {
    stdin: Buffer.from(exportScript(lab.dir, passphrase)),
    stdout: 'pipe',
    stderr: 'inherit',
  });
  if (p.exitCode !== 0) throw new Error(`the export on ${lab.host} failed (${p.exitCode})`);
  const yaml = p.stdout.toString();
  if (!/^kind: Home$/m.test(yaml)) throw new Error(`${lab.host} sent something that isn't a Home file`);

  const dry = await hub.json<{ plan: Plan }>('POST', '/api/import/chadash?dry_run=1', { yaml, passphrase });
  console.log('The import would make:');
  for (const line of describePlan(dry.plan)) console.log(line);
  if (dry.plan.bundle && !dry.plan.bundle.unlocked) throw new Error('the secrets bundle did not unlock');
  const s = dry.plan.summary;
  if (s && s.create + s.update === 0) {
    console.log('Nothing to change: the local hub already has the lab\'s configuration.');
    return;
  }
  if (!o.yes && !(await confirm(`Apply it to the hub at ${HUB}?`))) {
    console.log('Not applied. Run it again with --yes to apply without asking.');
    return;
  }
  const done = await hub.json<{ plan: Plan; changed: number }>('POST', '/api/import/chadash', { yaml, passphrase });
  console.log(`Applied: ${done.changed} changed.`);
}

async function ping(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/_ping`, { signal: AbortSignal.timeout(1000) });
    return r.ok;
  } catch {
    return false;
  }
}

async function runNode(hub: Hub, o: Options): Promise<void> {
  const nodes = await hub.json<{ nodes: { name: string; state: string; connected: boolean }[]; pairing: boolean }>('GET', '/api/nodes');
  if (!nodes.pairing) throw new Error('the local hub has local pairing off: restart bun run dev:real, which turns it on');
  const instances = await hub.json<{ integration: string; name: string; config?: Record<string, unknown> }[]>('GET', '/api/integrations/instances');
  const names = nodeNames(instances);
  const name = pickName(o.name, names);
  if (!names.includes(name)) console.log(`No Docker instance reads node://${name} yet: add one with that endpoint to see the lab's containers.`);
  const taken = nodes.nodes.find((n) => n.name === name && n.connected);
  if (taken) throw new Error(`a node named ${name} is already connected to the local hub: stop it, or pick another with --name`);

  const pairingFile = process.env['CHADASH_NODE_PAIRING_FILE'] ?? join(DATA, 'pairing', 'token');
  if (!existsSync(pairingFile)) throw new Error(`no pairing file at ${pairingFile}: is bun run dev:real using ${DATA}?`);

  const nodeDir = join(DATA, 'lab-node');
  mkdirSync(join(nodeDir, 'stacks'), { recursive: true, mode: 0o700 });
  const policy = join(nodeDir, 'policy.yaml');
  writeFileSync(policy, policyYaml(join(nodeDir, 'stacks'), o.writable), { mode: 0o600 });

  const bin = join(ROOT, 'bin', 'chadash-node-dev');
  console.log('Building chadash-node for this machine…');
  const build = Bun.spawnSync(['go', 'build', '-o', bin, './cmd/chadash-node'], { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' });
  if (build.exitCode !== 0) throw new Error('go build failed');

  const port = Number(process.env['CHADASH_MIRROR_PORT'] ?? 23750);
  if (await ping(port)) throw new Error(`something already answers as Docker on 127.0.0.1:${port}: stop it, or set CHADASH_MIRROR_PORT`);

  const children: Bun.Subprocess[] = [];
  let stopping = false;
  const stop = (code: number) => {
    if (stopping) return;
    stopping = true;
    for (const c of children) if (c.exitCode === null) c.kill('SIGINT');
    Promise.all(children.map((c) => c.exited)).then(() => process.exit(code));
    setTimeout(() => process.exit(code), 4000).unref();
  };
  process.on('SIGINT', () => stop(0));
  process.on('SIGTERM', () => stop(0));

  console.log(`Forwarding ${lab.host}:${lab.sock} to 127.0.0.1:${port}…`);
  const tunnel = Bun.spawn(['ssh', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-NL', `127.0.0.1:${port}:${lab.sock}`, lab.host], { stdout: 'inherit', stderr: 'inherit' });
  children.push(tunnel);
  tunnel.exited.then((code) => {
    if (!stopping) {
      console.error(`The SSH tunnel closed (code ${code}).`);
      stop(code || 1);
    }
  });
  for (let i = 0; !(await ping(port)); i++) {
    if (tunnel.exitCode !== null || i > 60) {
      stop(1);
      throw new Error(`the lab's Docker didn't answer through the tunnel on 127.0.0.1:${port}`);
    }
    await Bun.sleep(250);
  }

  console.log(`Starting chadash-node as ${name} (${o.writable ? 'writable: it can restart and update the lab\'s containers' : 'read-only'})…`);
  const node = Bun.spawn([bin, 'serve'], {
    cwd: ROOT,
    env: {
      ...(process.env as Record<string, string>),
      CHADASH_NODE_HUB: `${HUB.replace(/^http/, 'ws')}/node`,
      CHADASH_NODE_NAME: name,
      CHADASH_NODE_DIR: nodeDir,
      CHADASH_NODE_POLICY: policy,
      CHADASH_NODE_PAIRING_FILE: pairingFile,
      CHADASH_NODE_DOCKER_HOST: `tcp://127.0.0.1:${port}`,
      CHADASH_NODE_HEALTH_FILE: join(nodeDir, 'health'),
      CHADASH_NODE_SELFUPDATE: 'false',
    },
    stdout: 'inherit',
    stderr: 'inherit',
  });
  children.push(node);
  node.exited.then((code) => {
    if (!stopping) {
      console.error(`chadash-node exited (code ${code}).`);
      stop(code || 1);
    }
  });

  for (let i = 0; i < 60 && !stopping; i++) {
    await Bun.sleep(500);
    const now = await hub.json<{ nodes: { name: string; connected: boolean }[] }>('GET', '/api/nodes').catch(() => undefined);
    if (now?.nodes.some((n) => n.name === name && n.connected)) {
      console.log(`Connected: the local hub reads the lab's Docker as node://${name}. Ctrl-C stops the node and the tunnel.`);
      return;
    }
  }
  if (!stopping) console.log(`The node hasn't connected after 30 s; see its log above. Ctrl-C stops it.`);
}

async function main(): Promise<void> {
  const o = parseArgs(process.argv.slice(2));
  const hub = new Hub();
  await hub.signIn();
  if (o.mode !== 'node') await pull(hub, o);
  if (o.mode !== 'pull') await runNode(hub, o);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
