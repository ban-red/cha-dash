/**
 * A tiny history-mode router. The app has a handful of routes, all owned by
 * the signed-in shell, so vue-router (about 10 kB gzip) would cost more than
 * this file does in the initial bundle. The hub already serves index.html for
 * any path that isn't a file, so every route survives a reload.
 *
 *   /                                  the front page (the first board)
 *   /boards/{id}                       the front page on that board
 *   …?r={resource id}                  a resource's sheet over the front page (10 · The resource sheet)
 *   …?atlas=1, …?atlas={resource id}   the Atlas lens over the front page, centred on that resource;
 *                                      a sheet opened from it takes its place, and Back returns to it
 *   /settings                          → /settings/integrations
 *   /settings/integrations             instances and the catalog
 *   /settings/integrations/new         pick an integration to add
 *   /settings/integrations/new/{type}  the add form for one integration
 *   /settings/integrations/{id}        edit an instance (?field=… focuses a field)
 *   /settings/stacks                   owned compose stacks per node, detected projects, stack secrets
 *   /settings/stacks/new               a new stack (saved as a draft)
 *   /settings/stacks/{node}/{name}     one stack: editor, plan, deploy, history
 *   /settings/nodes                    chadash-node on each host: state, policy, revoke, pairing (owner, admin)
 *   /settings/updates                  newer images for containers, by host: update, hold, snooze (viewer and up)
 *   /settings/import                   Import & discover → Import: drop or paste a config, review, apply
 *   /settings/import/discover          Import & discover → Discover: this host, leads, places you name
 *   /settings/import/history           Import & discover → History: applied imports, Import again, Revert
 *   /settings/backup                   Export & restore: export this hub, import a Home file
 *   /settings/history                  Retention: how much history the hub keeps
 *   /settings/timeline                 incidents, actions, health and windows on one axis (every role; ?resource= narrows it)
 *   /settings/users                    users and roles (owner, admin)
 *   /settings/audit                    the audit log (owner, admin)
 *   /settings/notifications            this device's notifications; channels, rules, the delivery log (owner, admin)
 *   /settings/tokens                   API tokens: your own (the owner: everyone's; admins: all but the owner's)
 *   /settings/displays                 wall displays: make a sign-in link, rename, quiet hours, revoke (owner, admin)
 *   /settings/security                 the security level, step-up, AI agents (owner; below that, Account)
 *   /settings/signin                   an identity provider, forward-auth, roles from groups (owner)
 *   /settings/account                  your passkeys and linked sign-ins (every role)
 *   /settings/general                  Preferences: time format (every role)
 *   /settings/general/appearance       Preferences: theme, text size and board spacing (every role)
 *
 * Settings is a layer over the front page, not a separate app, so the board,
 * the realtime socket and the Inbox stay put underneath it.
 *
 * Unsaved edits (lib/leave.ts) ask before any way out: `navigate()` to
 * another path (a query or hash change on the same path isn't leaving),
 * `back()`, and the browser's Back and Forward, which the router undoes
 * while it asks. `{ force: true }` skips the question, for a caller that
 * has just saved or asked itself.
 *
 *   /print/{board}                     the board at the ink level (absolute times), no chrome; prints, then goes back
 *   /display/{board}#cdc_…             a wall display (views/DisplayPage.vue): no session, no chrome.
 *                                      The secret in the fragment is claimed once, then dropped.
 */
import { computed, shallowRef } from 'vue';
import { askLeave, leaveBlocked } from './leave';

export interface Route {
  path: string;
  query: Record<string, string>;
}

export type SettingsPane =
  | 'integrations'
  | 'stacks'
  | 'nodes'
  | 'updates'
  | 'backups'
  | 'import'
  | 'backup'
  | 'history'
  | 'timeline'
  | 'users'
  | 'audit'
  | 'notifications'
  | 'tokens'
  | 'displays'
  | 'security'
  | 'signin'
  | 'account'
  | 'general';

const PANES: readonly string[] = ['stacks', 'nodes', 'updates', 'backups', 'import', 'backup', 'history', 'timeline', 'users', 'audit', 'notifications', 'tokens', 'displays', 'security', 'signin', 'account', 'general'];

export type View =
  | { name: 'front'; board?: string; print?: true }
  | { name: 'topology' }
  | { name: 'display'; board: string }
  | { name: 'settings'; pane: SettingsPane; id?: string; add?: string };

