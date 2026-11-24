/**
 * Owned stacks (wave 9): the hub's routes and the words the Stacks pane uses.
 *
 *   GET    /api/stacks                         nodes, their stacks and detected projects (viewer+)
 *   GET    /api/stacks/{node}/{stack}          one stack: file, draft, services, history, secrets (admin+)
 *   POST   /api/stacks/{node}/{stack}/validate {content} → messages, secrets, plan, diff (saves nothing)
 *   PUT    /api/stacks/{node}/{stack}          {content, revision} → {draft}; 409 conflict / protected
 *   DELETE /api/stacks/{node}/{stack}/draft    discard the draft
 *   GET    /api/stacks/secrets                 names and whether each is set; values never leave the hub
 *   PUT    /api/stacks/secrets                 {secrets: {name: value}}: many at once, all or nothing
 *   PUT    /api/stacks/secrets/{name}          {value}
 *   DELETE /api/stacks/secrets/{name}
 *
 * Deploy, roll back and adopt are actions on the engine (`stack.deploy`,
 * `stack.rollback` {commit}, `stack.adopt`), planned and confirmed through the
 * safety ladder like any other. Only the Stacks chunk imports this file.
 */
import { ApiError, api } from '../lib/api';
import type { Tier } from '../model/types';
import type { GlyphKind } from '../ui/marks/Glyph.vue';
import type { SyncView } from './sync';

export type StackStatus = 'running' | 'partial' | 'stopped' | 'down' | 'unknown';

export interface Commit {
  commit: string;
  short: string;
  subject: string;
  at: string;
}

export interface StackSummary {
  name: string;
  status: StackStatus;
  services: number;
  running: number;
  location: 'root' | 'external';
  path: string;
  protected: boolean;
  drift: boolean;
  draft: boolean;
  head: Commit | null;
  /** Other managers listing a stack of this name: deploy from one only. */
  also_managed_by?: OtherManager[];
}

/**
 * Another manager of the stack: one whose spec lists a stack of the same
 * name (Dockhand, Komodo, Arcane: resource), or the tool that last brought
 * its containers up from another file on its host (Dockge, or "Another
 * tool": file).
 */
export interface OtherManager {
  manager: string;
  resource?: string;
  file?: string;
}

/** "Dockhand also manages media" or "Dockhand and Komodo also manage media", and the file another tool used. */
export function twoWriters(name: string, others: OtherManager[] | undefined): string {
  const names = [...new Set((others ?? []).map((o) => o.manager))];
  if (!names.length) return '';
  const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const file = others?.find((o) => o.file)?.file;
  const from = file ? ` Its containers were last brought up from ${file}.` : '';
  return `${who} also manage${names.length === 1 ? 's' : ''} a stack named ${name}: deploy it from one of them only.${from}`;
}

export interface Detected {
  name: string;
  status: StackStatus;
  services: number;
  running: number;
  path: string;
  config_files?: string[];
  adoptable: boolean;
  /** Cha Dash's own project: listed, never adopted or drafted. */
  protected?: boolean;
  reason: string | null;
  /** stack.move can bring it into the root (fleet.ts); move_refusal says why not. */
  moveable?: boolean;
  move_refusal?: string | null;
}

export interface StackNode {
  node: string;
  name: string;
  online: boolean;
  error: { code: string; message: string } | null;
  root: string;
  stacks: StackSummary[];
  detected: Detected[];
}

export type Health = 'healthy' | 'unhealthy' | 'starting' | 'none';
export type HistoryKind = 'deploy' | 'rollback' | 'adopt' | 'unadopt' | 'accept' | 'self-update' | 'other';

export interface StackService {
  name: string;
  image: string;
  state: string;
  health: Health;
  restarts: number;
}

export interface HistoryEntry extends Commit {
  author: string;
  kind: HistoryKind;
}

export interface Draft {
  content: string;
  revision: number;
  updated_at: string;
  updated_by: string;
  /** web, or git:<sha> from a sync (sync.ts). */
  source?: string;
}

export interface SecretRef {
  name: string;
  set: boolean;
  /** An earlier commit names a secret no deploy sent this stack: its value isn't sent, and a rollback refuses it. */
  not_granted?: boolean;
}

