/**
 * Follow git and deploy webhooks, after the Stacks UX review: the stack's
 * section offers its webhook with the remote and branch filled in; Test
 * speaks only for what it tested; taking over another admin's follow says
 * so first; a new webhook names the stacks it reaches, warns when it reaches
 * none, and lists which stacks deploy on push would switch; one name for
 * the feature; webhook rows that fit a phone. The hub is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import StackSync from '../src/settings/StackSync.vue';
import StackHooks from '../src/settings/StackHooks.vue';
import { setDisplayTimeZone } from '../src/lib/format';
import { navigate, route } from '../src/lib/router';
import { andList, checkResult, followsOf, normalizeRemote, type Follow, type HookView, type SyncView } from '../src/settings/sync';
import { axeViolations } from './axe';
import { refuse } from './fake-engine';
import { fakeFetch } from './fake-fetch';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';

beforeEach(() => {
  setDisplayTimeZone('UTC');
  navigate('/', { replace: true });
});
const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const w of mounted.splice(0)) w.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
}

function open(path = '/settings/stacks') {
  navigate(path, { replace: true });
  const h = harness(docs(withIncidents));
  const mountIn: typeof h.mountIn = (c, p) => {
    const w = h.mountIn(c, p);
    mounted.push(w);
    return w;
  };
  return { ...h, mountIn };
}

const URL_ = 'https://git.lab.example/ops/stacks.git';
const SYNC_PATH = '/api/stacks/local/media/sync';

function synced(over: Partial<SyncView> = {}): SyncView {
  return {
    id: 'syn_abc',
    node: 'local',
    stack: 'media',
    url: URL_,
    branch: 'main',
    path: 'media/compose.yaml',
    auth: { kind: 'none', username: '', secret_set: false },
    host_key: null,
    mode: 'ask',
    poll_seconds: 300,
    secrets_allow: [],
    owner: { id: 'u1', username: 'owner' },
    state: 'active',
    state_reason: '',
    last_seen_sha: '1'.repeat(40),
    last_deployed_sha: '2'.repeat(40),
    rejected_sha: '',
    last_error: '',
    running: false,
    hook: null,
    created_at: '2026-10-28T12:00:00Z',
    updated_at: '2026-10-29T12:00:00Z',
    ...over,
  };
}

function hook(over: Partial<HookView> = {}): HookView {
  return {
    id: 'whk_1',
    url: 'https://git.lab.example/ops/stacks',
    branch: 'main',
    sender: 'github',
    path: '/api/hooks/whk_1',
    created_at: '2026-10-28T12:00:00Z',
    created_by: 'owner',
    last_used_at: null,
    failures: 0,
    syncs: [],
    ...over,
  };
}

const button = (w: { findAll: (s: string) => { text: () => string; trigger: (e: string) => Promise<void> }[] }, text: string) => w.findAll('button').find((b) => b.text() === text);

async function stepUpWhenAsked(h: ReturnType<typeof open>): Promise<string> {
  for (let i = 0; i < 20 && !h.ui.state.stepUp; i++) await settle();
  expect(h.ui.state.stepUp).toBeDefined();
  const reason = h.ui.state.stepUp!.reason;
  h.ui.stepUpDone(true);
  await settle();
  return reason;
}

/** Words a person reads: text and accessible names, not class names or ids. */
function visibleWords(root: Element): string {
  const names = [...root.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label'));
  return [root.textContent ?? '', ...names].join(' ');
}

describe('normalizeRemote matches the hub’s normalizeURL', () => {
  it('drops .git, a trailing /, the default port, a user and the case of the scheme and host', () => {
    for (const u of [
      'https://git.lab.example/ops/stacks',
      'https://git.lab.example/ops/stacks.git',
      'https://git.lab.example/ops/stacks/',
      'https://git.lab.example/ops/stacks.git/',
      'HTTPS://Git.Lab.Example:443/ops/stacks',
      ' https://git.lab.example/ops/stacks.git ',
    ])
      expect(normalizeRemote(u), u).toBe('https://git.lab.example/ops/stacks');
    const cases: Record<string, string> = {
      'ssh://git.lab.example:22/ops/stacks.git': 'ssh://git.lab.example/ops/stacks',
      'ssh://git.lab.example:2222/ops/stacks.git': 'ssh://git.lab.example:2222/ops/stacks',
      'http://git.lab.example:80/x': 'http://git.lab.example/x',
      'http://git.lab.example:8080/x': 'http://git.lab.example:8080/x',
      'https://[fd00::5]:443/x.git': 'https://[fd00::5]/x',
      'https://[fd00::5]:8443/x.git': 'https://[fd00::5]:8443/x',
      'https://git.lab.example/Ops/Stacks': 'https://git.lab.example/Ops/Stacks',
    };
    for (const [i, want] of Object.entries(cases)) expect(normalizeRemote(i), i).toBe(want);
    expect(normalizeRemote('https://git.lab.example/ops/stacks')).not.toBe(normalizeRemote('https://git.lab.example/ops/other'));
  });

  it('finds the follows on a remote and branch, and joins names in plain words', () => {
    const f = (stack: string, url: string, branch = 'main') => ({ ...synced({ stack, url, branch }), node_name: 'jupiter' }) as Follow;
    const all = [f('media', URL_), f('books', 'https://git.lab.example/ops/stacks/'), f('dns', URL_, 'dev'), f('other', 'https://git.lab.example/ops/other')];
    expect(followsOf(all, 'HTTPS://git.lab.example/ops/stacks', 'main').map((y) => y.stack)).toEqual(['media', 'books']);
    expect(andList([])).toBe('');
    expect(andList(['a'])).toBe('a');
    expect(andList(['a', 'b'])).toBe('a and b');
    expect(andList(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('checkResult reads old and new check answers', () => {
  it('keeps the old shape, and reads the branch and the compose file when the hub sends them', () => {
    expect(checkResult({ sha: 'a'.repeat(40), host_key: null })).toEqual({ sha: 'a'.repeat(40), host_key: null, branch: null, file: null });
    expect(checkResult({ sha: 'a', branch: 'main', path: 'media/compose.yaml', path_found: true }).file).toEqual({ path: 'media/compose.yaml', found: true });
    expect(checkResult({ sha: 'a', file: { path: 'm/c.yaml', exists: false } }).file).toEqual({ path: 'm/c.yaml', found: false });
    expect(checkResult({ sha: 'a', branch: 'dev' }).branch).toBe('dev');
    // The hub's answer: path is there only when the file was found.
    expect(checkResult({ sha: 'a', branch: 'main', host_key: null, path: 'media/compose.yaml' })).toEqual({ sha: 'a', host_key: null, branch: 'main', file: { path: 'media/compose.yaml', found: true } });
    expect(checkResult({ sha: 'a', branch: 'main', host_key: null }).file).toBeNull();
    expect(checkResult(null)).toEqual({ sha: '', host_key: null, branch: null, file: null });
  });
});

describe('Follow git: Test speaks only for what it tested (#26)', () => {
  async function form(check: () => { status: number; body?: unknown }) {
    const f = fakeFetch({ [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: null } }, [`POST ${SYNC_PATH}/check`]: check });
    const h = open();
    const w = h.mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    await button(w, 'Follow git')!.trigger('click');
    await settle();
    await w.find('input[type="url"]').setValue(URL_);
    await settle();
    return { f, h, w };
  }
  const branchInput = (w: Awaited<ReturnType<typeof form>>['w']) => w.findAll('input[type="text"]').find((i) => (i.element as HTMLInputElement).value === 'main')!;

  it('names the branch it tested, and clears when the remote, branch or sign-in changes', async () => {
    const { w } = await form(() => ({ status: 200, body: { sha: 'f'.repeat(40), host_key: null } }));
    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(w.find('.sy-tested').text()).toBe('Reached it. main is at fffffff.');

    // A new branch: the old answer would speak for it, so it goes.
    await branchInput(w).setValue('mian');
    await settle();
    expect(w.find('.sy-tested').exists()).toBe(false);

    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(w.find('.sy-tested').text()).toBe('Reached it. mian is at fffffff.');
    await w.find('input[type="url"]').setValue('https://git.lab.example/ops/other.git');
    await settle();
    expect(w.find('.sy-tested').exists()).toBe(false);

    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(w.find('.sy-tested').exists()).toBe(true);
    await w.find('input[value="https"]').setValue(true);
    await settle();
    expect(w.find('.sy-tested').exists()).toBe(false);
  });

  it('clears a failed test’s error once the remote changes', async () => {
    const { w } = await form(() => refuse(404, 'not_found', 'The remote has no branch main.'));
    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(w.find('[role="alert"]').text()).toContain('The remote has no branch main.');
    await w.find('input[type="url"]').setValue('https://git.lab.example/ops/stacks2.git');
    await settle();
    expect(w.text()).not.toContain('The remote has no branch main.');
  });

  it('says only “Reached the remote” when the hub names no commit', async () => {
    const { w } = await form(() => ({ status: 200, body: { host_key: null } }));
    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(w.find('.sy-tested').text()).toBe('Reached the remote.');
  });

  it('sends the path, says the compose file is on the branch, and says why when it isn’t', async () => {
    let found = true;
    const { f, w } = await form(() =>
      found
        ? { status: 200, body: { sha: 'c'.repeat(40), branch: 'main', host_key: null, path: 'media/compose.yaml' } }
        : refuse(404, 'no_file', 'main has no media/compose.yaml at ccccccc.'),
    );
    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(f.last('POST', `${SYNC_PATH}/check`)!.body).toEqual({ url: URL_, branch: 'main', path: 'media/compose.yaml', auth: { kind: 'none' } });
    expect(w.find('.sy-tested').text()).toBe('Reached it. media/compose.yaml is on main at ccccccc.');
    found = false;
    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(w.find('.sy-tested').exists()).toBe(false);
    expect(w.find('[role="alert"]').text()).toBe('main has no media/compose.yaml at ccccccc.');
    expect(await axeViolations()).toEqual([]);
  });

  it('warns when a hub answers that the file isn’t there without failing', async () => {
    const { w } = await form(() => ({ status: 200, body: { sha: 'c'.repeat(40), host_key: null, branch: 'main', path: 'media/compose.yaml', path_found: false } }));
    await button(w, 'Test')!.trigger('click');
    await settle();
    expect(w.text()).toContain('main has no media/compose.yaml. Check the path.');
  });
});

describe('Follow git: taking over another admin’s follow (#27)', () => {
  it('says saving makes you the owner, names the takeover in the step-up, and says it deploys as you after', async () => {
    let puts = 0;
    fakeFetch({
      [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: synced({ owner: { id: 'u2', username: 'sam' } }) } },
      [`PUT ${SYNC_PATH}`]: () => (++puts === 1 ? refuse(403, 'step_up_required', 'Confirm it’s you first.') : { status: 200, body: { sync: synced() } }),
    });
    const h = open();
    const w = h.mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    await button(w, 'Change')!.trigger('click');
    await settle();
    expect(w.find('.sy-takeover').text()).toBe('Saving makes you its owner: media will deploy as you, not as sam.');
    expect(await axeViolations()).toEqual([]);
    await w.find('form').trigger('submit');
    expect(await stepUpWhenAsked(h)).toBe('Change what media follows and take over media’s git follow from sam');
    expect(h.ui.state.toasts.at(-1)!.text).toBe('Saved. media now deploys as you.');
  });

  it('says resuming makes you the owner, and the step-up says so', async () => {
    let resumes = 0;
    fakeFetch({
      [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: synced({ state: 'paused', state_reason: 'Paused after three failed checks.', owner: { id: 'u2', username: 'sam' } }) } },
      [`POST ${SYNC_PATH}/resume`]: () => (++resumes === 1 ? refuse(403, 'step_up_required', 'Confirm it’s you first.') : { status: 200, body: { sync: synced() } }),
    });
    const h = open();
    const w = h.mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    expect(w.find('.sy-takeover').text()).toBe('Resuming makes you its owner: media will deploy as you, not as sam.');
    await button(w, 'Resume')!.trigger('click');
    expect(await stepUpWhenAsked(h)).toBe('Resume media following git and take over media’s git follow from sam');
    expect(h.ui.state.toasts.at(-1)!.text).toBe('media follows main again, and deploys as you.');
  });

  it('says nothing of owners for your own follow, or one whose owner is gone says it deploys as you', async () => {
    fakeFetch({ [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: synced({ state: 'held' }) } } });
    const w = open().mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    expect(w.find('.sy-takeover').exists()).toBe(false);

    document.body.innerHTML = '';
    fakeFetch({ [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: synced({ state: 'held', owner: null }) } } });
    const w2 = open().mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    expect(w2.find('.sy-takeover').text()).toBe('Resuming makes you its owner: media will deploy as you.');
  });
});

describe('Follow git: its webhook, without typing the remote twice (#24)', () => {
  it('offers a webhook when there is none, makes it for this remote and branch, and shows the secret once', async () => {
    let made = false;
    const f = fakeFetch({
      [`GET ${SYNC_PATH}`]: () => ({ status: 200, body: { sync: synced(made ? { hook: { id: 'whk_1', path: '/api/hooks/whk_1', sender: 'gitea', last_used_at: null } } : {}) } }),
      'POST /api/stacks/hooks': () => {
        made = true;
        return { status: 201, body: { hook: hook({ sender: 'gitea', syncs: [{ node: 'local', node_name: 'jupiter', stack: 'media', mode: 'ask', state: 'active' }] }), secret: 'FAKE-hook-secret-4242', switched: 0, not_switched: [] } };
      },
    });
    const h = open();
    const w = h.mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    expect(w.find('.sy-hook').text()).toContain('Pushes are noticed only at the next check, every 5 minutes. A webhook for main makes media follow a push at once.');
    expect(await axeViolations()).toEqual([]);
    await w.find('.sy-hook select').setValue('gitea');
    await button(w, 'Make a webhook for main')!.trigger('click');
    await settle();
    expect(f.last('POST', '/api/stacks/hooks')!.body).toEqual({ url: URL_, branch: 'main', sender: 'gitea' });
    const fresh = w.find('.skh-fresh');
    expect(fresh.exists()).toBe(true);
    expect((fresh.findAll('input').at(1)!.element as HTMLInputElement).value).toBe('FAKE-hook-secret-4242');
    expect(fresh.text()).toContain('A push to main makes media on jupiter check at once.');
    expect(fresh.text()).toContain('Gitea');
    expect(document.activeElement?.tagName).toBe('H4');
    expect(await axeViolations()).toEqual([]);
    // The facts show the webhook now; the offer is gone.
    expect(w.find('.sy-facts').text()).toContain('Gitea webhook');
    await button(w, 'I’ve saved it')!.trigger('click');
    await settle();
    expect(w.find('.skh-fresh').exists()).toBe(false);
    expect(w.find('.sy-hook').exists()).toBe(false);
    expect(document.body.innerHTML).not.toContain('FAKE-hook-secret-4242');
  });

  it('offers it as soon as a stack starts following, and says why a webhook wasn’t made', async () => {
    fakeFetch({
      [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: null } },
      [`PUT ${SYNC_PATH}`]: { status: 201, body: { sync: synced() } },
      'POST /api/stacks/hooks': refuse(409, 'exists', 'A webhook for main already exists.'),
    });
    const h = open();
    const w = h.mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    expect(w.find('.sy-hook').exists()).toBe(false);
    await button(w, 'Follow git')!.trigger('click');
    await settle();
    await w.find('input[type="url"]').setValue(URL_);
    await w.find('form').trigger('submit');
    await settle();
    expect(w.find('.sy-hook').exists()).toBe(true);
    await button(w, 'Make a webhook for main')!.trigger('click');
    await settle();
    expect(w.find('.sy-hook [role="alert"]').text()).toBe('A webhook for main already exists.');
  });

  it('offers nothing while it already has a webhook', async () => {
    fakeFetch({ [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: synced({ hook: { id: 'whk_1', path: '/api/hooks/whk_1', sender: 'github', last_used_at: null } }) } } });
    const w = open().mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    expect(w.find('.sy-hook').exists()).toBe(false);
  });
});

