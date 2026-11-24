/**
 * A stack's actions (StackManage.vue, the lifecycle parts of stacks.ts and
 * stack-hub.ts): the everyday buttons and the "More actions" menu, what
 * Update and Force re-deploy deploy, Remove's review (the folder, its
 * bind-mounted data, the volumes question, one typed name), actions the
 * node's policy or drift refuses shown disabled with the reason, the
 * warning for a stack Cha Dash runs in or is reached through, one name for
 * un-adopting, focus that never falls to <body>, and accessible names that
 * contain the visible words.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { defineComponent, h, nextTick, reactive } from 'vue';
import StackManage from '../src/settings/StackManage.vue';
import { DRIFT_BLOCKS, KIND_WORDS, bindMountsInside, lifecycleOffers, redeploySource, removeParams, type StackDetail } from '../src/settings/stacks';
import { hubPathWarning, hubStackRole, hubWarning } from '../src/settings/stack-hub';
import type { GraphDoc } from '../src/model/types';
import { axeViolations } from './axe';
import { engine } from './fake-engine';
import { fakeFetch } from './fake-fetch';
import { harness } from './harness';

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const w of mounted.splice(0)) w.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function settle(): Promise<void> {
  await flushPromises();
  await nextTick();
}

const COMPOSE = [
  'services:',
  '  web:',
  '    image: nginx:1.27',
  '    volumes:',
  '      - ./config:/config',
  '      - "./data/:/data:rw"',
  '      - media_data:/var/lib/media',
  '      - /opt/stacks/media/cache:/cache',
  '      - ../shared:/shared',
  '      - /srv/elsewhere:/x',
  '  db:',
  '    image: postgres:17',
  '    volumes:',
  '      - type: bind',
  '        source: ./db',
  '        target: /var/lib/postgresql',
  'volumes:',
  '  media_data: {}',
  '',
].join('\n');

function media(over: Partial<StackDetail> = {}): StackDetail {
  return {
    node: 'local',
    name: 'media',
    path: '/opt/stacks/media',
    file: 'compose.yaml',
    location: 'root',
    managed: true,
    protected: false,
    protected_reason: null,
    drift: false,
    status: 'running',
    content: COMPOSE,
    env: { present: false, keys: [] },
    meta: {},
    services: [],
    history: [],
    draft: { content: COMPOSE, revision: 3, updated_at: '2026-10-03T13:00:00Z', updated_by: 'sam' },
    secrets: [],
    volumes: ['media_data'],
    ...over,
  };
}

/** A home where the browser reaches Cha Dash through the traefik stack's route, and Cha Dash runs in its own `hub` stack. */
const GRAPH: GraphDoc = {
  resources: {
    'chadash:hub': { id: 'chadash:hub', kind: 'app', name: 'Cha Dash', attrs: { self: true } },
    'docker:d/container/chadash': { id: 'docker:d/container/chadash', kind: 'container', name: 'chadash' },
    'docker:d/stack/hub': { id: 'docker:d/stack/hub', kind: 'stack', name: 'hub', attrs: { project: 'hub', working_dir: '/opt/stacks/hub' } },
    'docker:d/container/traefik': { id: 'docker:d/container/traefik', kind: 'container', name: 'traefik' },
    'docker:d/stack/traefik': { id: 'docker:d/stack/traefik', kind: 'stack', name: 'traefik', attrs: { project: 'traefik', working_dir: '/opt/stacks/traefik' } },
    'traefik:t/app': { id: 'traefik:t/app', kind: 'app', name: 'Traefik' },
    'traefik:t/route/dash': { id: 'traefik:t/route/dash', kind: 'route', name: 'dash' },
    'docker:d/stack/media': { id: 'docker:d/stack/media', kind: 'stack', name: 'media', attrs: { project: 'media', working_dir: '/opt/stacks/media' } },
  },
  relations: {
    a: { from: 'chadash:hub', to: 'docker:d/container/chadash', type: 'runs_on' },
    b: { from: 'docker:d/container/chadash', to: 'docker:d/stack/hub', type: 'part_of' },
    c: { from: 'traefik:t/route/dash', to: 'traefik:t/app', type: 'part_of' },
    d: { from: 'traefik:t/route/dash', to: 'docker:d/container/chadash', type: 'routes_to' },
    e: { from: 'traefik:t/app', to: 'docker:d/container/traefik', type: 'runs_on' },
    f: { from: 'docker:d/container/traefik', to: 'docker:d/stack/traefik', type: 'part_of' },
  },
};

