/**
 * Settings → Stacks, the list page, and Cha Dash's own update in Settings →
 * Updates: rows that end in their status then ›, with Stop or Start apart
 * from the link; Stop asking first for a stack this page reaches Cha Dash
 * through (hubPathWords, from the Home Graph); a new stack's draft that isn't
 * "down"; node names a level below the sections; New stack on the node whose
 * empty state it's in; one note on the Demo Home; Move's review saying what
 * Undo does; and Update Cha Dash, in Updates, offering Reload once it
 * succeeds. The stack page and the webhook and secret sections are stubs
 * here: their own tests cover them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import StacksPane from '../src/settings/StacksPane.vue';
import StackMove from '../src/settings/StackMove.vue';
import UpdatesPane from '../src/settings/UpdatesPane.vue';
import { setDisplayTimeZone } from '../src/lib/format';
import { navigate, route, view } from '../src/lib/router';
import { hubPathWords, page, reloadOnStaleChunks, type MovePreview, type SelfUpdateStatus } from '../src/settings/fleet';
import type { StackNode } from '../src/settings/stacks';
import type { GraphDoc, Task } from '../src/model/types';
import { toPointer } from '../src/lib/jsonpatch';
import { axeViolations } from './axe';
import { engine, planFor, taskFor } from './fake-engine';
import { fakeFetch, type Handler } from './fake-fetch';
import { harness } from './harness';

vi.mock('../src/settings/StackEditor.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return { default: defineComponent({ name: 'StackEditor', setup: () => () => h('div', { class: 'stub-editor' }) }) };
});
vi.mock('../src/settings/StackHooks.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return { default: defineComponent({ name: 'StackHooks', setup: () => () => h('section', { class: 'stub-hooks' }) }) };
});
vi.mock('../src/settings/StackSecrets.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return { default: defineComponent({ name: 'StackSecrets', setup: () => () => h('section', { class: 'stub-secrets' }) }) };
});

beforeEach(() => {
  setDisplayTimeZone('UTC');
  navigate('/', { replace: true });
});
const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const w of mounted.splice(0)) w.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
}

const HEAD = { commit: 'a'.repeat(40), short: 'aaaaaaa', subject: 'Deploy media: recreate web', at: '2026-10-03T12:00:00Z' };

const NODES: StackNode[] = [
  {
    node: 'local',
    name: 'jupiter',
    online: true,
    error: null,
    root: '/opt/stacks',
    stacks: [
      { name: 'media', status: 'running', services: 2, running: 2, location: 'root', path: '/opt/stacks/media', protected: false, drift: false, draft: false, head: HEAD },
      { name: 'proxy', status: 'running', services: 1, running: 1, location: 'root', path: '/opt/stacks/proxy', protected: false, drift: false, draft: false, head: { ...HEAD, short: 'ccccccc', subject: 'Adopt proxy' } },
      { name: 'fresh', status: 'down', services: 0, running: 0, location: 'root', path: '/opt/stacks/fresh', protected: false, drift: false, draft: true, head: null },
      { name: 'dns', status: 'partial', services: 2, running: 1, location: 'external', path: '/srv/dns', protected: false, drift: false, draft: false, head: null },
    ],
    detected: [{ name: 'pihole', status: 'running', services: 1, running: 1, path: '/srv/pihole', config_files: ['/srv/pihole/compose.yaml'], adoptable: true, reason: null, moveable: true }],
  },
  { node: 'edge', name: 'edge', online: true, error: null, root: '/srv/stacks', stacks: [], detected: [] },
];

/** The Home Graph: Cha Dash in its container on jupiter's engine, reached through traefik, a container of the stack proxy. */
const GRAPH: GraphDoc = {
  resources: {
    'chadash:hub': { id: 'chadash:hub', kind: 'app', name: 'Cha Dash', attrs: { self: true } },
    'docker:i/container/chadash': { id: 'docker:i/container/chadash', kind: 'container', name: 'chadash' },
    'docker:i/engine': { id: 'docker:i/engine', kind: 'engine', name: 'jupiter', attrs: { node: 'local' } },
    'docker:i/stack/proxy': { id: 'docker:i/stack/proxy', kind: 'stack', name: 'proxy', attrs: { project: 'proxy' } },
    'docker:i/stack/media': { id: 'docker:i/stack/media', kind: 'stack', name: 'media', attrs: { project: 'media' } },
    'docker:i/container/traefik': { id: 'docker:i/container/traefik', kind: 'container', name: 'traefik' },
    'docker:i/container/sonarr': { id: 'docker:i/container/sonarr', kind: 'container', name: 'sonarr' },
    'traefik:t/app': { id: 'traefik:t/app', kind: 'app', name: 'traefik' },
    'traefik:t/route/dash': { id: 'traefik:t/route/dash', kind: 'route', name: 'dash' },
  },
  relations: {
    r1: { from: 'chadash:hub', type: 'runs_on', to: 'docker:i/container/chadash' },
    r2: { from: 'docker:i/container/chadash', type: 'runs_on', to: 'docker:i/engine' },
    r3: { from: 'docker:i/stack/proxy', type: 'runs_on', to: 'docker:i/engine' },
    r4: { from: 'docker:i/container/traefik', type: 'part_of', to: 'docker:i/stack/proxy' },
    r5: { from: 'traefik:t/app', type: 'runs_on', to: 'docker:i/container/traefik' },
    r6: { from: 'traefik:t/route/dash', type: 'part_of', to: 'traefik:t/app' },
    r7: { from: 'traefik:t/route/dash', type: 'routes_to', to: 'chadash:hub' },
    r8: { from: 'docker:i/stack/media', type: 'runs_on', to: 'docker:i/engine' },
    r9: { from: 'docker:i/container/sonarr', type: 'part_of', to: 'docker:i/stack/media' },
  },
};