/** Three stacks on jupiter follow the remote; dns follows another branch. */
function followRoutes(over: Record<string, Partial<SyncView> | null> = {}) {
  const base: Record<string, Partial<SyncView> | null> = {
    media: { stack: 'media' },
    books: { stack: 'books', owner: { id: 'u2', username: 'sam' } },
    proxy: { stack: 'proxy', mode: 'deploy' },
    dns: { stack: 'dns', branch: 'dev' },
    plain: null,
    ...over,
  };
  const routes: Record<string, { status: number; body?: unknown }> = {
    'GET /api/stacks': {
      status: 200,
      body: {
        nodes: [
          { node: 'local', name: 'jupiter', online: true, error: null, root: '/opt/stacks', stacks: Object.keys(base).map((name) => ({ name })), detected: [] },
          { node: 'n_off', name: 'saturn', online: false, error: { code: 'offline', message: 'offline' }, root: '', stacks: [], detected: [] },
        ],
      },
    },
  };
  for (const [stack, y] of Object.entries(base)) routes[`GET /api/stacks/local/${stack}/sync`] = { status: 200, body: { sync: y ? synced(y) : null } };
  return routes;
}

describe('Deploy webhooks: what a new webhook reaches (#30, #58)', () => {
  async function newHook(routes: Record<string, unknown>) {
    const f = fakeFetch({ 'GET /api/stacks/hooks': { status: 200, body: { hooks: [] } }, ...(routes as Record<string, { status: number }>) });
    const h = open();
    const w = h.mountIn(StackHooks);
    await settle();
    await button(w, 'New webhook')!.trigger('click');
    await settle();
    return { f, h, w };
  }

  it('lists exactly which of your stacks deploy on push would switch, before you confirm, and names them after', async () => {
    let posts = 0;
    const { f, h, w } = await newHook({
      ...followRoutes(),
      'POST /api/stacks/hooks': () =>
        ++posts === 1
          ? refuse(403, 'step_up_required', 'Confirm it’s you first.')
          : { status: 201, body: { hook: hook(), secret: 'FAKE-hook-secret-0001', switched: 1, not_switched: [{ node: 'local', node_name: 'jupiter', stack: 'books', mode: 'ask', state: 'active' }] } },
    });
    await w.find('input[type="url"]').setValue('https://git.lab.example/ops/stacks/');
    await settle();
    expect(w.find('.skh-reach').text()).toBe('A push to main makes books on jupiter, media on jupiter and proxy on jupiter check at once.');
    expect(w.find('.skh-switch').text()).toBe('');
    await w.find('input[type="checkbox"]').setValue(true);
    await settle();
    const sw = w.find('.skh-switch').text();
    expect(sw).toContain('Switch to deploy on push (untick any to leave it as it is):');
    const pick = w.findAll('.skh-would input[type="checkbox"]');
    expect(pick.map((c) => (c.element as HTMLInputElement).labels?.[0]?.textContent?.trim())).toEqual(['media on jupiter (draft and ask)']);
    expect((pick[0]!.element as HTMLInputElement).checked).toBe(true);
    expect(sw).toContain('Already deploy on push: proxy on jupiter.');
    expect(sw).toContain('Left as they are, because other admins own them: books on jupiter.');
    expect(sw).not.toContain('dns');
    // The checkbox points at the list, so a screen reader hears it with the choice.
    expect(w.find('input[type="checkbox"]').attributes('aria-describedby')).toContain(w.find('.skh-switch').attributes('id'));
    expect(await axeViolations()).toEqual([]);
    await w.find('form').trigger('submit');
    await stepUpWhenAsked(h);
    expect(f.last('POST', '/api/stacks/hooks')!.body).toEqual({
      url: 'https://git.lab.example/ops/stacks/',
      branch: 'main',
      sender: 'github',
      deploy_on_push: true,
      only: [{ node: 'local', stack: 'media' }],
    });
    expect(h.ui.state.toasts.at(-1)!.text).toBe('media on jupiter now deploys on push.');
  });

  it('says none of your stacks would change when all are someone else’s or already deploy', async () => {
    const { w } = await newHook(followRoutes({ media: { stack: 'media', mode: 'deploy' } }));
    await w.find('input[type="url"]').setValue(URL_);
    await w.find('input[type="checkbox"]').setValue(true);
    await settle();
    expect(w.find('.skh-switch').text()).toContain('None of your stacks that follow it would change.');
  });

  it('warns before making a webhook no stack follows, and still lets you make it', async () => {
    const { f, w } = await newHook({
      ...followRoutes(),
      'POST /api/stacks/hooks': { status: 201, body: { hook: hook({ url: 'https://git.lab.example/ops/other', syncs: [] }), secret: 'FAKE-hook-secret-0002', switched: 0, not_switched: [] } },
    });
    await w.find('input[type="url"]').setValue('https://git.lab.example/ops/other.git');
    await settle();
    const note = w.find('.skh-nomatch');
    expect(note.text()).toContain('No stack follows main in this remote yet, so a push would change nothing. Check that the remote and branch match the ones in Follow git');
    // saturn is offline: a stack there may follow it.
    expect(note.text()).toContain('Some nodes couldn’t be read');
    expect(await axeViolations()).toEqual([]);
    await w.find('form').trigger('submit');
    await settle();
    expect(f.last('POST', '/api/stacks/hooks')).toBeDefined();
    expect(w.find('.skh-fresh').text()).toContain('No stack follows main in https://git.lab.example/ops/other yet, so a push changes nothing.');
  });

  it('says nothing about reach until the remote reads right, and says when it can’t tell', async () => {
    const { w } = await newHook({});
    await w.find('input[type="url"]').setValue('git.lab.example');
    await settle();
    expect(w.find('.skh-reach').text()).toBe('');
    await w.find('input[type="url"]').setValue(URL_);
    await w.find('input[type="checkbox"]').setValue(true);
    await settle();
    expect(w.find('.skh-reach').text()).toContain('Cha Dash couldn’t list the stacks that follow git');
    expect(w.find('.skh-switch').text()).toContain('Cha Dash can’t say which of your stacks would switch.');
  });
});