function mountManage(detail: StackDetail, opts: { refuses?: Record<string, string>; unsaved?: boolean; graph?: GraphDoc } = {}) {
  const e = engine({
    plan: (action) =>
      action === 'stack.remove'
        ? { tier: 'T3', confirm: 'type', label: 'Remove media', confirm_text: 'media' }
        : action === 'stack.down' || action === 'stack.redeploy'
          ? { tier: 'T2', confirm: 'hold', label: action }
          : undefined,
  });
  fakeFetch({ ...e.routes });
  const hs = harness();
  if (opts.graph) hs.live.doc.graph = opts.graph;
  const state = reactive({ detail, busy: false, unsaved: !!opts.unsaved, refuses: opts.refuses });
  const Host = defineComponent({ setup: () => () => h(StackManage, { ...state }) });
  const w = hs.mountIn(Host);
  mounted.push(w);
  return { e, hs, w, state };
}

const menuPop = () => document.querySelector<HTMLElement>('.skl-pop');
const item = (text: string) => [...(menuPop()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])].find((b) => b.querySelector('.skl-item-h span')?.textContent === text);
const dialog = (cls: string) => document.querySelector<HTMLDialogElement>(`dialog.${cls}`);
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim().startsWith(text));

async function openMenu(w: ReturnType<typeof mountManage>['w']): Promise<void> {
  await w.find('.skl-more').trigger('click');
  await settle();
}

describe('stack actions: what each offers and says', () => {
  it('starts every accessible name with the visible words, and says what each does', () => {
    for (const status of ['running', 'partial', 'stopped', 'down'] as const) {
      for (const o of lifecycleOffers({ ...media(), status })) {
        expect(o.label.startsWith(o.text), `${o.label} starts with ${o.text}`).toBe(true);
        expect(o.about.length).toBeGreaterThan(10);
      }
    }
    const at = lifecycleOffers(media()).map((o) => o.text);
    expect(at).toEqual(['Update images', 'Stop', 'Restart', 'Force re-deploy', 'Take down', 'Remove']);
    const down = lifecycleOffers(media()).find((o) => o.action === 'stack.down')!;
    expect(down.label).toBe('Take down media: remove its containers and networks, keep its volumes');
  });

  it('says what Update and Force re-deploy deploy, and that unsaved edits aren’t part of it', () => {
    expect(redeploySource(media())).toBe('the saved draft (revision 3)');
    expect(redeploySource(media({ draft: null }))).toBe('the committed file');
    expect(redeploySource({ draft: true })).toBe('the saved draft');
    const [update, , , redeploy] = lifecycleOffers(media(), { unsaved: true });
    expect(update!.about).toBe(
      'Pulls newer images for the committed file and recreates the containers whose image moved. The saved draft isn’t deployed. The edits on screen aren’t saved, so they aren’t part of it.',
    );
    expect(redeploy!.label).toBe('Force re-deploy media: pull every image and recreate every container, from the saved draft (revision 3)');
    expect(redeploy!.about).toContain('The edits on screen aren’t saved');
    expect(lifecycleOffers(media({ draft: null }))[3]!.about).toBe('Pulls every image and recreates every container from the committed file, even with nothing changed.');
  });

  it('blocks what the node’s policy refuses, and what drift makes the hub refuse, with the reason', () => {
    const policy = 'Removing stacks is off on local: add remove to stacks.allow in the node’s policy.yaml.';
    const refused = lifecycleOffers({ ...media(), refuses: { 'stack.remove': policy } });
    expect(refused.find((o) => o.action === 'stack.remove')!.blocked).toBe(policy);
    expect(refused.filter((o) => o.blocked).map((o) => o.action)).toEqual(['stack.remove']);

    const drifted = lifecycleOffers(media({ drift: true }));
    expect(drifted.filter((o) => o.blocked).map((o) => o.action)).toEqual(['stack.update', 'stack.redeploy', 'stack.remove']);
    expect(drifted.find((o) => o.action === 'stack.update')!.blocked).toBe(DRIFT_BLOCKS);
    // Start from down deploys the last commit, which would overwrite the edits; from stopped it doesn't.
    expect(lifecycleOffers(media({ drift: true, status: 'down' })).find((o) => o.action === 'stack.start')!.blocked).toBe(DRIFT_BLOCKS);
    expect(lifecycleOffers(media({ drift: true, status: 'stopped' })).find((o) => o.action === 'stack.start')!.blocked).toBeUndefined();
  });

  it('Remove’s params carry the volumes with the name, from the one typed confirm', () => {
    expect(removeParams('media', false)).toEqual({});
    expect(removeParams('media', true)).toEqual({ volumes: true, confirm_volumes: 'media' });
  });

  it('finds the bind-mounted data inside the stack’s folder', () => {
    expect(bindMountsInside(COMPOSE, '/opt/stacks/media')).toEqual(['./config', './data', './cache', './db']);
    expect(bindMountsInside('services:\n  a:\n    volumes:\n      - .:/app\n    ports:\n      - "8080:80"\n', '/opt/stacks/a')).toEqual(['.']);
    expect(bindMountsInside('services:\n  a:\n    image: x\n', '/opt/stacks/a')).toEqual([]);
  });

  it('calls un-adopting “stopped managing” in the history too', () => {
    expect(KIND_WORDS.unadopt.label).toBe('stopped managing');
  });
});