function read(): Route {
  if (typeof location === 'undefined') return { path: '/', query: {} };
  const query: Record<string, string> = {};
  new URLSearchParams(location.search).forEach((v, k) => (query[k] = v));
  return { path: location.pathname || '/', query };
}

export const route = shallowRef<Route>(read());

const depthOf = (state: unknown): number => (state as { depth?: number } | null)?.depth ?? 0;

/** The entry on screen: where popstate's undo goes back to. */
let shownDepth = typeof history === 'undefined' ? 0 : depthOf(history.state);

function show(): void {
  route.value = read();
  shownDepth = typeof history === 'undefined' ? 0 : depthOf(history.state);
}

/** What the route asks the shell to show. Unknown paths are the front page. */
export function resolve(r: Route): View {
  let parts: string[];
  try {
    parts = r.path.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return { name: 'front' };
  }
  if (parts[0] === 'topology') return { name: 'topology' };
  if (parts[0] === 'boards' && parts[1]) return { name: 'front', board: parts[1] };
  if (parts[0] === 'print') return parts[1] ? { name: 'front', board: parts[1], print: true } : { name: 'front', print: true };
  if (parts[0] === 'display') return { name: 'display', board: parts[1] ?? '' };
  if (parts[0] !== 'settings') return r.query['atlas'] !== undefined ? { name: 'topology' } : { name: 'front' };
  const pane = (PANES.includes(parts[1] ?? '') ? parts[1] : 'integrations') as SettingsPane;
  if (pane === 'stacks') {
    // A stack is `{node}/{name}`, so its id carries the slash.
    if (parts[2] === 'new' && !parts[3]) return { name: 'settings', pane, add: '' };
    return parts[2] && parts[3] ? { name: 'settings', pane, id: `${parts[2]}/${parts[3]}` } : { name: 'settings', pane };
  }
  if (pane === 'import') return parts[2] ? { name: 'settings', pane, id: parts[2] } : { name: 'settings', pane };
  if (pane === 'general' && parts[2] === 'appearance') return { name: 'settings', pane, id: parts[2] };
  if (pane !== 'integrations') return { name: 'settings', pane };
  if (parts[2] === 'new') return parts[3] ? { name: 'settings', pane, add: parts[3] } : { name: 'settings', pane, add: '' };
  return parts[2] ? { name: 'settings', pane, id: parts[2] } : { name: 'settings', pane };
}

export const view = computed(() => resolve(route.value));

/**
 * Go to a same-origin path. Pushed entries are marked, so `back()` knows it
 * stays in the app. Leaving the path with unsaved edits asks first, unless
 * `force`.
 */
export function navigate(to: string, opts: { replace?: boolean; force?: true } = {}): void {
  if (typeof location === 'undefined') return;
  const url = new URL(to, location.href);
  if (url.origin !== location.origin) return;
  if (!opts.force && url.pathname !== location.pathname && leaveBlocked()) {
    void askLeave().then((go) => go && navigate(to, { ...opts, force: true }));
    return;
  }
  const next = url.pathname + url.search + url.hash;
  if (next !== location.pathname + location.search + location.hash) {
    const depth = depthOf(history.state) + (opts.replace ? 0 : 1);
    history[opts.replace ? 'replaceState' : 'pushState']({ depth }, '', next);
  }
  show();
}

/** Popstate events the router caused itself: its own undo, and a Back or Forward already allowed. */
let undoing = 0;
let allowed = 0;

/**
 * Step back inside the app, or go to `fallback` when this entry was the
 * first one. With unsaved edits it asks first, unless `force`.
 */
export function back(fallback = '/', opts: { force?: true } = {}): void {
  if (!opts.force && leaveBlocked()) {
    void askLeave().then((go) => go && back(fallback, { force: true }));
    return;
  }
  if (depthOf(history.state) > 0) {
    allowed++;
    history.back();
  } else navigate(fallback, { replace: true, force: true });
}

/**
 * The browser's Back or Forward. With unsaved edits the entry on screen is
 * put back first (history.go the other way), then the question opens; Leave
 * or Save takes the same step again.
 */
function onPopState(): void {
  if (undoing) {
    undoing--;
    return;
  }
  if (allowed) {
    allowed--;
    show();
    return;
  }
  const steps = depthOf(history.state) - shownDepth;
  if (steps !== 0 && leaveBlocked()) {
    undoing++;
    history.go(-steps);
    void askLeave().then((go) => {
      if (!go) return;
      allowed++;
      history.go(steps);
    });
    return;
  }
  show();
}