export interface StackDetail {
  node: string;
  name: string;
  path: string;
  file: string;
  location: 'root' | 'external';
  managed: boolean;
  protected: boolean;
  protected_reason: string | null;
  drift: boolean;
  status: StackStatus;
  content: string;
  env: { present: boolean; keys: string[] };
  meta: Record<string, unknown>;
  services: StackService[];
  history: HistoryEntry[];
  draft: Draft | null;
  secrets: SecretRef[];
  /** Set while the stack follows git: the editor is read-only (sync.ts). */
  sync?: SyncView | null;
  /** Where stack.move copied the file from, while that copy is still there. */
  moved_from?: string | null;
  /** Other managers listing a stack of this name: deploy from one only. */
  also_managed_by?: OtherManager[];
  /** The project's named volumes now: what down keeps and remove may delete. */
  volumes?: string[];
  /** Actions this node's policy refuses (`stack.remove`, …) → its reason in a sentence. Absent when the hub can't know. */
  refuses?: Record<string, string>;
  /** What in a root stack's folder git doesn't hold, .env files aside (`data/`): Remove deletes it for good. */
  untracked?: string[];
}

export type Severity = 'error' | 'warning' | 'info';
export type PlanAction = 'create' | 'recreate' | 'remove' | 'unchanged';

export interface Validation {
  ok: boolean;
  messages: { severity: Severity; message: string; line?: number; service?: string }[];
  secrets: SecretRef[];
  plan: { services: { name: string; action: PlanAction; image?: string; reason?: string; pull?: boolean }[]; downtime_s: number } | null;
  diff: { op: ' ' | '-' | '+' | '…'; text: string }[];
}

/** A stack whose committed file or draft references a secret. */
export interface SecretUse {
  node: string;
  node_name?: string;
  stack: string;
}

/**
 * One row of the secrets list: every stored secret, plus every secret a
 * managed stack references that isn't stored (`set: false`). `used_by` is
 * best effort: for a node that's offline or can't be read, what the hub's
 * deploys sent its stacks stands in.
 */
export interface StackSecret {
  name: string;
  set: boolean;
  updated_at?: string;
  used_by: SecretUse[];
}

// ── routes ──

const seg = (node: string, name: string) => `/api/stacks/${encodeURIComponent(node)}/${encodeURIComponent(name)}`;

export async function listStacks(): Promise<StackNode[]> {
  const res = await api<{ nodes?: StackNode[] }>('/api/stacks');
  return (res?.nodes ?? []).map((n) => ({ ...n, stacks: n.stacks ?? [], detected: n.detected ?? [] }));
}

export async function getStack(node: string, name: string): Promise<StackDetail> {
  const d = await api<StackDetail>(seg(node, name));
  return { ...d, services: d.services ?? [], history: d.history ?? [], secrets: d.secrets ?? [], env: d.env ?? { present: false, keys: [] } };
}

export async function validateStack(node: string, name: string, content: string, signal?: AbortSignal): Promise<Validation> {
  const v = await api<Validation>(`${seg(node, name)}/validate`, { method: 'POST', body: { content }, ...(signal ? { signal } : {}) });
  return { ok: !!v?.ok, messages: v?.messages ?? [], secrets: v?.secrets ?? [], plan: v?.plan ?? null, diff: v?.diff ?? [] };
}

/** An earlier commit's file checked the same way: its diff and plan are what rolling back to it changes. */
export async function validateStackAt(node: string, name: string, commit: string, signal?: AbortSignal): Promise<Validation> {
  const v = await api<Validation>(`${seg(node, name)}/validate`, { method: 'POST', body: { at: commit }, ...(signal ? { signal } : {}) });
  return { ok: !!v?.ok, messages: v?.messages ?? [], secrets: v?.secrets ?? [], plan: v?.plan ?? null, diff: v?.diff ?? [] };
}

export async function saveDraft(node: string, name: string, content: string, revision: number): Promise<Draft> {
  const res = await api<{ draft: Draft }>(seg(node, name), { method: 'PUT', body: { content, revision } });
  return res.draft;
}

export const discardDraft = (node: string, name: string) => api(`${seg(node, name)}/draft`, { method: 'DELETE' });

export async function listSecrets(): Promise<StackSecret[]> {
  const res = await api<{ secrets?: (Omit<StackSecret, 'used_by'> & { used_by?: SecretUse[] | null })[] }>('/api/stacks/secrets');
  return (res?.secrets ?? []).map((s) => ({ ...s, used_by: s.used_by ?? [] }));
}