describe('stack actions: Cha Dash in the stack’s way', () => {
  it('knows the stack Cha Dash runs in, and the one it is reached through', () => {
    expect(hubStackRole(GRAPH, { name: 'hub', path: '/opt/stacks/hub' })).toBe('runs');
    expect(hubStackRole(GRAPH, { name: 'traefik', path: '/opt/stacks/traefik' })).toBe('reached');
    expect(hubStackRole(GRAPH, { name: 'media', path: '/opt/stacks/media' })).toBeUndefined();
    // Same project name in another folder: a different stack.
    expect(hubStackRole(GRAPH, { name: 'traefik', path: '/srv/traefik' })).toBeUndefined();
    expect(hubStackRole(undefined, { name: 'traefik' })).toBeUndefined();
  });

  it('says what each action does to this page', () => {
    expect(hubWarning('reached', 'stack.restart', 'traefik')).toBe(
      'You reach Cha Dash through traefik, so Cha Dash goes away for a moment while it restarts. This page reconnects when it’s back.',
    );
    expect(hubWarning('runs', 'stack.stop', 'hub')).toBe('Cha Dash runs in hub. Stopping it takes Cha Dash away: this page stays offline until hub is started again on the node.');
  });

  it('asks before Stop or Restart, and carries the warning into Take down’s hold', async () => {
    const { e, hs, w } = mountManage(media({ name: 'traefik', path: '/opt/stacks/traefik' }), { graph: GRAPH });
    await settle();
    (w.find('button[aria-label="Stop traefik"]').element as HTMLButtonElement).focus();
    await w.find('button[aria-label="Stop traefik"]').trigger('click');
    await settle();
    expect(e.plans).toEqual([]);
    const ask = dialog('skh')!;
    expect(ask.textContent).toContain('You reach Cha Dash through traefik. Stopping it takes Cha Dash away');
    expect(await axeViolations(ask)).toEqual([]);
    button(ask, 'Cancel')!.click();
    await settle();
    expect(dialog('skh')).toBeNull();
    expect(e.plans).toEqual([]);
    // Focus goes back to the button that asked.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Stop traefik');

    await w.find('button[aria-label^="Restart traefik"]').trigger('click');
    await settle();
    button(dialog('skh')!, 'Restart traefik')!.click();
    await settle();
    expect(e.plans).toEqual([{ action: 'stack.restart', target: 'stack:local/traefik' }]);

    await openMenu(w);
    item('Take down')!.click();
    await settle();
    expect(e.plans.at(-1)).toEqual({ action: 'stack.down', target: 'stack:local/traefik' });
    expect(hs.ui.state.confirm?.action.detail).toBe(hubWarning('reached', 'stack.down', 'traefik'));
  });

  it('asks on the list page’s rule too: a stack the hub depends on', async () => {
    const g = structuredClone(GRAPH);
    g.resources['docker:d/container/db'] = { id: 'docker:d/container/db', kind: 'container', name: 'db' };
    g.relations['g'] = { from: 'docker:d/container/db', to: 'docker:d/stack/media', type: 'part_of' };
    g.relations['h'] = { from: 'docker:d/container/chadash', to: 'docker:d/container/db', type: 'depends_on' };
    expect(hubStackRole(g, { name: 'media', path: '/opt/stacks/media' })).toBeUndefined();
    const { e, w } = mountManage(media(), { graph: g });
    await settle();
    await w.find('button[aria-label="Stop media"]').trigger('click');
    await settle();
    expect(e.plans).toEqual([]);
    expect(dialog('skh')!.textContent).toContain(hubPathWarning('Cha Dash depends on db in media.', 'stack.stop', 'media'));
    expect(hubPathWarning('Cha Dash depends on db in media.', 'stack.stop', 'media')).toBe(
      'Cha Dash depends on db in media. Stopping it takes Cha Dash away: this page stays offline until media is started again on the node.',
    );
  });

  it('runs Stop at once for a stack Cha Dash isn’t in', async () => {
    const { e, w } = mountManage(media(), { graph: GRAPH });
    await settle();
    await w.find('button[aria-label="Stop media"]').trigger('click');
    await settle();
    expect(dialog('skh')).toBeNull();
    expect(e.plans).toEqual([{ action: 'stack.stop', target: 'stack:local/media' }]);
  });
});

