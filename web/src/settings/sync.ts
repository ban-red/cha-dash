/**
 * Follow git and deploy webhooks (v0.3, ADR-0021): the hub's routes and the
 * words the Follow git form and the webhooks list use. The UI calls the
 * feature "Follow git" everywhere; "sync" is only the code's and the API's
 * name for one stack's follow.
 *
 *   GET    /api/stacks/syncs                        {syncs: (SyncView & {node_name})[]}: every stack's follow, by node name then stack
 *   GET    /api/stacks/{node}/{stack}/sync          {sync: SyncView | null}
 *   PUT    /api/stacks/{node}/{stack}/sync          follow, or change (step-up when mode becomes deploy, the URL changes, taking over,
 *                                                   or, while it deploys on push, a new branch, path, credential or allowed secret)
 *   DELETE /api/stacks/{node}/{stack}/sync          unfollow; files and history stay
 *   POST   /api/stacks/{node}/{stack}/sync/check    {url?, branch?, path?, auth?} → {sha, branch, host_key, path?}: the branch's tip, and,
 *                                                   given a path, that the file is there (404 no_branch or no_file when not)
 *   POST   /api/stacks/{node}/{stack}/sync/now      check now → 202
 *   POST   /api/stacks/{node}/{stack}/sync/resume   resume a held or paused sync
 *   GET    /api/stacks/hooks                        hooks, never their secret
 *   POST   /api/stacks/hooks                        {url, branch, sender, deploy_on_push?, only?} → {hook, secret, switched, not_switched}: the secret, once;
 *                                                   deploy on push switches only the caller's own syncs
 *   POST   /api/stacks/hooks/{id}/rotate            → {hook, secret}: the old secret stops working at once
 *   DELETE /api/stacks/hooks/{id}
 *
 * `listFollows` reads every follow in one request, to tell which stacks a
 * webhook would reach. `normalizeRemote` is the hub's normalizeURL in
 * TypeScript, since the form compares what is typed as it is typed; both
 * run the table in testdata/stacks/remote-urls.json, so they can't drift.
 *
 * Credentials are write-only: an omitted secret keeps the saved one. Only the
 * Stacks chunk imports this file.
 */
import { api } from '../lib/api';
import type { GlyphKind } from '../ui/marks/Glyph.vue';

export type AuthKind = 'none' | 'https' | 'ssh';
export type SyncMode = 'ask' | 'deploy';
export type SyncState = 'active' | 'held' | 'paused';
export type HookSender = 'github' | 'gitea' | 'forgejo' | 'gitlab' | 'chadash';

export interface SyncView {
  id: string;
  node: string;
  stack: string;
  url: string;
  branch: string;
  path: string;
  auth: { kind: AuthKind; username: string; secret_set: boolean };
  host_key: string | null;
  mode: SyncMode;
  poll_seconds: number;
  secrets_allow: string[];
  owner: { id: string; username: string } | null;
  state: SyncState;
  state_reason: string;
  last_seen_sha: string;
  last_deployed_sha: string;
  rejected_sha: string;
  rejected_shas?: string[];
  last_error: string;
  running: boolean;
  hook: { id: string; path: string; sender: HookSender; last_used_at: string | null } | null;
  created_at: string;
  updated_at: string;
}

export interface SyncRequest {
  url: string;
  branch: string;
  path?: string;
  auth: { kind: AuthKind; username?: string; secret?: string };
  host_key?: string;
  mode: SyncMode;
  poll_seconds?: number;
  secrets_allow?: string[];
}

export interface CheckRequest {
  url?: string;
  branch?: string;
  /** The compose file to look for at the tip. */
  path?: string;
  auth?: { kind: AuthKind; username?: string; secret?: string };
}

export interface CheckResult {
  /** The branch's tip; empty when the hub didn't name one. */
  sha: string;
  host_key: string | null;
  /** The branch the hub says it checked, when it says so. */
  branch: string | null;
  /** Whether the compose file is at that commit, when the hub looked (it answers 404 no_file when it isn't). */
  file: { path: string; found: boolean } | null;
}

export interface HookView {
  id: string;
  url: string;
  branch: string;
  sender: HookSender;
  path: string;
  created_at: string;
  created_by: string | null;
  last_used_at: string | null;
  failures: number;
  syncs: { node: string; node_name?: string; stack: string; mode: SyncMode; state: SyncState }[];
}

export interface HookCreated {
  hook: HookView;
  secret: string;
  switched?: number;
  /** Other admins' syncs on the remote, left as they were. */
  not_switched?: { node: string; stack: string; mode: SyncMode; state: SyncState }[];
}

// ── routes ──