const home = (graph: GraphDoc = GRAPH) => ({ graph, metrics: { series: {} }, inbox: { now: '2026-10-03T13:00:00Z', incidents: {} } });

function hub(over: Record<string, Handler | { status: number; body?: unknown }> = {}) {
  const e = engine({
    plan: (action) =>
      action === 'stack.move' ? { tier: 'T1', confirm: 'undo', label: 'Move pihole into the stacks root', undo: { action: 'stack.unadopt', label: 'Stop managing pihole (both copies of the file stay)' } } : undefined,
  });
  const f = fakeFetch({ ...e.routes, 'GET /api/stacks': { status: 200, body: { nodes: NODES } }, ...over });
  return { e, f };
}

function open(path: string, opts: { demo?: boolean; graph?: GraphDoc } = {}) {
  navigate(path, { replace: true });
  const h = harness(home(opts.graph), { demo: opts.demo === true });
  const mountIn: typeof h.mountIn = (c, p) => {
    const w = h.mountIn(c, p);
    mounted.push(w);
    return w;
  };
  return { ...h, mountIn };
}

const text = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

describe('Settings → Stacks: list rows', () => {
  it('ends each row in its status, then ›, with Stop or Start apart from the link', async () => {
    hub();
    const h = open('/settings/stacks');
    const w = h.mountIn(StacksPane);
    await settle();
    const item = w.findAll('.sk-node').at(0)!.findAll('li.sk-item').at(0)!;
    const link = item.find('a.sk-row');
    // The link: what it is and what it runs, then the status, then the chevron, last.
    const end = link.find('.end');
    expect(text(end.find('.st-status').text())).toBe('running · 2/2');
    expect(end.element.lastElementChild!.textContent).toBe('›');
    expect(link.element.lastElementChild).toBe(end.element);
    // The meta line keeps the commit and when; the status isn't in it.
    expect(text(link.find('.m').text())).toMatch(/^aaaaaaa Deploy media: recreate web · \S/);
    expect(link.find('.m').text()).not.toContain('running');
    // The action sits outside the link, after it.
    expect(link.find('button').exists()).toBe(false);
    const act = item.find('.sk-act');
    expect(item.element.lastElementChild).toBe(act.element);
    expect(act.find('button').attributes('aria-label')).toBe('Stop media');
    // The status is read out (no aria-hidden on it), the chevron isn't.
    expect(end.attributes('aria-hidden')).toBeUndefined();
    expect(end.findAll('[aria-hidden="true"]').at(-1)!.text()).toBe('›');
    expect(end.find('.st-status').attributes('aria-hidden')).toBeUndefined();
    expect(await axeViolations()).toEqual([]);
  });

  it('shows a new stack’s saved draft as “draft · not deployed yet”, not as a down stack', async () => {
    hub();
    const h = open('/settings/stacks');
    const w = h.mountIn(StacksPane);
    await settle();
    const fresh = w.findAll('a.sk-row').find((r) => r.find('.t').text().startsWith('fresh'))!;
    expect(text(fresh.find('.st-status').text())).toBe('draft · not deployed yet');
    expect(fresh.find('.st-status .g').classes()).toContain('g-off');
    expect(fresh.find('.g-down').exists()).toBe(false);
    expect(fresh.text()).not.toContain('down');
    // The status says draft: no second chip.
    expect(fresh.find('.chip').exists()).toBe(false);
    expect(text(fresh.find('.m').text())).toBe('/opt/stacks/fresh');
    // Never deployed, so nothing to stop or start from the list.
    expect(w.findAll('.sk-toggle').map((b) => b.attributes('aria-label'))).toEqual(['Stop media', 'Stop proxy']);
    // A stack adopted in place that Cha Dash hasn't deployed still says so, after its place.
    const dns = w.findAll('a.sk-row').find((r) => r.find('.t').text().startsWith('dns'))!;
    expect(text(dns.find('.m').text())).toBe('adopted in place at /srv/dns · not deployed yet');
    expect(text(dns.find('.st-status').text())).toBe('partly running · 1/2');
  });

  it('puts node names a level below the sections, and its sub-list a level below that', async () => {
    hub();
    const h = open('/settings/stacks');
    const w = h.mountIn(StacksPane);
    await settle();
    const outline = [...w.element.parentElement!.querySelectorAll('h3, h4, h5')].map((e) => `${e.tagName}:${text(e.textContent)}`);
    expect(outline).toEqual(['H3:Stacks', 'H4:jupiter', 'H5:Running here, not managed yet', 'H4:edge']);
    // The nodes are inside the Stacks section, after its New stack.
    const stacks = w.find('section[aria-labelledby="sk-h"]');
    expect(stacks.findAll('.sk-node')).toHaveLength(2);
    expect(stacks.find('.sk-node-h .st-meta').text()).toBe('/opt/stacks');
    expect(stacks.find('header .btn.primary').text()).toBe('New stack');
  });

  it('opens New stack on the node whose empty state it’s in', async () => {
    hub();
    const h = open('/settings/stacks');
    const w = h.mountIn(StacksPane);
    await settle();
    const edge = w.findAll('.sk-node').at(1)!;
    const btn = edge.find('.st-empty a');
    expect(btn.attributes('href')).toBe('/settings/stacks/new?node=edge');
    expect(btn.attributes('aria-label')).toBe('New stack on edge');
    await btn.trigger('click');
    await settle();
    expect(route.value.query).toEqual({ node: 'edge' });
    expect(view.value).toEqual({ name: 'settings', pane: 'stacks', add: '' });
    expect(w.find('.stub-editor').exists()).toBe(true);
    // The header's New stack names no node.
    navigate('/settings/stacks');
    await settle();
    expect(w.find('section[aria-labelledby="sk-h"] header a').attributes('href')).toBe('/settings/stacks/new');
  });
});