describe('stack actions: the page', () => {
  it('shows the everyday actions as buttons and the rest in More actions, Remove last and apart', async () => {
    const { w } = mountManage(media(), { unsaved: true });
    await settle();
    expect(w.findAll('.skl-acts > .btn:not(.skl-more)').map((b) => b.text())).toEqual(['Update imagesT2', 'StopT1', 'RestartT1']);
    expect(w.find('.skl-more').text()).toBe('More actions');
    expect(w.find('.skl-more').attributes('aria-label')).toBe('More actions for media');
    expect(w.find('.skl-deploys').text()).toBe(
      'Update images uses the committed file; Force re-deploy ships the saved draft (revision 3). The edits on screen aren’t saved, so neither includes them.',
    );
    await openMenu(w);
    const pop = menuPop()!;
    const kids = [...pop.querySelector('[role="menu"]')!.children];
    expect(kids.map((k) => (k.getAttribute('role') === 'separator' ? '—' : k.querySelector('.skl-item-h span')!.textContent))).toEqual([
      'Force re-deploy',
      'Take down',
      'Stop managing',
      '—',
      'Remove',
    ]);
    const redeploy = item('Force re-deploy')!;
    expect(document.getElementById(redeploy.getAttribute('aria-describedby')!)!.textContent).toBe(
      'Pulls every image and recreates every container from the saved draft (revision 3), even with nothing changed. The edits on screen aren’t saved, so they aren’t part of it.',
    );
    expect(document.getElementById(redeploy.getAttribute('aria-labelledby')!)!.textContent).toBe('Force re-deploy');
    expect(await axeViolations(pop)).toEqual([]);
    expect(await axeViolations(w.find('.skl').element)).toEqual([]);
  });

  it('runs Force re-deploy from the menu, and focus goes back to the menu', async () => {
    const { e, w } = mountManage(media({ draft: null }));
    await settle();
    expect(w.find('.skl-deploys').text()).toBe('Update images and Force re-deploy use the committed file.');
    await openMenu(w);
    item('Force re-deploy')!.click();
    await settle();
    expect(e.plans).toEqual([{ action: 'stack.redeploy', target: 'stack:local/media' }]);
    expect(document.activeElement?.classList.contains('skl-more')).toBe(true);
  });

  it('one name for un-adopting: Stop managing, with what happens', async () => {
    const { e, w, state } = mountManage(media());
    await settle();
    expect(w.text()).not.toMatch(/un-adopt/i);
    await openMenu(w);
    const stop = item('Stop managing')!;
    expect(document.getElementById(stop.getAttribute('aria-describedby')!)!.textContent).toBe(
      'Cha Dash stops deploying it and keeping its history. Its files and containers stay, and it shows under Running here, not managed yet.',
    );
    stop.click();
    await settle();
    expect(e.plans).toEqual([{ action: 'stack.unadopt', target: 'stack:local/media' }]);
    // The menu trigger has focus; once the stack isn't managed it goes, and focus lands on the status line.
    expect(document.activeElement?.classList.contains('skl-more')).toBe(true);
    state.detail = { ...state.detail, managed: false };
    await settle();
    await settle();
    expect(w.find('.skl-more').exists()).toBe(false);
    expect(document.activeElement?.classList.contains('skm-status')).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe('Cha Dash doesn’t manage media now. Its files and containers stay where they are.');
  });
});

