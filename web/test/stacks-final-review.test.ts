/**
 * The Stacks review's last pass (findings 0 to 4, 10, 11, 13 and 14):
 * Save from the leave dialog waits for a save already on its way, a new
 * webhook secret never shows "Copied", the leave question still asks when
 * its dialog can't load, Option+N types ñ in a field on a Mac, UiMenu
 * gives its trigger the button look, focus stays put around Save draft and
 * the Discard confirm, every tab recovers from a stale chunk once, a draft
 * from git says so instead of "saved by git sync", and deploy on push can
 * leave a stack out.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import HookSecret from '../src/settings/HookSecret.vue';
import StacksPane from '../src/settings/StacksPane.vue';
import StackHooks from '../src/settings/StackHooks.vue';
import Toasts from '../src/components/Toasts.vue';
import UiMenu from '../src/ui/Menu.vue';
import { setDisplayTimeZone } from '../src/lib/format';
import { leaveBlocked, leavePrompt, useLeaveGuard } from '../src/lib/leave';
import { lazyLeaveDialog } from '../src/lib/leave-dialog';
import { navigate, startRouter } from '../src/lib/router';
import { page, reloadOnStaleChunks } from '../src/lib/stale';
import type { StackDetail, StackNode, Validation } from '../src/settings/stacks';
import type { HookView } from '../src/settings/sync';
import { engine } from './fake-engine';
import { fakeFetch, type Handler } from './fake-fetch';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';

startRouter();

beforeEach(() => {
  setDisplayTimeZone('UTC');
  navigate('/', { replace: true, force: true });
});
const mounted: { unmount: () => void }[] = [];
afterEach(async () => {
  for (const w of mounted.splice(0)) w.unmount();
  leavePrompt.value = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  await nextTick();
});

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
  await flushPromises();
}
const byText = (text: string, root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLElement>('button')].find((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim() === text);

const HEAD = { commit: 'a'.repeat(40), short: 'aaaaaaa', subject: 'Deploy media: recreate web', at: '2026-10-03T12:00:00Z' };
const NODES: StackNode[] = [
  {
    node: 'local',
    name: 'local',
    online: true,
    error: null,
    root: '/opt/stacks',
    stacks: [{ name: 'media', status: 'running', services: 1, running: 1, location: 'root', path: '/opt/stacks/media', protected: false, drift: false, draft: true, head: HEAD }],
    detected: [],
  },
];
const COMMITTED = 'services:\n  web:\n    image: nginx:1.27\n';
const DRAFTED = 'services:\n  web:\n    image: nginx:1.28\n';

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
    content: COMMITTED,
    env: { present: false, keys: [] },
    meta: {},
    services: [{ name: 'web', image: 'nginx:1.27', state: 'running', health: 'healthy', restarts: 0 }],
    history: [{ ...HEAD, author: 'sam', kind: 'deploy' }],
    draft: { content: DRAFTED, revision: 3, updated_at: '2026-10-03T13:00:00Z', updated_by: 'sam', source: 'web' },
    secrets: [],
    ...over,
  };
}
const VALID: Validation = { ok: true, messages: [], secrets: [], plan: { services: [], downtime_s: 0 }, diff: [] };

function open(path: string) {
  navigate(path, { replace: true, force: true });
  const hh = harness(docs(withIncidents));
  const mountIn: typeof hh.mountIn = (c, p) => {
    const w = hh.mountIn(c, p);
    mounted.push(w);
    return w;
  };
  return { ...hh, mountIn };
}

async function onStack(over: Record<string, Handler | { status: number; body?: unknown }> = {}) {
  const e = engine();
  const f = fakeFetch({
    ...e.routes,
    'GET /api/stacks': { status: 200, body: { nodes: NODES } },
    'GET /api/stacks/secrets': { status: 200, body: { secrets: [] } },
    'GET /api/stacks/hooks': { status: 200, body: { hooks: [] } },
    'GET /api/stacks/local/media': { status: 200, body: media() },
    'GET /api/stacks/local/media/sync': { status: 200, body: { sync: null } },
    'POST /api/stacks/local/media/validate': { status: 200, body: VALID },
    ...over,
  });
  const hh = open('/settings/stacks/local/media');
  const w = hh.mountIn(StacksPane);
  await settle();
  await settle();
  return { f, h: hh, w };
}

const saved = (content: string, revision: number) => ({
  status: 200,
  body: { draft: { content, revision, updated_at: '2026-10-03T14:00:00Z', updated_by: 'owner', source: 'web' } },
});

describe('finding 0: Save from the leave dialog while Save draft is on its way', () => {
  it('waits for the running save instead of sending the old revision again, then leaves', async () => {
    let release!: () => void;
    let revision = 3;
    const puts: unknown[] = [];
    const { w } = await onStack({
      'PUT /api/stacks/local/media': async (b) => {
        puts.push(b);
        const body = b as { content: string; revision: number };
        if (body.revision !== revision) return { status: 409, body: { error: { code: 'conflict', message: 'Someone saved first.' }, revision } };
        if (puts.length === 1) await new Promise<void>((r) => (release = r));
        revision++;
        return saved(body.content, revision);
      },
    });
    await w.find('textarea').setValue(DRAFTED + '# mine\n');
    byText('Save draft')!.click();
    await settle();
    expect(puts).toHaveLength(1);
    // Esc / the × / Back before the answer: the leave dialog's Save.
    navigate('/settings/updates');
    await settle();
    expect(leavePrompt.value?.canSave).toBe(true);
    const answered = leavePrompt.value!.answer('save');
    await settle();
    expect(puts).toHaveLength(1);
    release();
    await answered;
    await settle();
    // Nothing changed since the first save: no second PUT, no conflict, and the way out goes on.
    expect(puts).toEqual([{ content: DRAFTED + '# mine\n', revision: 3 }]);
    expect(w.find('.sk-conflict').exists()).toBe(false);
    expect(location.pathname).toBe('/settings/updates');
  });

  it('saves again with the new revision when the text changed while the first save ran', async () => {
    let release!: () => void;
    let revision = 3;
    const puts: { content: string; revision: number }[] = [];
    const { w } = await onStack({
      'PUT /api/stacks/local/media': async (b) => {
        const body = b as { content: string; revision: number };
        puts.push(body);
        if (body.revision !== revision) return { status: 409, body: { error: { code: 'conflict', message: 'Someone saved first.' }, revision } };
        if (puts.length === 1) await new Promise<void>((r) => (release = r));
        revision++;
        return saved(body.content, revision);
      },
    });
    await w.find('textarea').setValue(DRAFTED + '# one\n');
    byText('Save draft')!.click();
    await settle();
    await w.find('textarea').setValue(DRAFTED + '# two\n');
    navigate('/settings/updates');
    await settle();
    const answered = leavePrompt.value!.answer('save');
    await settle();
    release();
    await answered;
    await settle();
    expect(puts.map((p) => p.revision)).toEqual([3, 4]);
    expect(puts[1]!.content).toBe(DRAFTED + '# two\n');
    expect(location.pathname).toBe('/settings/updates');
  });
});

describe('finding 10: focus around Save draft and the Discard confirm', () => {
  it('Save draft keeps focus after a save; the confirm takes focus and gives it back', async () => {
    const { w } = await onStack({
      'PUT /api/stacks/local/media': (b) => saved((b as { content: string }).content, 4),
      'DELETE /api/stacks/local/media/draft': { status: 204 },
    });
    await w.find('textarea').setValue(DRAFTED + '# x\n');
    const save = byText('Save draft')!;
    save.focus();
    save.click();
    await settle();
    // Still in place, aria-disabled rather than disabled, and focused.
    const after = byText('Save draft')!;
    expect(after.hasAttribute('disabled')).toBe(false);
    expect(after.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(after);

    byText('Discard draft')!.click();
    await settle();
    expect(document.activeElement).toBe(byText('Keep it'));
    byText('Keep it')!.click();
    await settle();
    expect(document.activeElement).toBe(byText('Discard draft'));

    byText('Discard draft')!.click();
    await settle();
    const confirm = document.querySelector('.st-confirm')!;
    const danger = [...confirm.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Discard draft')!;
    expect(danger.hasAttribute('disabled')).toBe(false);
    danger.click();
    await settle();
    expect(document.querySelector('.st-confirm')).toBeNull();
    expect(document.activeElement).toBe(byText('Save draft'));
  });
});

describe('finding 13: a draft from git says where it came from', () => {
  it('shows the commit, not "saved by"', async () => {
    const { w } = await onStack({
      'GET /api/stacks/local/media': {
        status: 200,
        body: media({ draft: { content: DRAFTED, revision: 3, updated_at: '2026-10-03T13:00:00Z', updated_by: 'Follow git', source: 'git:' + 'b'.repeat(40) } }),
      },
    });
    const meta = w.find('.sk-ed-head .st-meta').text().replace(/\s+/g, ' ');
    expect(meta).toContain('draft · revision 3 · From git, commit bbbbbbb');
    expect(meta).not.toContain('saved by');
    expect(meta).not.toMatch(/git sync/);
  });
});

describe('finding 1: a new webhook secret is never already "Copied"', () => {
  it('resets Copied when the secret it shows changes', async () => {
    document.execCommand = vi.fn(() => true);
    const hook = (id: string): HookView => ({
      id,
      url: 'https://git.lab.example/ops/stacks',
      branch: 'main',
      sender: 'github',
      path: `/api/hooks/${id}`,
      created_at: '2026-10-03T12:00:00Z',
      created_by: null,
      last_used_at: null,
      failures: 0,
      syncs: [],
    });
    const shown = ref({ hook: hook('whk_1'), secret: 'FAKE-secret-0001' });
    const Host = defineComponent({ setup: () => () => h(HookSecret, { hook: shown.value.hook, secret: shown.value.secret, headingId: 'hs' }) });
    const hh = open('/settings/stacks/hooks');
    const w = hh.mountIn(Host);
    await settle();
    await w.findAll('button').find((b) => b.text() === 'Copy secret')!.trigger('click');
    await settle();
    expect(w.text()).toContain('Copied');
    expect(w.find('.sr[aria-live]').text()).toBe('Copied to the clipboard.');

    shown.value = { hook: hook('whk_1'), secret: 'FAKE-secret-0002' };
    await settle();
    expect(w.findAll('button').map((b) => b.text())).toContain('Copy secret');
    expect(w.find('.sr[aria-live]').text()).toBe('');

    await w.findAll('button').find((b) => b.text() === 'Copy URL')!.trigger('click');
    await settle();
    shown.value = { hook: hook('whk_2'), secret: 'FAKE-secret-0003' };
    await settle();
    expect(w.findAll('button').map((b) => b.text())).toEqual(expect.arrayContaining(['Copy URL', 'Copy secret']));
  });
});

describe('finding 2: the leave question when its dialog can’t load', () => {
  const dirty = ref(false);
  const Editor = defineComponent({
    setup() {
      useLeaveGuard({ when: () => dirty.value, what: () => 'media' });
      return () => h('textarea', { 'aria-label': 'compose.yaml' });
    },
  });

  it('asks with the browser’s confirm, and Back and navigate still answer', async () => {
    const Broken = lazyLeaveDialog(() => Promise.reject(new Error('Failed to fetch dynamically imported module')));
    const Shell = defineComponent({ setup: () => () => [h(Editor), leavePrompt.value ? h(Broken) : null] });
    const w = mount(Shell, { attachTo: document.body });
    mounted.push(w);
    dirty.value = true;
    navigate('/settings/stacks/local/media', { replace: true, force: true });

    const ask = vi.fn(() => false);
    vi.stubGlobal('confirm', ask);
    navigate('/settings/updates');
    await settle();
    expect(ask).toHaveBeenCalledWith('media has unsaved edits. Leave without saving them?');
    expect(leavePrompt.value).toBeNull();
    expect(location.pathname).toBe('/settings/stacks/local/media');

    // A second way out asks again, rather than being refused in silence.
    ask.mockReturnValue(true);
    navigate('/settings/updates');
    await settle();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(location.pathname).toBe('/settings/updates');
    expect(leaveBlocked()).toBe(true);
    dirty.value = false;
    expect(leaveBlocked()).toBe(false);
  });
});

describe('finding 3: Option+N in a text field on a Mac', () => {
  async function withToast(platform: string) {
    vi.stubGlobal('navigator', { ...navigator, platform, userAgent: navigator.userAgent });
    const hh = open('/');
    const w = hh.mountIn(defineComponent({ setup: () => () => [h('textarea', { id: 'field', 'aria-label': 'notes' }), h(Toasts)] }));
    hh.ui.toast('Deleted.', 'ok', 10_000, { label: 'Undo', run: () => undefined });
    await settle();
    return w;
  }
  const optionN = (el: Element) => {
    const e = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyN', altKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };

  it('leaves the field alone on a Mac, so ñ can be typed', async () => {
    await withToast('MacIntel');
    const field = document.getElementById('field')!;
    field.focus();
    const e = optionN(field);
    expect(e.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(field);
    // Outside a field it still reaches the toast's button.
    (document.activeElement as HTMLElement).blur();
    const e2 = new KeyboardEvent('keydown', { key: '˜', code: 'KeyN', altKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e2);
    expect(e2.defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe('Undo');
  });

  it('elsewhere Alt+N still reaches the button from a field', async () => {
    await withToast('Win32');
    const field = document.getElementById('field')!;
    field.focus();
    const e = new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', altKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe('Undo');
  });
});

describe('finding 4: UiMenu gives its trigger the button look', () => {
  it('variant and size put UiButton’s classes on the trigger, beside its own class', () => {
    const w = mount(UiMenu, { props: { label: 'More actions', variant: 'ghost', size: 'sm' }, attrs: { class: 'skl-more' }, attachTo: document.body });
    mounted.push(w);
    expect(w.find('button').classes()).toEqual(expect.arrayContaining(['btn', 'ghost', 'sm', 'skl-more']));
    const plain = mount(UiMenu, { props: { label: 'Tile' }, attrs: { class: 'tile-cog' }, attachTo: document.body });
    mounted.push(plain);
    expect(plain.find('button').classes()).toEqual(['tile-cog']);
  });
});

describe('finding 11: every tab recovers from a stale chunk', () => {
  it('main.ts arms the reload at start', () => {
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toMatch(/import \{ reloadOnStaleChunks \} from '\.\/lib\/stale';/);
    expect(main).toMatch(/^reloadOnStaleChunks\(\);$/m);
  });

  it('reloads once, and not again within a minute, so a missing chunk can’t loop', () => {
    sessionStorage.clear();
    const reload = vi.spyOn(page, 'reload').mockImplementation(() => undefined);
    let now = 1_000_000;
    const first = new EventTarget();
    reloadOnStaleChunks(first as unknown as Window, () => now);
    const e = new Event('vite:preloadError', { cancelable: true });
    first.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // The reloaded page (a new target) hits the same missing chunk at once: the error shows.
    now += 5_000;
    const second = new EventTarget();
    reloadOnStaleChunks(second as unknown as Window, () => now);
    const e2 = new Event('vite:preloadError', { cancelable: true });
    second.dispatchEvent(e2);
    expect(e2.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // Much later, after another update: it reloads again.
    now += 120_000;
    const third = new EventTarget();
    reloadOnStaleChunks(third as unknown as Window, () => now);
    third.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe('finding 14: deploy on push can leave a stack out', () => {
  it('unticking a stack sends only the others', async () => {
    const follow = (stack: string) => ({
      id: `syn_${stack}`,
      node: 'local',
      stack,
      url: 'https://git.lab.example/ops/stacks.git',
      branch: 'main',
      path: `${stack}/compose.yaml`,
      mode: 'ask',
      state: 'active',
      owner: { id: 'u1', name: 'owner' },
    });
    const nodes = [{ ...NODES[0]!, stacks: ['media', 'books'].map((name) => ({ ...NODES[0]!.stacks[0]!, name })) }];
    const f = fakeFetch({
      ...engine().routes,
      'GET /api/stacks': { status: 200, body: { nodes } },
      'GET /api/stacks/hooks': { status: 200, body: { hooks: [] } },
      'GET /api/stacks/local/media/sync': { status: 200, body: { sync: follow('media') } },
      'GET /api/stacks/local/books/sync': { status: 200, body: { sync: follow('books') } },
      'POST /api/stacks/hooks': (b) => ({
        status: 201,
        body: {
          hook: { id: 'whk_1', url: 'https://git.lab.example/ops/stacks', branch: 'main', sender: 'github', path: '/api/hooks/whk_1', created_at: '', created_by: null, last_used_at: null, failures: 0, syncs: [] },
          secret: 'FAKE-hook-secret-0002',
          switched: ((b as { only?: unknown[] }).only ?? []).length,
          not_switched: [],
        },
      }),
    });
    const hh = open('/settings/stacks');
    hh.ui.withStepUp = (async (_why: string, fn: () => Promise<unknown>) => fn()) as typeof hh.ui.withStepUp;
    const w = hh.mountIn(StackHooks);
    await settle();
    await w.findAll('button').find((b) => b.text().startsWith('New webhook'))!.trigger('click');
    await settle();
    await w.find('input[type="url"]').setValue('https://git.lab.example/ops/stacks/');
    await settle();
    await w.find('input[type="checkbox"]').setValue(true);
    await settle();
    const picks = w.findAll('.skh-would input[type="checkbox"]');
    expect(picks.map((c) => (c.element as HTMLInputElement).labels?.[0]?.textContent?.trim())).toEqual(['books on local (draft and ask)', 'media on local (draft and ask)']);
    await picks[0]!.setValue(false);
    await settle();
    await w.find('form').trigger('submit');
    await settle();
    expect((f.last('POST', '/api/stacks/hooks')!.body as { only: unknown }).only).toEqual([{ node: 'local', stack: 'media' }]);
    expect(hh.ui.state.toasts.at(-1)!.text).toBe('media on local now deploys on push.');
  });
});