/** Path for a settings pane (or an instance in it). */
export function settingsPath(pane: SettingsPane = 'integrations', id?: string, query?: Record<string, string | undefined>): string {
  let p = `/settings/${pane}`;
  if (id) p += `/${encodeURIComponent(id)}`;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v) q.set(k, v);
  const qs = q.toString();
  return qs ? `${p}?${qs}` : p;
}

/** A notification's link on the front page (`/?incident=<id>`, `/?inbox=1`): the Inbox to open, focused on the incident, or null. */
export function inboxLink(r: Route): { incident: string } | null {
  if (resolve(r).name !== 'front') return null;
  if (r.query['incident']) return { incident: r.query['incident'] };
  return r.query['inbox'] ? { incident: '' } : null;
}

/** The resource whose sheet is open: `?r=<id>` on a front-page or topology route, or undefined. */
export function sheetOf(r: Route): string | undefined {
  const v = resolve(r);
  if (v.name !== 'front' && v.name !== 'topology') return undefined;
  return r.query['r'] || undefined;
}

/** The current front-page or topology path with a resource's sheet open, or with none. */
export function sheetPath(r: Route, id: string | undefined): string {
  if (resolve(r).name === 'topology') {
    const lens = r.query['lens'] === 'ingress' || r.query['lens'] === 'subnets' ? r.query['lens'] : undefined;
    const focus = r.query['focus'] || (r.query['atlas'] && r.query['atlas'] !== '1' ? r.query['atlas'] : undefined);
    return topologyPath(lens, focus, id);
  }
  return frontPath(r.path, undefined, id);
}

/** Path for the Topology view, optionally focused on a lens, resource, or open sheet. */
export function topologyPath(lens?: string, focus?: string, sheet?: string): string {
  const q = new URLSearchParams();
  if (lens && lens !== 'lan') q.set('lens', lens);
  if (focus) q.set('focus', focus);
  if (sheet) q.set('r', sheet);
  const qs = q.toString();
  return qs ? `/topology?${qs}` : '/topology';
}

/** Legacy Atlas query helper: resolves when on Topology (`''` or focused resource), else undefined. */
export function atlasOf(r: Route): string | undefined {
  if (resolve(r).name !== 'topology') return undefined;
  const f = r.query['focus'] ?? r.query['atlas'];
  return !f || f === '1' ? '' : f;
}

/** Legacy Atlas path helper: opens `/topology` focused on `focus`, or returns to `/`. */
export function atlasPath(r: Route, focus: string | undefined): string {
  if (focus === undefined) return r.path === '/topology' ? '/' : frontPath(r.path, undefined, undefined);
  return topologyPath(undefined, focus || undefined, undefined);
}

function frontPath(path: string, atlas: string | undefined, sheet: string | undefined): string {
  const q = new URLSearchParams();
  if (atlas !== undefined) q.set('atlas', atlas);
  if (sheet) q.set('r', sheet);
  const qs = q.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Path for one stack, or the stacks list without one. The new-stack form is `/settings/stacks/new`. */
export function stackPath(node?: string, name?: string): string {
  if (!node || !name) return '/settings/stacks';
  return `/settings/stacks/${encodeURIComponent(node)}/${encodeURIComponent(name)}`;
}

/**
 * A wall display's claim code from the fragment (`#cdc_…`), taken once: the
 * fragment is dropped from the address bar and history at once, so the code
 * is never kept, logged or sent anywhere but the claim. It works once, and
 * the claim swaps it for a device secret only the display's cookie holds.
 */
export function takeDisplaySecret(): string | undefined {
  if (typeof location === 'undefined') return undefined;
  const hash = location.hash.replace(/^#/, '');
  if (!hash) return undefined;
  history.replaceState(history.state, '', location.pathname + location.search);
  return /^cdc_[A-Za-z0-9_]+$/.test(hash) ? hash : undefined;
}

let started = false;

export function startRouter(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('popstate', onPopState);
  if (route.value.path === '/settings' || route.value.path === '/settings/') navigate('/settings/integrations', { replace: true });
}

/** For tests: re-read the location. */
export function syncRoute(): void {
  show();
}

/** A board's print page: /print/<board>. */
export function printPath(board: string): string {
  return `/print/${encodeURIComponent(board)}`;
}