const seg = (node: string, stack: string) => `/api/stacks/${encodeURIComponent(node)}/${encodeURIComponent(stack)}/sync`;

export async function getSync(node: string, stack: string): Promise<SyncView | null> {
  const res = await api<{ sync?: SyncView | null }>(seg(node, stack));
  return res?.sync ?? null;
}

export async function putSync(node: string, stack: string, req: SyncRequest): Promise<SyncView> {
  const res = await api<{ sync: SyncView }>(seg(node, stack), { method: 'PUT', body: req });
  return res.sync;
}

export const deleteSync = (node: string, stack: string) => api(seg(node, stack), { method: 'DELETE' });

/** What a check's answer may carry: older hubs send only sha and host_key; newer ones add branch, and path when the file is there. */
interface CheckAnswer {
  sha?: string;
  host_key?: string | null;
  branch?: string;
  path?: string;
  path_found?: boolean;
  file?: { path?: string; found?: boolean; exists?: boolean } | null;
}

export async function checkSync(node: string, stack: string, req: CheckRequest): Promise<CheckResult> {
  const res = await api<CheckAnswer>(`${seg(node, stack)}/check`, { method: 'POST', body: req });
  return checkResult(res);
}

/** A check's answer in one shape, whichever the hub sent. */
export function checkResult(res: CheckAnswer | null | undefined): CheckResult {
  const sha = typeof res?.sha === 'string' ? res.sha : '';
  const branch = typeof res?.branch === 'string' && res.branch ? res.branch : null;
  let file: CheckResult['file'] = null;
  if (res?.file && typeof res.file === 'object') {
    const found = res.file.found ?? res.file.exists;
    if (typeof found === 'boolean') file = { path: res.file.path ?? res.path ?? '', found };
  } else if (typeof res?.path_found === 'boolean') {
    file = { path: res.path ?? '', found: res.path_found };
  } else if (typeof res?.path === 'string' && res.path) {
    file = { path: res.path, found: true };
  }
  return { sha, host_key: res?.host_key || null, branch, file };
}

export const syncNow = (node: string, stack: string) => api(`${seg(node, stack)}/now`, { method: 'POST', body: {} });

export async function resumeSync(node: string, stack: string): Promise<SyncView> {
  const res = await api<{ sync: SyncView }>(`${seg(node, stack)}/resume`, { method: 'POST', body: {} });
  return res.sync;
}

export async function listHooks(): Promise<HookView[]> {
  const res = await api<{ hooks?: HookView[] }>('/api/stacks/hooks');
  return (res?.hooks ?? []).map((h) => ({ ...h, syncs: h.syncs ?? [] }));
}

export async function createHook(req: {
  url: string;
  branch: string;
  sender: HookSender;
  deploy_on_push?: boolean;
  /** With deploy_on_push: switch only these of your stacks (absent: all of them). */
  only?: { node: string; stack: string }[];
}): Promise<HookCreated> {
  return api<HookCreated>('/api/stacks/hooks', { method: 'POST', body: req });
}

export async function rotateHook(id: string): Promise<HookCreated> {
  return api<HookCreated>(`/api/stacks/hooks/${encodeURIComponent(id)}/rotate`, { method: 'POST', body: {} });
}