export const putSecret = (name: string, value: string) => api(`/api/stacks/secrets/${encodeURIComponent(name)}`, { method: 'PUT', body: { value } });
export const putSecrets = (secrets: Record<string, string>) => api('/api/stacks/secrets', { method: 'PUT', body: { secrets } });
/** Deleting a secret a stack uses answers `409 secret_in_use` (secretInUse) unless `force` is set. */
export const deleteSecret = (name: string, opts: { force?: boolean } = {}) =>
  api(`/api/stacks/secrets/${encodeURIComponent(name)}${opts.force ? '?force=1' : ''}`, { method: 'DELETE' });

/** The hub's `409 secret_in_use` refusal: its sentence and the stacks that use the secret. */
export function secretInUse(err: unknown): { message: string; stacks: { node: string; stack: string }[] } | undefined {
  if (!(err instanceof ApiError) || err.code !== 'secret_in_use') return undefined;
  const b = err.body as { stacks?: unknown; error?: { message?: unknown } } | undefined;
  const stacks = Array.isArray(b?.stacks)
    ? b.stacks.filter((s): s is { node: string; stack: string } => typeof s?.node === 'string' && typeof s?.stack === 'string').map((s) => ({ node: s.node, stack: s.stack }))
    : [];
  const said = b?.error?.message;
  return { message: typeof said === 'string' && said.trim() ? said.trim() : err.message, stacks };
}

/** "media on Local, dns on edge": the stacks a secret is used by, for a sentence. */
export const secretUseWords = (uses: SecretUse[]) => uses.map((u) => `${u.stack} on ${u.node_name || u.node}`);

/** "a", "a and b", "a, b and c". */
export function andList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * What a typed name is, for the hint under the Add a secret form's Name:
 * empty, against the name rule, already stored, referenced but unset, a
 * case-only twin of a known name, or new. Names are case-sensitive.
 */
export type SecretNameKind =
  | { kind: 'empty' }
  | { kind: 'invalid'; message: string }
  | { kind: 'stored'; secret: StackSecret }
  | { kind: 'wanted'; secret: StackSecret }
  | { kind: 'twin'; secret: StackSecret }
  | { kind: 'new' };

/** The name rule in plain words, as one sentence. */
export const SECRET_NAME_RULE = 'Use letters, digits, dots, dashes and underscores, starting with a letter or digit, up to 64 characters.';

/** Why a name breaks the rule, or '' when it doesn't. */
export function secretNameProblem(name: string): string {
  if (SECRET_NAME_RE.test(name)) return '';
  if (!name) return 'Type a name.';
  if (name.length > 64) return `That’s ${name.length} characters. Names are up to 64.`;
  if (!/^[A-Za-z0-9]/.test(name)) return `Start with a letter or digit, not “${name[0]}”.`;
  const bad = [...new Set([...name].filter((c) => !/[A-Za-z0-9._-]/.test(c)))];
  const shown = bad.map((c) => (c === ' ' ? 'spaces' : `“${c}”`));
  return `${andList(shown)} can’t be in a name. ${SECRET_NAME_RULE}`;
}

export function secretNameKind(name: string, known: StackSecret[]): SecretNameKind {
  if (!name) return { kind: 'empty' };
  const problem = secretNameProblem(name);
  if (problem) return { kind: 'invalid', message: problem };
  const exact = known.find((s) => s.name === name);
  if (exact) return exact.set ? { kind: 'stored', secret: exact } : { kind: 'wanted', secret: exact };
  const twin = known.find((s) => s.name.toLowerCase() === name.toLowerCase());
  return twin ? { kind: 'twin', secret: twin } : { kind: 'new' };
}

/** The current revision a `409 conflict` carries, at the top level or in `error`. */
export function conflictRevision(err: unknown): number | undefined {
  if (!(err instanceof ApiError) || err.code !== 'conflict') return undefined;
  const b = err.body as { revision?: unknown; error?: { revision?: unknown } } | undefined;
  const r = b?.revision ?? b?.error?.revision;
  return typeof r === 'number' ? r : undefined;
}

// ── names and words ──

export const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const SECRET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const targetOf = (node: string, name: string) => `stack:${node}/${name}`;