describe('Settings → Stacks: Stop on a stack Cha Dash is reached through', () => {
  it('asks first, says why, and runs only on Stop; a stack off that path stops at once', async () => {
    const { e } = hub();
    const h = open('/settings/stacks');
    const w = h.mountIn(StacksPane);
    await settle();

    await w.find('button[aria-label="Stop proxy"]').trigger('click');
    await settle();
    const dlg = () => document.querySelector('dialog')!;
    expect(dlg()).not.toBeNull();
    expect(text(dlg().querySelector('h2')!.textContent)).toBe('Stop proxy?');
    expect(dlg().textContent).toContain('This page reaches Cha Dash through traefik in proxy: its route dash goes to the hub.');
    expect(dlg().textContent).toContain('Undo can’t reach the hub');
    expect(e.plans).toEqual([]);
    // Cancel is where focus starts.
    const cancel = [...dlg().querySelectorAll('.dlg-foot button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement;
    expect(cancel.hasAttribute('autofocus')).toBe(true);
    expect(await axeViolations()).toEqual([]);
    cancel.click();
    await settle();
    expect(document.querySelector('dialog')).toBeNull();
    expect(e.plans).toEqual([]);

    await w.find('button[aria-label="Stop proxy"]').trigger('click');
    await settle();
    ([...dlg().querySelectorAll('.dlg-foot button')].find((b) => b.textContent?.startsWith('Stop proxy')) as HTMLButtonElement).click();
    await settle();
    expect(e.plans).toEqual([{ action: 'stack.stop', target: 'stack:local/proxy' }]);

    await w.find('button[aria-label="Stop media"]').trigger('click');
    await settle();
    expect(document.querySelector('dialog')).toBeNull();
    expect(e.plans.at(-1)).toEqual({ action: 'stack.stop', target: 'stack:local/media' });
  });
});

describe('hubPathWords', () => {
  const node = { node: 'local', name: 'jupiter' };
  it('names the proxy whose route goes to the hub', () => {
    expect(hubPathWords(GRAPH, node, 'proxy')).toBe('This page reaches Cha Dash through traefik in proxy: its route dash goes to the hub.');
    expect(hubPathWords(GRAPH, node, 'media')).toBe('');
    expect(hubPathWords(undefined, node, 'proxy')).toBe('');
    expect(hubPathWords({ resources: {}, relations: {} }, node, 'proxy')).toBe('');
  });

  it('only on the stack’s own node, when the engine names one', () => {
    expect(hubPathWords(GRAPH, { node: 'edge', name: 'edge' }, 'proxy')).toBe('');
    const g = structuredClone(GRAPH);
    delete g.resources['docker:i/engine']!.attrs;
    expect(hubPathWords(g, { node: 'edge' }, 'proxy')).not.toBe('');
  });

  it('names what the hub runs on or depends on', () => {
    const g = structuredClone(GRAPH);
    g.relations['d1'] = { from: 'docker:i/container/chadash', type: 'depends_on', to: 'docker:i/container/sonarr' };
    expect(hubPathWords(g, node, 'media')).toBe('Cha Dash depends on sonarr in media.');
    g.relations['p1'] = { from: 'docker:i/container/chadash', type: 'part_of', to: 'docker:i/stack/media' };
    expect(hubPathWords(g, node, 'media')).toBe('Cha Dash runs on chadash in media.');
  });
});

describe('Settings → Stacks on a hub without stacks', () => {
  it('the Demo Home gets one plain note, no alerts, and no webhooks or secrets', async () => {
    fakeFetch({});
    const h = open('/settings/stacks', { demo: true });
    const w = h.mountIn(StacksPane);
    await settle();
    expect(w.findAll('.st-note')).toHaveLength(1);
    expect(text(w.find('.st-note').text())).toBe('Stacks aren’t part of the Demo Home. On your own hub, this is where you deploy compose files, keep each one in git and roll it back.');
    expect(w.find('[role="alert"]').exists()).toBe(false);
    expect(w.text()).not.toContain('no such endpoint');
    expect(w.text()).not.toContain('Try again');
    expect(w.find('.stub-hooks').exists()).toBe(false);
    expect(w.find('.stub-secrets').exists()).toBe(false);
    expect(w.text()).not.toContain('New stack');
    expect(await axeViolations()).toEqual([]);
  });

  it('another hub without them says so in general words', async () => {
    fakeFetch({});
    const h = open('/settings/stacks');
    const w = h.mountIn(StacksPane);
    await settle();
    expect(text(w.find('.st-note').text())).toBe('This hub doesn’t serve stacks, so there’s nothing to show here.');
    expect(w.find('.stub-secrets').exists()).toBe(false);
  });

  it('a hub that serves them shows the webhooks and secrets, also when the list fails', async () => {
    hub();
    const h = open('/settings/stacks');
    const w = h.mountIn(StacksPane);
    await settle();
    expect(w.find('.stub-hooks').exists()).toBe(true);
    expect(w.find('.stub-secrets').exists()).toBe(true);
    // Cha Dash itself lives in Settings → Updates now.
    expect(w.find('.sku').exists()).toBe(false);
    expect(w.text()).not.toContain('Cha Dash itself');

    document.body.innerHTML = '';
    hub({ 'GET /api/stacks': { status: 500, body: { error: { code: 'internal', message: 'The stacks root isn’t a git repository.' } } } });
    const h2 = open('/settings/stacks');
    const w2 = h2.mountIn(StacksPane);
    await settle();
    expect(w2.find('.st-note.bad').text()).toContain('The stacks root isn’t a git repository.');
    expect(w2.find('.stub-secrets').exists()).toBe(true);
  });
});

describe('Move’s review', () => {
  const PREVIEW: MovePreview = {
    ok: true,
    rewrites: [],
    plan: { services: [{ name: 'dns', action: 'recreate', image: 'pihole/pihole:2026.10', reason: 'its config changed' }], downtime_s: 1 },
    path: '/opt/stacks/pihole',
    refusal: null,
  };

  it('says what Undo runs, in the hub’s plan’s words', async () => {
    const { e } = hub({ 'POST /api/stacks/local/pihole/move/preview': { status: 200, body: PREVIEW } });
    const h = open('/settings/stacks');
    h.mountIn(StackMove, { node: 'local', name: 'pihole', fromPath: '/srv/pihole/compose.yaml' });
    await settle();
    (document.querySelector('button[aria-label="Move pihole into the stacks root"]') as HTMLButtonElement).click();
    await settle();
    const dlg = document.querySelector('dialog.skm')!;
    expect(e.plans).toEqual([{ action: 'stack.move', target: 'stack:local/pihole', params: { from_path: '/srv/pihole/compose.yaml' } }]);
    expect(e.approvals).toEqual([]);
    expect(text(dlg.querySelector('.skm-undo')!.textContent)).toBe(
      'Undo, offered for 10 seconds after, runs “Stop managing pihole (both copies of the file stay)”. Cha Dash then stops managing pihole; it isn’t put back where it was.',
    );
    // The plan table scrolls in its own box at phone width, reachable by keyboard.
    const scroll = dlg.querySelector('.st-scroll')!;
    expect(scroll.querySelector('table.sk-table')).not.toBeNull();
    expect(scroll.getAttribute('tabindex')).toBe('0');
    expect(await axeViolations()).toEqual([]);
  });

  it('says there’s no Undo when the hub’s plan has none', async () => {
    const e = engine({ plan: () => ({ tier: 'T2', confirm: 'hold', label: 'Move pihole into the stacks root', undo: null }) });
    fakeFetch({ ...e.routes, 'POST /api/stacks/local/pihole/move/preview': { status: 200, body: PREVIEW } });
    const h = open('/settings/stacks');
    h.mountIn(StackMove, { node: 'local', name: 'pihole', fromPath: '/srv/pihole/compose.yaml' });
    await settle();
    (document.querySelector('button[aria-label="Move pihole into the stacks root"]') as HTMLButtonElement).click();
    await settle();
    expect(document.querySelector('.skm-undo')!.textContent).toContain('There’s no Undo for this move');
  });
});

describe('Settings → Updates: Cha Dash itself', () => {
  const HUB_NOW = 'ghcr.io/ban-red/chadash:0.2.0@sha256:' + 'a'.repeat(64);
  const STATUS: SelfUpdateStatus = { node: 'local', allowed: true, available: true, running: HUB_NOW, last: null };

  function updates(over: Record<string, Handler | { status: number; body?: unknown }> = {}) {
    const e = engine({ plan: () => ({ tier: 'T3', confirm: 'type', confirm_text: 'Cha Dash', label: 'Update Cha Dash to 0.3.0' }) });
    const f = fakeFetch({
      ...e.routes,
      'GET /api/updates': { status: 200, body: { updates: [] } },
      'GET /api/updates/settings': { status: 200, body: { release_notes: false } },
      'GET /api/updates/rollouts': { status: 200, body: { rollouts: [] } },
      'GET /api/windows': { status: 200, body: { windows: [] } },
      'GET /api/stacks': { status: 200, body: { nodes: NODES } },
      'GET /api/nodes/local/self-update': { status: 200, body: STATUS },
      ...over,
    });
    return { e, f };
  }

  it('is in Updates, for owners and admins, with Update Cha Dash as a plain button', async () => {
    const { f } = updates();
    const h = open('/settings/updates');
    const w = h.mountIn(UpdatesPane);
    await settle();
    const sec = w.find('#self-update');
    expect(sec.find('h3').text()).toBe('Cha Dash itself');
    expect(sec.text()).toContain('on jupiter');
    const btn = sec.find('button[type="submit"]');
    expect(btn.text()).toContain('Update Cha Dash');
    expect(btn.classes()).not.toContain('primary');
    expect(f.calls.some((c) => c.path === '/api/nodes/local/self-update')).toBe(true);
    expect(await axeViolations()).toEqual([]);

    document.body.innerHTML = '';
    const f2 = updates().f;
    const h2 = open('/settings/updates');
    h2.session.state.user!.role = 'viewer';
    const w2 = h2.mountIn(UpdatesPane);
    await settle();
    expect(w2.find('#self-update').exists()).toBe(false);
    expect(f2.calls.some((c) => c.path.endsWith('/self-update'))).toBe(false);
  });

  it('shows nothing on a hub without stacks', async () => {
    updates({ 'GET /api/stacks': { status: 404, body: { error: { code: 'not_found', message: 'no such endpoint' } } } });
    const h = open('/settings/updates', { demo: true });
    const w = h.mountIn(UpdatesPane);
    await settle();
    expect(w.find('#self-update').exists()).toBe(false);
    expect(w.text()).not.toContain('no such endpoint');
  });

  it('after an update this tab saw succeed, says the tab runs the old version and reloads on Reload, or on a stale chunk', async () => {
    updates();
    const reload = vi.spyOn(page, 'reload').mockImplementation(() => undefined);
    const h = open('/settings/updates');
    const w = h.mountIn(UpdatesPane);
    await settle();
    const p = planFor('chadash.update', 'node:local', { label: 'Update Cha Dash to 0.3.0', tier: 'T3' });
    const t: Task = taskFor(p, { step: 'Pull', progress: null });
    h.ws.push({ op: 'diff', id: h.ws.subId('tasks'), seq: 2, patch: [{ op: 'add', path: toPointer('tasks', 'tasks', t.id), value: t }] });
    await settle();
    expect(w.find('.sku-stale').exists()).toBe(false);
    h.ws.push({ op: 'diff', id: h.ws.subId('tasks'), seq: 3, patch: [{ op: 'replace', path: toPointer('tasks', 'tasks', t.id), value: { ...t, state: 'succeeded' } }] });
    await settle();
    const stale = w.find('.sku-stale');
    expect(text(w.find('.sku-task').text())).toContain('Cha Dash is updated and healthy.');
    expect(text(stale.text())).toContain('This tab still runs the old version. Reload to use the new one.');
    expect(stale.attributes('role')).toBe('status');
    const btn = stale.find('button');
    expect(btn.text()).toBe('Reload to finish');
    expect(btn.classes()).toContain('primary');
    expect(await axeViolations()).toEqual([]);
    await btn.trigger('click');
    expect(reload).toHaveBeenCalledTimes(1);

    // From now on, a lazy chunk the hub no longer has reloads the tab, once.
    const failed = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(failed);
    expect(failed.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('doesn’t offer Reload for an update that finished before this tab opened', async () => {
    updates();
    const h = open('/settings/updates');
    const p = planFor('chadash.update', 'node:local', { label: 'Update Cha Dash to 0.3.0', tier: 'T3' });
    const t: Task = taskFor(p, { state: 'succeeded' });
    h.ws.push({ op: 'diff', id: h.ws.subId('tasks'), seq: 2, patch: [{ op: 'add', path: toPointer('tasks', 'tasks', t.id), value: t }] });
    const w = h.mountIn(UpdatesPane);
    await settle();
    expect(w.find('.sku-task').text()).toContain('Cha Dash is updated and healthy.');
    expect(w.find('.sku-stale').exists()).toBe(false);
  });

  it('#self-update lands on the section and focuses its heading', async () => {
    updates();
    const h = open('/settings/updates#self-update');
    const w = h.mountIn(UpdatesPane);
    await settle();
    await settle();
    expect(document.activeElement).toBe(w.find('#sku-h').element);
  });
});

describe('reloadOnStaleChunks', () => {
  it('arms once per target', () => {
    // An earlier test's stale-chunk reload would hold off this one for a minute.
    sessionStorage.clear();
    const reload = vi.spyOn(page, 'reload').mockImplementation(() => undefined);
    const target = new EventTarget();
    reloadOnStaleChunks(target as unknown as Window);
    reloadOnStaleChunks(target as unknown as Window);
    target.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