export const deleteHook = (id: string) => api(`/api/stacks/hooks/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ── names and words ──

export const DEFAULT_POLL_MINUTES = 5;

/** The full address a forge posts to. */
export const hookURL = (path: string) => (typeof location === 'undefined' ? path : `${location.origin}${path}`);

export const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '');

/** Where the read-only editor sends people. */
export const editWhere = (s: Pick<SyncView, 'path' | 'branch' | 'url'>) => `Edit ${s.path} on ${s.branch} in ${s.url}.`;

/** A draft's source, in words: "From git, commit abc1234", or "" for the editor's. */
export function sourceWords(source: string | undefined): string {
  if (!source?.startsWith('git:')) return '';
  return `From git, commit ${short(source.slice(4))}`;
}

export const STATE_WORDS: Record<SyncState, { label: string; glyph: GlyphKind }> = {
  active: { label: 'following', glyph: 'ok' },
  held: { label: 'held', glyph: 'maint' },
  paused: { label: 'paused', glyph: 'attn' },
};

export const MODE_WORDS: Record<SyncMode, string> = { ask: 'draft and ask', deploy: 'deploy on push' };

export const DEPLOY_ON_PUSH_WORDS = 'A push deploys without anyone approving it; a bad commit still rolls back.';

export const SENDERS: { id: HookSender; label: string; where: string }[] = [
  { id: 'github', label: 'GitHub', where: 'In the repository’s Settings → Webhooks, paste the URL, pick content type application/json, and paste the secret in Secret.' },
  { id: 'gitea', label: 'Gitea', where: 'In the repository’s Settings → Webhooks → Add webhook → Gitea, paste the URL and paste the secret in Secret.' },
  { id: 'forgejo', label: 'Forgejo', where: 'In the repository’s Settings → Webhooks → Add webhook → Forgejo, paste the URL and paste the secret in Secret.' },
  {
    id: 'gitlab',
    label: 'GitLab',
    where:
      'In the project’s Settings → Webhooks, paste the URL and paste the secret in Secret token. GitLab sends the token itself rather than a signature, so it proves less, and a reverse proxy that logs request headers would log it.',
  },
  {
    id: 'chadash',
    label: 'Cha Dash (CI)',
    where:
      'From CI, POST a JSON body with X-Chadash-Timestamp (Unix seconds) and X-Chadash-Signature: sha256=<hex>, the HMAC-SHA256 of timestamp + "." + body with this secret.',
  },
];

export const senderLabel = (id: HookSender) => SENDERS.find((s) => s.id === id)?.label ?? id;

// ── which stacks follow a remote and branch ──

const DEFAULT_PORTS: Record<string, string> = { http: '80', https: '443', ssh: '22' };

/** A % that doesn't start an escape, which Go's url.Parse refuses. */
const BAD_ESCAPE = /%(?![0-9a-f]{2})/i;

/** A path with its %XX escapes decoded as UTF-8, as url.URL.Path holds it. */
function unescapePath(p: string): string {
  if (!p.includes('%')) return p;
  const enc = new TextEncoder();
  const bytes: number[] = [];
  for (let i = 0; i < p.length; ) {
    if (p[i] === '%') {
      bytes.push(parseInt(p.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      const ch = String.fromCodePoint(p.codePointAt(i)!);
      bytes.push(...enc.encode(ch));
      i += ch.length;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * A remote as the hub compares it (remoteurl.go normalizeURL): the scheme
 * and host in lower case, no default port, no user, query or fragment, the
 * path unescaped, no trailing / or .git. What Go's url.Parse would refuse
 * comes back trimmed and in lower case, as the hub's does.
 * testdata/stacks/remote-urls.json is the table both must pass.
 */
export function normalizeRemote(raw: string): string {
  const t = raw.trim();
  const lower = t.toLowerCase();
  const m = /^(?:([a-z][a-z0-9+.-]*):)?\/\/([^/?#]*)([^?#]*)(?:\?[^#]*)?(?:#([\s\S]*))?$/i.exec(t);
  if (!m) return lower;
  const [, scheme = '', authority = '', rawPath = '', fragment = ''] = m;
  if (BAD_ESCAPE.test(rawPath) || BAD_ESCAPE.test(fragment)) return lower;
  let hostport = authority.replace(/^.*@/, '');
  let port = '';
  let host: string;
  const v6 = /^\[([^\]]*)\](?::(.*))?$/.exec(hostport);
  if (v6) {
    host = `[${v6[1]!.toLowerCase()}]`;
    port = v6[2] ?? '';
  } else {
    const i = hostport.lastIndexOf(':');
    if (i >= 0) {
      port = hostport.slice(i + 1);
      hostport = hostport.slice(0, i);
    }
    host = hostport.toLowerCase();
  }
  if (!/^\d*$/.test(port)) return lower;
  if (!host) return lower;
  const s = scheme.toLowerCase();
  if (port && port !== DEFAULT_PORTS[s]) host = `${host}:${port}`;
  let p = unescapePath(rawPath);
  for (;;) {
    const q = p.replace(/\/$/, '').replace(/\.git$/, '');
    if (q === p) break;
    p = q;
  }
  return `${s}://${host}${p}`;
}

/** One stack's follow, with its node's name. */
export type Follow = SyncView & { node_name: string };

/**
 * Every stack's follow, in one request, by node name then stack. The hub
 * keeps the follows, so an offline node's are there too.
 */
export async function listFollows(): Promise<Follow[]> {
  const res = await api<{ syncs?: Follow[] }>('/api/stacks/syncs');
  return (res?.syncs ?? []).map((y) => ({ ...y, node_name: y.node_name || y.node }));
}

/** The follows on this remote and branch, as a webhook for them would reach. */
export function followsOf(follows: Follow[], url: string, branch: string): Follow[] {
  const u = normalizeRemote(url);
  const b = branch.trim();
  return follows.filter((y) => y.branch === b && normalizeRemote(y.url) === u);
}

/** "a", "a and b", "a, b and c". */
export function andList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** "media on jupiter". */
export const stackOn = (s: { stack: string; node: string; node_name?: string | undefined }) => `${s.stack} on ${s.node_name || s.node}`;