/** A whole-stack lifecycle action the stack's page offers (plan 16, wave 32a). */
export interface LifecycleOffer {
  action: 'stack.update' | 'stack.stop' | 'stack.start' | 'stack.restart' | 'stack.redeploy' | 'stack.down' | 'stack.remove';
  /** The button's words. */
  text: string;
  tier: Tier;
  /** The plan's label, and the control's accessible name. It starts with `text` (WCAG 2.5.3, label in name). */
  label: string;
  /** One line on what it does, and what it deploys: shown beside it. */
  about: string;
  /** Why it can't run here (the node's policy, or drift): shown, and the control is aria-disabled. */
  blocked?: string;
}

/** Why a drifted stack's Update, Force re-deploy, Remove (and Start when down) wait: the hub refuses them. */
export const DRIFT_BLOCKS = 'Accept the edits made outside Cha Dash first.';

/** What lifecycleOffers reads: a stack's detail, or its list row (whose `draft` is a flag). */
export type OfferInput = Pick<StackDetail, 'name' | 'managed' | 'protected' | 'status'> &
  Partial<Pick<StackDetail, 'drift' | 'refuses' | 'path' | 'location'>> & { draft?: { revision: number } | boolean | null };

/** What Force re-deploy ships: the saved draft, else the committed file. */
export function redeploySource(d: { draft?: { revision: number } | boolean | null }): string {
  if (d.draft && typeof d.draft === 'object') return `the saved draft (revision ${d.draft.revision})`;
  return d.draft ? 'the saved draft' : 'the committed file';
}

/**
 * The lifecycle actions for a stack's state: Update images (pull newer tags
 * for the committed file and recreate what moved; never the draft) while it
 * has containers, Stop while anything runs, Start when it's stopped or down
 * (down deploys its last commit), Restart while it has containers, Force
 * re-deploy while it has any (`stack.redeploy`: the draft, else the committed
 * file, every image pulled again and every container recreated, through the
 * gate), Take down while it has any, and Remove always.
 *
 * Each says what it does (`about`); with `unsaved`, the ones that deploy say
 * the edits on screen aren't included. An action the node's policy refuses
 * (`refuses`, from the hub) or the hub refuses on drift is `blocked`, with
 * the reason, so the page shows it disabled instead of offering it to fail.
 * None for a stack Cha Dash doesn't manage, or its own.
 */
export function lifecycleOffers(d: OfferInput, opts: { unsaved?: boolean } = {}): LifecycleOffer[] {
  if (!d.managed || d.protected) return [];
  const n = d.name;
  const has = d.status !== 'down';
  const unsaved = opts.unsaved ? ' The edits on screen aren’t saved, so they aren’t part of it.' : '';
  const from = redeploySource(d);
  const out: LifecycleOffer[] = [];
  const push = (o: LifecycleOffer, drifts = false): void => {
    const why = d.refuses?.[o.action] ?? (drifts && d.drift ? DRIFT_BLOCKS : undefined);
    out.push(why ? { ...o, blocked: why } : o);
  };
  if (has) {
    const draft = d.draft ? ' The saved draft isn’t deployed.' : '';
    push(
      {
        action: 'stack.update',
        text: 'Update images',
        tier: 'T2',
        label: `Update images of ${n}: pull newer ones for the committed file, recreate what moved`,
        about: `Pulls newer images for the committed file and recreates the containers whose image moved.${draft}${unsaved}`,
      },
      true,
    );
  }
  if (d.status === 'running' || d.status === 'partial') {
    push({ action: 'stack.stop', text: 'Stop', tier: 'T1', label: `Stop ${n}`, about: 'Stops its containers. They stay, so Start brings them back as they were.' });
  }
  if (d.status !== 'running') {
    const down = d.status === 'down';
    push(
      {
        action: 'stack.start',
        text: 'Start',
        tier: 'T1',
        label: down ? `Start ${n} (deploys its last commit)` : `Start ${n}`,
        about: down ? 'It has no containers, so Start deploys its last commit.' : 'Starts its stopped containers.',
      },
      down,
    );
  }
  if (has) push({ action: 'stack.restart', text: 'Restart', tier: 'T1', label: `Restart ${n}`, about: 'Restarts every container, then waits for them to come back up.' });
  if (has) {
    push(
      {
        action: 'stack.redeploy',
        text: 'Force re-deploy',
        tier: 'T2',
        label: `Force re-deploy ${n}: pull every image and recreate every container, from ${from}`,
        about: `Pulls every image and recreates every container from ${from}, even with nothing changed.${unsaved}`,
      },
      true,
    );
  }
  if (has) {
    push({
      action: 'stack.down',
      text: 'Take down',
      tier: 'T2',
      label: `Take down ${n}: remove its containers and networks, keep its volumes`,
      about: 'Removes its containers and networks. Its volumes stay, and Start brings it back from the last commit.',
    });
  }
  const where = d.path ? ` ${d.path}` : '';
  push(
    {
      action: 'stack.remove',
      text: 'Remove',
      tier: 'T3',
      label: `Remove ${n}`,
      about: d.location === 'external' ? `Takes it down and stops managing it. Its files stay${d.path ? ` at ${d.path}` : ''}.` : `Takes it down and deletes its folder${where} and everything in it.`,
    },
    true,
  );
  return out;
}