describe('Deploy webhooks: the list (#24, #58)', () => {
  it('links each stack a webhook triggers to its page, and says plainly when it triggers nothing', async () => {
    fakeFetch({
      'GET /api/stacks/hooks': {
        status: 200,
        body: {
          hooks: [
            hook({ syncs: [{ node: 'local', node_name: 'jupiter', stack: 'media', mode: 'ask', state: 'active' }, { node: 'local', stack: 'books', mode: 'deploy', state: 'paused' }] }),
            hook({ id: 'whk_2', path: '/api/hooks/whk_2', branch: 'dev', syncs: [] }),
          ],
        },
      },
    });
    const w = open().mountIn(StackHooks);
    await settle();
    const rows = w.findAll('.skh-row');
    expect(rows[0]!.find('.skh-m').text()).toMatch(/^Triggers media on jupiter \(draft and ask\), books on local \(deploy on push, paused\) · never used$/);
    expect(rows[1]!.find('.skh-m').text()).toMatch(/^Triggers nothing yet: no stack follows this branch · never used$/);
    const link = rows[0]!.find('a');
    expect(link.attributes('href')).toBe('/settings/stacks/local/media');
    await link.trigger('click');
    await settle();
    expect(route.value.path).toBe('/settings/stacks/local/media');
    expect(await axeViolations()).toEqual([]);
  });
});