describe('stack actions: Remove', () => {
  it('explains the folder and its bind-mounted data first, asks about the volumes, then one typed name', async () => {
    const { e, hs, w } = mountManage(media());
    await settle();
    // Nothing about volumes on the page itself: the choice is in Remove’s review.
    expect(w.find('input[type="checkbox"]').exists()).toBe(false);
    await openMenu(w);
    expect(document.getElementById(item('Remove')!.getAttribute('aria-describedby')!)!.textContent).toBe('Takes it down and deletes its folder /opt/stacks/media and everything in it.');
    item('Remove')!.click();
    await settle();
    expect(e.plans).toEqual([]);
    const d = dialog('skr')!;
    const text = d.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Remove takes media down, then deletes its folder /opt/stacks/media and everything in it.');
    expect(text).toContain('That includes the data its containers keep there through bind mounts: ./config, ./data, ./cache, ./db. It can’t be restored.');
    expect(text).toContain('Next, you type its name to confirm.');
    // No typed field here: the T3 confirm is the one.
    expect(d.querySelector('input:not([type="checkbox"])')).toBeNull();
    const box = d.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(d.querySelector(`label[for="${box.id}"]`)!.textContent!.trim()).toBe('Also delete its named volumes: media_data');
    expect(box.checked).toBe(false);
    expect(await axeViolations(d)).toEqual([]);
    box.click();
    await settle();
    expect(document.getElementById(box.getAttribute('aria-describedby')!)!.textContent).toBe('The data in them is deleted for good.');
    button(d, 'Continue: remove it and its volumes')!.click();
    await settle();
    expect(dialog('skr')).toBeNull();
    expect(e.plans).toEqual([{ action: 'stack.remove', target: 'stack:local/media', params: { volumes: true, confirm_volumes: 'media' } }]);
    expect(hs.ui.state.confirm?.kind).toBe('type');
  });

  it('keeps the volumes unless asked, and Cancel runs nothing and puts focus on the menu', async () => {
    const { e, w } = mountManage(media());
    await settle();
    await openMenu(w);
    item('Remove')!.click();
    await settle();
    button(dialog('skr')!, 'Cancel')!.click();
    await settle();
    expect(e.plans).toEqual([]);
    expect(document.activeElement?.classList.contains('skl-more')).toBe(true);
    await openMenu(w);
    item('Remove')!.click();
    await settle();
    button(dialog('skr')!, 'Continue: remove it')!.click();
    await settle();
    // No params: the volumes stay.
    expect(e.plans).toEqual([{ action: 'stack.remove', target: 'stack:local/media' }]);
  });

  it('names what git doesn’t hold, which no Undo brings back', async () => {
    const { w } = mountManage(media({ untracked: ['data/', 'notes.txt'] }));
    await settle();
    await openMenu(w);
    item('Remove')!.click();
    await settle();
    const text = dialog('skr')!.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Git doesn’t hold data/, notes.txt, so they are deleted for good.');
    expect(text).toContain('Undo brings back only what git holds (the compose file) and the .env files, which the node keeps for 30 days.');
  });

  it('a stack adopted in place keeps its files, and says so', async () => {
    const { w } = mountManage(media({ location: 'external', path: '/srv/media' }));
    await settle();
    await openMenu(w);
    item('Remove')!.click();
    await settle();
    expect(dialog('skr')!.textContent!.replace(/\s+/g, ' ')).toContain('Remove takes media down and Cha Dash stops managing it. Its files stay at /srv/media.');
    expect(dialog('skr')!.textContent).not.toContain('bind mounts');
  });

  it('is disabled with the node’s reason when its policy refuses it, before any typing', async () => {
    const policy = 'Removing stacks is off on local: add remove to stacks.allow in the node’s policy.yaml.';
    const { e, w } = mountManage(media(), { refuses: { 'stack.remove': policy } });
    await settle();
    await openMenu(w);
    const remove = item('Remove')!;
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(remove.getAttribute('aria-describedby')!)!.textContent).toBe(policy);
    remove.click();
    await settle();
    expect(dialog('skr')).toBeNull();
    expect(e.plans).toEqual([]);
  });

  it('reads the policy from the stack’s detail when the page passes none', async () => {
    const { w } = mountManage(media({ refuses: { 'stack.redeploy': 'Re-deploying is off on local.' } }));
    await settle();
    await openMenu(w);
    expect(item('Force re-deploy')!.getAttribute('aria-disabled')).toBe('true');
    expect(item('Force re-deploy')!.textContent).toContain('Re-deploying is off on local.');
  });
});