/**
 * stack.remove's params. The Remove dialog asks whether the named volumes go
 * too; the typed confirm that follows (T3, the stack's name) is the one typed
 * name, and its plan lists the volumes' deletion, so `confirm_volumes` (which
 * the hub checks is the name) is filled in from it.
 */
export function removeParams(name: string, volumes: boolean): { volumes?: true; confirm_volumes?: string } {
  return volumes ? { volumes: true, confirm_volumes: name } : {};
}

/**
 * The bind-mount sources inside a stack's folder, as the compose file names
 * them (`./config`, `.`): the data Remove deletes with the folder. Short
 * syntax (`- ./data:/data`) and long syntax (`source: ./data`); an absolute
 * source under `dir` counts too, written relative. Anything outside the
 * folder, and named volumes, are left out.
 */
export function bindMountsInside(content: string, dir: string): string[] {
  const root = dir.replace(/\/+$/, '');
  const out: string[] = [];
  const add = (raw: string): void => {
    let src = raw.trim();
    if (root && (src === root || src.startsWith(`${root}/`))) src = `.${src.slice(root.length)}`;
    if (src !== '.' && !src.startsWith('./')) return;
    src = src.replace(/\/+$/, '') || '.';
    if (src.split('/').includes('..')) return;
    if (!out.includes(src)) out.push(src);
  };
  for (const line of content.split('\n')) {
    const short = /^\s*-\s*(['"]?)([^'"\s#]+)\1\s*(?:#.*)?$/.exec(line);
    if (short) {
      const v = short[2]!;
      const i = v.indexOf(':');
      if (i > 0) add(v.slice(0, i));
      continue;
    }
    const long = /^\s*(?:-\s*)?source:\s*(['"]?)([^'"\s#]+)\1/.exec(line);
    if (long) add(long[2]!);
  }
  return out;
}

export const PROTECTED_WORDS = 'Cha Dash’s own stack · view only';

export const STATUS_GLYPH: Record<StackStatus, GlyphKind> = { running: 'ok', partial: 'attn', stopped: 'off', down: 'down', unknown: 'repair' };

export function statusWords(s: { status: StackStatus; services: number; running: number }): string {
  switch (s.status) {
    case 'running':
      return `running · ${s.running}/${s.services}`;
    case 'partial':
      return `partly running · ${s.running}/${s.services}`;
    case 'stopped':
      return 'stopped';
    case 'down':
      return 'down · no containers';
    default:
      return 'unknown';
  }
}

/** A service's state in words. No healthcheck is never "healthy". */
export function serviceWords(s: StackService): { words: string; glyph: GlyphKind } {
  const running = s.state === 'running';
  if (!running) return { words: s.state || 'unknown', glyph: s.state === 'exited' || s.state === 'dead' ? 'down' : 'off' };
  if (s.health === 'healthy') return { words: 'running · healthy', glyph: 'ok' };
  if (s.health === 'unhealthy') return { words: 'running · unhealthy', glyph: 'down' };
  if (s.health === 'starting') return { words: 'running · health check starting', glyph: 'prog' };
  return { words: 'running · no healthcheck', glyph: 'off' };
}

export const KIND_WORDS: Record<HistoryKind, { label: string; glyph: GlyphKind }> = {
  deploy: { label: 'deploy', glyph: 'check' },
  rollback: { label: 'rollback', glyph: 'attn' },
  adopt: { label: 'adopted', glyph: 'link' },
  unadopt: { label: 'stopped managing', glyph: 'cross' },
  accept: { label: 'accepted edits', glyph: 'ok' },
  'self-update': { label: 'self-update', glyph: 'check' },
  other: { label: 'change', glyph: 'off' },
};

export const PLAN_WORDS: Record<PlanAction, string> = { create: 'create', recreate: 'recreate', remove: 'remove', unchanged: 'unchanged' };

export const SEVERITY_GLYPH: Record<Severity, GlyphKind> = { error: 'down', warning: 'attn', info: 'ok' };

/** A task's failure in words: a headline for the codes stacks use, then the hub's sentence as is. */
export function outcomeHeadline(code: string | undefined): string {
  switch (code) {
    case 'rolled_back':
      return 'The new version failed its health check and Cha Dash rolled back on its own.';
    case 'stuck':
      return 'The deploy failed, and so did the rollback. The stack needs you.';
    case 'blocked':
      return 'Nothing was changed: the dry run failed.';
    case 'drift':
      return 'The file on disk changed outside Cha Dash.';
    case 'conflict':
      return 'Something changed since this was planned.';
    default:
      return 'That didn’t work.';
  }
}

export const STARTER = `services:
  app:
    image: nginx:1.28
    restart: unless-stopped
    ports:
      - "8080:80"
`;

/** What the bulk editor's text means: the secrets to set, and the lines it can't read. */
export interface SecretBulk {
  set: Record<string, string>;
  errors: { line: number; message: string }[];
}

/**
 * The bulk editor's paste box help, word for word what parseSecretBulk does.
 * Keep the two in step: a test reads both.
 */
export const SECRET_BULK_HELP =
  'One name=value per line, as in a .env file. Spaces around the = and around the value are dropped, and so is a # comment after a space. ' +
  'Wrap a value in quotes, "like this" or \'like this\', to keep spaces or a #: what’s inside the quotes is kept exactly, backslashes too. ' +
  'Blank lines, lines starting with #, and a leading “export” are skipped. A blank value leaves that secret as it is.';

/**
 * Reads pasted `name=value` lines the way a .env file reads (SECRET_BULK_HELP
 * says the same in plain words):
 *
 * - blank lines and lines starting with `#` are skipped, and so is `export `;
 * - the name is everything before the first `=`, trimmed;
 * - an unquoted value is trimmed and ends at the first `#` after whitespace;
 * - a value starting with `"` or `'` runs to the next quote of the same kind,
 *   kept exactly (no escapes); only spaces or a `#` comment may follow;
 * - `name=` with nothing after it leaves that secret as it is.
 *
 * Errors name the line and never repeat a value. The same name twice is an error.
 */
export function parseSecretBulk(text: string): SecretBulk {
  const set: Record<string, string> = {};
  const errors: SecretBulk['errors'] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const eq = raw.indexOf('=');
    if (eq < 0) {
      errors.push({ line, message: 'Write it as name=value.' });
      return;
    }
    const name = raw
      .slice(0, eq)
      .trim()
      .replace(/^export\s+/, '');
    const problem = secretNameProblem(name);
    if (problem) {
      errors.push({ line, message: name ? `“${name}” isn’t a valid name. ${problem}` : 'There’s no name before the =.' });
      return;
    }
    if (seen.has(name)) {
      errors.push({ line, message: `${name} is listed twice.` });
      return;
    }
    seen.add(name);
    const part = raw.slice(eq + 1);
    const rest = part.trim();
    let value: string;
    const q = rest[0];
    if (q === '"' || q === "'") {
      const close = rest.indexOf(q, 1);
      if (close < 0) {
        errors.push({ line, message: `The quote before ${name}’s value isn’t closed.` });
        return;
      }
      const after = rest.slice(close + 1).trim();
      if (after && !after.startsWith('#')) {
        errors.push({ line, message: `Only a # comment can follow ${name}’s closing quote.` });
        return;
      }
      value = rest.slice(1, close);
    } else {
      // `a= #note` is a comment (whitespace before the #); `a=#x` is the value "#x".
      const hash = part.search(/\s#/);
      value = (hash < 0 ? part : part.slice(0, hash)).trim();
    }
    if (value) set[name] = value;
  });
  return { set, errors };
}