describe('One name for the feature (#53)', () => {
  const SYNC = /\bsyncs?\b|git sync/i;

  it('never says “sync” in Follow git, its form, its offer or its messages', async () => {
    fakeFetch({
      [`GET ${SYNC_PATH}`]: { status: 200, body: { sync: synced({ owner: { id: 'u2', username: 'sam' }, state: 'held', state_reason: 'Held.' }) } },
      [`POST ${SYNC_PATH}/resume`]: refuse(500, 'internal', ''),
    });
    const w = open().mountIn(StackSync, { node: 'local', stack: 'media' });
    await settle();
    expect(visibleWords(w.element as Element)).not.toMatch(SYNC);
    await button(w, 'Resume')!.trigger('click');
    await settle();
    expect(visibleWords(w.element as Element)).not.toMatch(SYNC);
    await button(w, 'Change')!.trigger('click');
    await settle();
    expect(visibleWords(w.element as Element)).not.toMatch(SYNC);
  });

  it('never says “sync” in Deploy webhooks, empty or with its form open', async () => {
    fakeFetch({ 'GET /api/stacks/hooks': { status: 200, body: { hooks: [] } }, ...followRoutes() });
    const h = open();
    const w = h.mountIn(StackHooks);
    await settle();
    expect(w.text()).toContain('No webhooks. Stacks that follow git check every few minutes; a webhook makes them follow a push at once.');
    expect(visibleWords(w.element as Element)).not.toMatch(SYNC);
    await button(w, 'New webhook')!.trigger('click');
    await settle();
    await w.find('input[type="url"]').setValue(URL_);
    await w.find('input[type="checkbox"]').setValue(true);
    await settle();
    expect(visibleWords(w.element as Element)).not.toMatch(SYNC);
  });

  it('keeps the word out of the components’ own strings', () => {
    for (const f of ['StackSync.vue', 'StackHooks.vue', 'HookSecret.vue']) {
      const src = readFileSync(join(import.meta.dirname, '..', 'src', 'settings', f), 'utf8');
      // Quoted UI strings and template text: comments and identifiers may say sync.
      const strings = [...src.matchAll(/(['`])((?:(?!\1).)*?)\1/g)].map((m) => m[2]!.replace(/\$\{[^}]*\}/g, '…')).filter((t) => / /.test(t));
      expect(strings.filter((t) => SYNC.test(t)), f).toEqual([]);
    }
  });
});

describe('Webhook rows on a phone (#51)', () => {
  it('put the buttons under the row’s text below 560px, let them wrap, and never clamp the facts', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'settings', 'StackHooks.vue'), 'utf8');
    const css = src.slice(src.indexOf('<style>'));
    const phone = /@media \(max-width: 560px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(phone).toMatch(/\.skh-row \{\s*grid-template-columns: auto minmax\(0, 1fr\);/);
    expect(phone).toMatch(/\.skh-row \.end \{[^}]*grid-column: 2 \/ -1;[^}]*flex-wrap: wrap;[^}]*white-space: normal;/);
    expect(css).toMatch(/\.skh-row \.m\.skh-m \{[^}]*-webkit-line-clamp: unset;[^}]*overflow: visible;/);
  });
});