describe('stack actions: drift and focus', () => {
  it('disables what a drifted stack can’t run, with the reason beside it', async () => {
    const { e, w } = mountManage(media({ drift: true }));
    await settle();
    const update = w.find('button[aria-label^="Update images of media"]');
    expect(update.attributes('aria-disabled')).toBe('true');
    expect(update.attributes('disabled')).toBeUndefined();
    expect(document.getElementById(update.attributes('aria-describedby')!)!.textContent!.trim()).toBe(DRIFT_BLOCKS);
    await update.trigger('click');
    await settle();
    expect(e.plans).toEqual([]);
    // Stop still runs on a drifted stack.
    expect(w.find('button[aria-label="Stop media"]').attributes('aria-disabled')).toBeUndefined();
    await openMenu(w);
    expect(item('Force re-deploy')!.getAttribute('aria-disabled')).toBe('true');
    expect(item('Remove')!.getAttribute('aria-disabled')).toBe('true');
    expect(item('Take down')!.getAttribute('aria-disabled')).toBeNull();
    expect(await axeViolations(w.find('.skl').element)).toEqual([]);
  });

  it('keeps focus on a button that turns busy, and on the Stop/Start toggle when it flips', async () => {
    const { e, w, state } = mountManage(media({ status: 'running' }));
    await settle();
    const stop = w.find('button[aria-label="Stop media"]').element as HTMLButtonElement;
    stop.focus();
    stop.click();
    await settle();
    expect(e.plans).toEqual([{ action: 'stack.stop', target: 'stack:local/media' }]);
    state.busy = true;
    await settle();
    expect(stop.getAttribute('aria-disabled')).toBe('true');
    expect(stop.disabled).toBe(false);
    expect(document.activeElement).toBe(stop);
    // A click while busy does nothing.
    stop.click();
    await settle();
    expect(e.plans).toHaveLength(1);
    state.busy = false;
    state.detail = { ...state.detail, status: 'stopped' };
    await settle();
    // The same element, now Start, still has focus.
    expect(stop.isConnected).toBe(true);
    expect(stop.getAttribute('aria-label')).toBe('Start media');
    expect(document.activeElement).toBe(stop);
  });

  it('moves focus to the menu when the focused button goes away', async () => {
    const { w, state } = mountManage(media({ status: 'running' }));
    await settle();
    const restart = w.find('button[aria-label="Restart media"]').element as HTMLButtonElement;
    restart.focus();
    state.detail = { ...state.detail, status: 'down' };
    await settle();
    await settle();
    expect(restart.isConnected).toBe(false);
    expect(document.activeElement?.classList.contains('skl-more')).toBe(true);
  });
});
