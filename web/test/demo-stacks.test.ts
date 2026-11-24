/**
 * Settings → Stacks on the Demo Home, read from what the hub's real stacks
 * API answers there (internal/demo/testdata/stacks, written by
 * `go test ./internal/demo -run TestStackFixtures -update-stacks`): the
 * list with its note, the stack page with media's draft and its unset
 * secret, Karakeep's history, the hub's own stack, the secrets with who
 * uses them, and the home's webhook. Every stacks call the pages make has
 * a fixture, and nothing is an alert.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import StacksPane from '../src/settings/StacksPane.vue';
import { ago, setDisplayTimeZone } from '../src/lib/format';
import { navigate } from '../src/lib/router';
import listRaw from '../../internal/demo/testdata/stacks/list.json?raw';
import mediaRaw from '../../internal/demo/testdata/stacks/media.json?raw';
import mediaValidateRaw from '../../internal/demo/testdata/stacks/media-validate.json?raw';
import noSyncRaw from '../../internal/demo/testdata/stacks/media-sync.json?raw';
import karakeepRaw from '../../internal/demo/testdata/stacks/karakeep.json?raw';
import karakeepValidateRaw from '../../internal/demo/testdata/stacks/karakeep-validate.json?raw';
import chadashRaw from '../../internal/demo/testdata/stacks/chadash.json?raw';
import chadashValidateRaw from '../../internal/demo/testdata/stacks/chadash-validate.json?raw';
import secretsRaw from '../../internal/demo/testdata/stacks/secrets.json?raw';
import hooksRaw from '../../internal/demo/testdata/stacks/hooks.json?raw';
import syncsRaw from '../../internal/demo/testdata/stacks/syncs.json?raw';
import { axeViolations } from './axe';
import { engine } from './fake-engine';
import { fakeFetch } from './fake-fetch';
import { fakeLogStreams } from './fake-logstream';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';

const json = (raw: string) => ({ status: 200, body: JSON.parse(raw) as unknown });

/** The Demo Home's answers, by route. */
const FIXTURES = {
  'GET /api/stacks': json(listRaw),
  'GET /api/stacks/secrets': json(secretsRaw),
  'GET /api/stacks/hooks': json(hooksRaw),
  'GET /api/stacks/syncs': json(syncsRaw),
  'GET /api/stacks/magpie/media': json(mediaRaw),
  'GET /api/stacks/magpie/media/sync': json(noSyncRaw),
  'POST /api/stacks/magpie/media/validate': json(mediaValidateRaw),
  'GET /api/stacks/rook/karakeep': json(karakeepRaw),
  'GET /api/stacks/rook/karakeep/sync': json(noSyncRaw),
  'POST /api/stacks/rook/karakeep/validate': json(karakeepValidateRaw),
  'GET /api/stacks/rook/chadash': json(chadashRaw),
  'GET /api/stacks/rook/chadash/sync': json(noSyncRaw),
  'POST /api/stacks/rook/chadash/validate': json(chadashValidateRaw),
};

beforeEach(() => {
  setDisplayTimeZone('UTC');
  navigate('/', { replace: true, force: true });
});
const mounted: { unmount: () => void }[] = [];
afterEach(async () => {
  for (const w of mounted.splice(0)) w.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  await nextTick();
});

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
}

async function open(path: string) {
  const e = engine();
  const f = fakeFetch({ ...e.routes, ...FIXTURES });
  fakeLogStreams();
  navigate(path, { replace: true, force: true });
  const h = harness(docs(withIncidents), { demo: true });
  const w = h.mountIn(StacksPane);
  mounted.push(w);
  await settle();
  await settle();
  // Every stacks call has its fixture (the logs stream aside).
  const missing = f.calls.filter((c) => c.path.startsWith('/api/stacks') && !c.path.includes('/logs') && !(`${c.method} ${c.path.split('?')[0]}` in FIXTURES));
  expect(missing).toEqual([]);
  return { f, w };
}

const text = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

describe('Settings → Stacks on the Demo Home', () => {
  it('lists rook and magpie with their stacks, says they are simulated, and raises no alert', async () => {
    const { w } = await open('/settings/stacks');
    expect(w.find('[role="alert"]').exists()).toBe(false);
    expect(text(w.find('.sk-demo').text())).toContain('rook and magpie are simulated nodes');
    expect(w.text()).not.toContain('doesn’t serve stacks');

    const nodes = w.findAll('.sk-node');
    expect(nodes.map((n) => n.find('h4').text())).toEqual(['magpie', 'rook']);
    const rows = (i: number) => nodes[i]!.findAll('li.sk-item').map((li) => text(li.find('.t').text()));
    expect(rows(0)).toEqual(['mealie', 'media draft']);
    expect(rows(1).map((r) => r.split(' ')[0])).toEqual(['chadash', 'karakeep', 'linkding', 'paperless']);
    expect(rows(1)[3]).toContain('edited outside Cha Dash');
    expect(nodes[1]!.text()).toContain('Deploy karakeep: recreate web · by alex via web');
    // "ago" counts on the hub's clock (the Demo Home's 14:05), not the browser's.
    const kk = nodes[1]!.findAll('li.sk-item').at(1)!;
    expect(text(kk.text())).toContain(`by alex via web · ${ago('2026-10-03T09:02:00Z', Date.parse('2026-10-03T14:05:00Z'))}`);
    expect(text(kk.text())).toContain('5h ago');

    // Running projects to adopt: Immich on magpie, Homepage and Nextcloud on rook.
    expect(w.findAll('button').filter((b) => text(b.text()).startsWith('Adopt')).map((b) => b.attributes('aria-label'))).toEqual([
      'Adopt immich where it is',
      'Adopt homepage where it is',
      'Adopt nextcloud where it is',
    ]);

    // The secrets: radarr_api_key isn't set yet and media uses it; the
    // leftover WireGuard key nobody uses. And the home's webhook.
    expect(w.text()).toContain('radarr_api_key');
    expect(w.text()).toContain('gluetun_wireguard_key');
    expect(w.text()).toContain('git.home.example/family/stacks');
    expect(await axeViolations()).toEqual([]);
  });

  it('opens media with alex’s draft: the unset secret is a warning, and the plan creates Recyclarr', async () => {
    const { w } = await open('/settings/stacks/magpie/media');
    expect(w.find('[role="alert"]').exists()).toBe(false);
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toContain('recyclarr:');
    expect(w.text()).toContain('radarr_api_key');
    expect(w.text()).toContain('Deploy needs it');
    expect(w.text()).toContain('recyclarr');
    expect(await axeViolations()).toEqual([]);
  });

  it('shows Karakeep’s update to 0.31.0 at the head of its history', async () => {
    const { w } = await open('/settings/stacks/rook/karakeep');
    expect(w.find('[role="alert"]').exists()).toBe(false);
    expect(w.text()).not.toContain('not found');
    expect(w.text()).toContain('karakeep:0.31.0');
    expect(w.text()).toContain('Deploy karakeep: recreate web');
    expect(w.findAll('button').filter((b) => text(b.text()).startsWith('Roll back to this'))).toHaveLength(2);
  });

  it('shows the hub’s own stack as view-only', async () => {
    const { w } = await open('/settings/stacks/rook/chadash');
    expect(w.find('[role="alert"]').exists()).toBe(false);
    expect(w.text()).not.toContain('not found');
    expect(w.text()).toContain("This is Cha Dash's own stack");
  });
});
