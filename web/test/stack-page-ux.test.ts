/**
 * The stack's page after the Settings → Stacks review (2026-11-23):
 * unsaved edits guard every way out (and New stack counts a typed name or
 * file), following git says what it replaces, an unset secret is a warning
 * that Deploy names and that can be set right here, the page reads from the
 * title down (state, file, deploy, then Manage, logs, history), a failed
 * deploy offers its next steps, Roll back shows what that version changes
 * first, and focus, names, target sizes and phone scrolling hold up.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import ConfirmDialog from '../src/components/ConfirmDialog.vue';
import StacksPane from '../src/settings/StacksPane.vue';
import StackEditor from '../src/settings/StackEditor.vue';
import { setDisplayTimeZone } from '../src/lib/format';
import { toPointer } from '../src/lib/jsonpatch';
import { leaveBlocked, leavePrompt } from '../src/lib/leave';
import { navigate } from '../src/lib/router';
import { STARTER, type StackDetail, type StackNode, type Validation } from '../src/settings/stacks';
import type { Task } from '../src/model/types';
import { axeViolations } from './axe';
import { engine, refuse, taskFor, planFor } from './fake-engine';
import { fakeFetch, type Handler } from './fake-fetch';
import { fakeLogStreams } from './fake-logstream';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';

beforeEach(() => {
  setDisplayTimeZone('UTC');
  navigate('/', { replace: true, force: true });
});
const mounted: { unmount: () => void }[] = [];
afterEach(async () => {
  for (const w of mounted.splice(0)) w.unmount();
  leavePrompt.value = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  await nextTick();
});

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const byText = (sel: string, text: string, root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLElement>(sel)].find((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim().startsWith(text));

const HEAD = { commit: 'a'.repeat(40), short: 'aaaaaaa', subject: 'Deploy media: recreate web', at: '2026-10-03T12:00:00Z' };

const NODES: StackNode[] = [
  {
    node: 'local',
    name: 'local',
    online: true,
    error: null,
    root: '/opt/stacks',
    stacks: [{ name: 'media', status: 'running', services: 2, running: 2, location: 'root', path: '/opt/stacks/media', protected: false, drift: false, draft: true, head: HEAD }],
    detected: [],
  },
  { node: 'edge', name: 'edge', online: true, error: null, root: '/srv/stacks', stacks: [], detected: [] },
];

const COMMITTED = 'services:\n  web:\n    image: nginx:1.27\n';
const DRAFTED = 'services:\n  web:\n    image: nginx:1.28\n    environment:\n      KEY: ${secret:api_key}\n';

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
    services: [
      { name: 'web', image: 'nginx:1.27', state: 'running', health: 'healthy', restarts: 0 },
      { name: 'db', image: 'postgres:17', state: 'running', health: 'none', restarts: 0 },
    ],
    history: [
      { ...HEAD, author: 'sam', kind: 'deploy' },
      { commit: 'c'.repeat(40), short: 'ccccccc', subject: 'Deploy media: first', at: '2026-10-02T12:00:00Z', author: 'sam', kind: 'deploy' },
    ],
    draft: { content: DRAFTED, revision: 3, updated_at: '2026-10-03T13:00:00Z', updated_by: 'sam', source: 'web' },
    secrets: [{ name: 'api_key', set: false }],
    ...over,
  };
}

/** What the hub says now (C3): an unset secret is a warning, and the file still plans. */
const UNSET: Validation = {
  ok: true,
  messages: [{ severity: 'warning', message: 'api_key isn’t set yet. Deploy needs it.', line: 5 }],
  secrets: [{ name: 'api_key', set: false }],
  plan: { services: [{ name: 'web', action: 'recreate', image: 'nginx:1.28', reason: 'image changed', pull: true }], downtime_s: 1 },
  diff: [
    { op: '-', text: '    image: nginx:1.27' },
    { op: '+', text: '    image: nginx:1.28' },
  ],
};
const SET: Validation = { ...UNSET, messages: [], secrets: [{ name: 'api_key', set: true }] };
/** What rolling back to ccccccc changes. */
const BACK: Validation = {
  ok: true,
  messages: [],
  secrets: [],
  plan: { services: [{ name: 'web', action: 'recreate', reason: 'image changed' }], downtime_s: 1 },
  diff: [
    { op: '-', text: '    image: nginx:1.27' },
    { op: '+', text: '    image: nginx:1.26' },
  ],
};

function hub(over: Record<string, Handler | { status: number; body?: unknown }> = {}, validate: (b: { content?: string; at?: string }) => Validation = () => UNSET) {
  const e = engine({
    plan: (action) =>
      action === 'stack.rollback' || action === 'stack.deploy' ? { tier: 'T2', confirm: 'hold', label: action, steps: [{ label: 'Restore ccccccc as a new commit' }] } : undefined,
  });
  const f = fakeFetch({
    ...e.routes,
    'GET /api/stacks': { status: 200, body: { nodes: NODES } },
    'GET /api/stacks/secrets': { status: 200, body: { secrets: [] } },
    'GET /api/stacks/hooks': { status: 200, body: { hooks: [] } },
    'GET /api/stacks/local/media': { status: 200, body: media() },
    'GET /api/stacks/local/media/sync': { status: 200, body: { sync: null } },
    'POST /api/stacks/local/media/validate': (b) => ({ status: 200, body: validate(b as { content?: string; at?: string }) }),
    ...over,
  });
  return { e, f };
}

function open(path: string) {
  navigate(path, { replace: true, force: true });
  const h = harness(docs(withIncidents));
  const mountIn: typeof h.mountIn = (c, p) => {
    const w = h.mountIn(c, p);
    mounted.push(w);
    return w;
  };
  return { ...h, mountIn };
}

async function onStack(over: Parameters<typeof hub>[0] = {}, validate?: Parameters<typeof hub>[1]) {
  const fake = hub(over, validate);
  const h = open('/settings/stacks/local/media');
  const w = h.mountIn(StacksPane);
  h.mountIn(ConfirmDialog);
  await settle();
  await settle();
  return { ...fake, h, w };
}

describe('the stack page: unsaved edits', () => {
  it('asks before the crumb leaves with unsaved edits; Stay stays, Save saves the draft and goes', async () => {
    const { w, f } = await onStack({
      'PUT /api/stacks/local/media': (b) => ({ status: 200, body: { draft: { content: (b as { content: string }).content, revision: 4, updated_at: '2026-10-03T14:00:00Z', updated_by: 'owner' } } }),
    });
    expect(leaveBlocked()).toBe(false);
    // The old Esc-only guard is gone: the leave dialog covers Esc too.
    expect(w.text()).not.toContain('Press Esc again');
    await w.find('textarea').setValue(DRAFTED + '# more\n');
    expect(leaveBlocked()).toBe(true);
    expect(w.find('.ske-head .chip').text()).toBe('unsaved edits');

    await w.find('.st-crumb').trigger('click');
    await settle();
    expect(leavePrompt.value?.text).toBe('media has unsaved edits.');
    expect(leavePrompt.value?.canSave).toBe(true);
    await leavePrompt.value!.answer('stay');
    await settle();
    expect(location.pathname).toBe('/settings/stacks/local/media');

    await w.find('.st-crumb').trigger('click');
    await settle();
    await leavePrompt.value!.answer('save');
    await settle();
    expect(f.last('PUT', '/api/stacks/local/media')?.body).toEqual({ content: DRAFTED + '# more\n', revision: 3 });
    expect(location.pathname).toBe('/settings/stacks');
  });

  it('a 409 on Save from the leave dialog stays, with the conflict shown', async () => {
    const { w } = await onStack({ 'PUT /api/stacks/local/media': refuse(409, 'conflict', 'Someone saved first.', { revision: 4 }) });
    await w.find('textarea').setValue(DRAFTED + '# mine\n');
    navigate('/settings/updates');
    await settle();
    await leavePrompt.value!.answer('save');
    await settle();
    expect(location.pathname).toBe('/settings/stacks/local/media');
    expect(w.find('.sk-conflict').text()).toContain('now revision 4');
  });

  it('New stack is guarded once a name or the file is typed, and Save from the dialog saves it without opening it', async () => {
    const { f } = hub({
      'POST /api/stacks/local/web2/validate': { status: 200, body: { ...SET, secrets: [], diff: [] } },
      'PUT /api/stacks/local/web2': (b) => ({ status: 200, body: { draft: { content: (b as { content: string }).content, revision: 1, updated_at: '2026-10-03T14:00:00Z', updated_by: 'owner' } } }),
    });
    const h = open('/settings/stacks/new');
    const w = h.mountIn(StacksPane);
    await settle();
    expect(leaveBlocked()).toBe(false);
    expect(w.find('.ske-head .chip').exists()).toBe(false);
    await w.find('input[placeholder="media"]').setValue('web2');
    expect(leaveBlocked()).toBe(true);
    expect(w.find('.ske-head .chip').text()).toBe('unsaved edits');

    navigate('/settings/updates');
    await settle();
    expect(leavePrompt.value?.text).toBe('web2 has unsaved edits.');
    await leavePrompt.value!.answer('save');
    await settle();
    expect(f.last('PUT', '/api/stacks/local/web2')?.body).toEqual({ content: STARTER, revision: 0 });
    expect(location.pathname).toBe('/settings/updates');
  });

  it('New stack with only the file changed is guarded as "The new stack"', async () => {
    hub();
    const h = open('/settings/stacks/new');
    const w = h.mountIn(StacksPane);
    await settle();
    await w.find('textarea').setValue(STARTER + '# x\n');
    navigate('/settings/updates');
    await settle();
    expect(leavePrompt.value?.text).toBe('The new stack has unsaved edits.');
    await leavePrompt.value!.answer('leave');
    await settle();
    expect(location.pathname).toBe('/settings/updates');
  });

  it('Follow git says first that it replaces the web draft and the unsaved edits', async () => {
    const { w } = await onStack();
    const follow = () => w.findAll('button').find((b) => b.text() === 'Follow git')!;
    await follow().trigger('click');
    await settle();
    expect(w.find('.sy-replaces').text()).toBe('Following git replaces the saved draft (revision 3, saved by sam) with the file from git. They can’t be got back.');
    const submit = w.find('.sy-form button[type="submit"]');
    expect(submit.text()).toBe('Replace them and follow');
    expect(submit.attributes('aria-describedby')).toBe(w.find('.sy-replaces').attributes('id'));

    await w.find('textarea').setValue(DRAFTED + '# x\n');
    expect(w.find('.sy-replaces').text()).toContain('the unsaved edits on screen and the saved draft (revision 3)');
  });

  it('a draft that came from git is not counted as something following replaces', async () => {
    const { w } = await onStack({ 'GET /api/stacks/local/media': { status: 200, body: media({ draft: { content: DRAFTED, revision: 2, updated_at: '2026-10-03T13:00:00Z', updated_by: 'git sync', source: 'git:' + 'b'.repeat(40) } }) } });
    await w.findAll('button').find((b) => b.text() === 'Follow git')!.trigger('click');
    await settle();
    expect(w.find('.sy-replaces').exists()).toBe(false);
    expect(w.find('.sy-form button[type="submit"]').text()).toBe('Follow');
  });
});

describe('the stack page: a secret that isn’t set', () => {
  it('is a warning: the file isn’t marked invalid, and Deploy names the secret', async () => {
    const { w } = await onStack();
    expect(w.find('textarea').attributes('aria-invalid')).toBeUndefined();
    expect(w.find('.sk-sum').classes()).not.toContain('bad');
    expect(w.find('.sk-sum').text()).toBe('1 warning');
    expect(w.find('.sk-deploy').attributes('aria-disabled')).toBe('true');
    expect(w.find('.sk-why').text()).toBe('Set api_key first.');
    expect(w.find('.sk-table').exists()).toBe(true);
    expect(await axeViolations()).toEqual([]);
  });

  it('is set right here, write-only, then the file is checked again', async () => {
    let stored = false;
    const { f, h, w } = await onStack(
      { 'PUT /api/stacks/secrets/api_key': () => ((stored = true), { status: 204 }) },
      () => (stored ? SET : UNSET),
    );
    const checks = () => f.calls.filter((c) => c.path.endsWith('/validate')).length;
    const before = checks();
    const btn = w.find(`[id$="-set-api_key"]`);
    expect(btn.text().replace(/\s+/g, ' ')).toBe('Set api_key');
    expect(btn.attributes('aria-expanded')).toBe('false');
    await btn.trigger('click');
    await settle();
    expect(btn.attributes('aria-expanded')).toBe('true');
    const input = w.find('.sk-setform input[type="password"]');
    expect(document.activeElement).toBe(input.element);
    expect(w.find(`label[for="${input.attributes('id')}"]`).text()).toBe('Value for api_key');
    expect(await axeViolations()).toEqual([]);

    // Empty: said on the field, nothing sent.
    await w.find('.sk-setform').trigger('submit');
    await settle();
    expect(w.find('.sk-setform').text()).toContain('Type the value for api_key.');
    expect(f.calls.some((c) => c.path === '/api/stacks/secrets/api_key')).toBe(false);

    await input.setValue('s3cret-VALUE');
    await w.find('.sk-setform').trigger('submit');
    await settle();
    await settle();
    expect(f.last('PUT', '/api/stacks/secrets/api_key')?.body).toEqual({ value: 's3cret-VALUE' });
    expect(checks()).toBe(before + 1);
    expect(w.find('.sk-chips').text().replace(/\s+/g, ' ')).toContain('api_key · set');
    expect(w.find('.sk-setform').exists()).toBe(false);
    expect(document.body.innerHTML).not.toContain('s3cret-VALUE');
    expect(h.ui.state.toasts.at(-1)?.text).toBe('api_key is set. Cha Dash keeps it and never shows it again.');
    // Saved draft, set secret, valid plan: Deploy is ready.
    expect(w.find('.sk-deploy').attributes('aria-disabled')).toBeUndefined();
  });

  it('keeps the typed value after a failed save, and says so', async () => {
    const { w } = await onStack({ 'PUT /api/stacks/secrets/api_key': refuse(500, 'internal', 'The vault is locked.') });
    await w.find(`[id$="-set-api_key"]`).trigger('click');
    await settle();
    await w.find('.sk-setform input').setValue('v');
    await w.find('.sk-setform').trigger('submit');
    await settle();
    expect(w.find('.sk-setform').text()).toContain('The vault is locked. The value is still in the field.');
    expect((w.find('.sk-setform input').element as HTMLInputElement).value).toBe('v');
  });

  it('links to Stack secrets with the name, pushed so Back returns to the stack', async () => {
    const { w } = await onStack();
    const link = w.find('.sk-secrets a');
    expect(link.attributes('href')).toBe('/settings/stacks?secret=api_key');
    const depth = (history.state as { depth?: number } | null)?.depth ?? 0;
    await link.trigger('click');
    await settle();
    expect(location.pathname + location.search).toBe('/settings/stacks?secret=api_key');
    expect((history.state as { depth?: number }).depth).toBe(depth + 1);
  });
});

describe('the stack page: from the title down', () => {
  it('has the stack as its title, its state near the top, and Manage below Deploy', async () => {
    const { w } = await onStack();
    const title = w.find('h3#ske-h');
    expect(title.classes()).toContain('ske-title');
    expect(title.text()).toBe('media on local');
    expect(w.find('.ske-status').text()).toBe('running · 2/2');
    expect(document.activeElement).toBe(title.element);
    const at = (sel: string) => w.find(sel).element;
    const before = (a: string, b: string) => !!(at(a).compareDocumentPosition(at(b)) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before('.sk-services', 'textarea')).toBe(true);
    expect(before('.sk-deploy', '.sk-manage')).toBe(true);
    expect(before('.sk-manage', '.sk-logs')).toBe(true);
    expect(w.find('.sk-manage .skl-more').exists()).toBe(true);
  });

  it('tells Manage about unsaved edits, so Update and Force re-deploy say they don’t include them', async () => {
    const { w } = await onStack();
    expect(w.find('.skl-deploys').text()).not.toContain('aren’t saved');
    await w.find('textarea').setValue(DRAFTED + '# x\n');
    expect(w.find('.skl-deploys').text()).toContain('The edits on screen aren’t saved, so neither includes them.');
  });

  it('passes the node policy’s refusals to Manage', async () => {
    const { w } = await onStack({ 'GET /api/stacks/local/media': { status: 200, body: media({ refuses: { 'stack.restart': 'local’s policy doesn’t allow stacks.restart.' } }) } });
    const restart = w.findAll('.skl-acts > .btn').find((b) => b.text().startsWith('Restart'))!;
    expect(restart.attributes('aria-disabled')).toBe('true');
    expect(w.text()).toContain('local’s policy doesn’t allow stacks.restart.');
  });

  it('a stack that is only a draft says so in its header', async () => {
    const { w } = await onStack({ 'GET /api/stacks/local/media': { status: 200, body: media({ content: '', history: [], services: [], status: 'down' }) } });
    expect(w.find('.ske-status').text()).toBe('draft · not deployed yet');
    expect(w.find('.sk-services').text()).toContain('Not deployed yet, so nothing runs.');
  });

  it('points a protected stack at Settings → Updates', async () => {
    const { w } = await onStack({ 'GET /api/stacks/local/media': { status: 200, body: media({ protected: true, draft: null }) } });
    expect(w.find('.sk-prot a').attributes('href')).toBe('/settings/updates#self-update');
  });

  it('going back to the list puts focus on that stack’s row', async () => {
    const { w } = await onStack();
    await w.find('.st-crumb').trigger('click');
    await settle();
    await settle();
    expect(location.pathname).toBe('/settings/stacks');
    const a = document.activeElement as HTMLElement;
    expect(a.matches('a.sk-row')).toBe(true);
    expect(a.getAttribute('href')).toBe('/settings/stacks/local/media');
  });
});

describe('the stack page: a failed deploy and rolling back', () => {
  async function stuck(h: Awaited<ReturnType<typeof onStack>>['h'], over: Partial<Task> = {}) {
    const p = planFor('stack.deploy', 'stack:local/media', { label: 'Deploy media' });
    const t: Task = taskFor(p, { step: 'Health gate', log: ['Commit aaaaaaa', 'web exited'] });
    h.ws.push({ op: 'diff', id: h.ws.subId('tasks'), seq: 2, patch: [{ op: 'add', path: toPointer('tasks', 'tasks', t.id), value: t }] });
    await settle();
    return async () => {
      h.ws.push({
        op: 'diff',
        id: h.ws.subId('tasks'),
        seq: 3,
        patch: [{ op: 'replace', path: toPointer('tasks', 'tasks', t.id), value: { ...t, state: 'failed', error: { code: 'stuck', message: 'The deploy failed and so did the rollback: web exited.' }, ...over } }],
      });
      await settle();
      await settle();
    };
  }

  it('a stuck deploy offers Roll back to the version before and Follow the logs, right in its card', async () => {
    const { h, w, f, e } = await onStack({}, (b) => (b.at ? BACK : SET));
    const logs = fakeLogStreams();
    await (await stuck(h))();
    const card = w.find('.sk-task');
    expect(card.classes()).toContain('bad');
    expect(card.find('.sk-next').text()).toBe('Next: check its logs, then roll back to ccccccc or fix the file and deploy again.');
    expect(card.findAll('button').map((b) => b.text().replace(/\s+/g, ' ').trim())).toEqual(['Roll back to cccccccT2', 'Follow the logs', 'Dismiss']);

    await card.findAll('button').find((b) => b.text() === 'Follow the logs')!.trigger('click');
    await settle();
    expect(logs.streams).toHaveLength(1);
    expect((document.activeElement as HTMLElement).textContent?.trim()).toBe('Stop following');

    await card.findAll('button')[0]!.trigger('click');
    await settle();
    expect(f.last('POST', '/api/stacks/local/media/validate')?.body).toEqual({ at: 'c'.repeat(40) });
    const dlg = document.querySelector('dialog.sk-rb')!;
    expect(dlg.querySelector('h2')!.textContent).toBe('Roll back media to ccccccc?');
    expect([...dlg.querySelectorAll('.sk-diff .add')].map((x) => x.textContent)).toEqual(['added: +     image: nginx:1.26']);
    expect(dlg.querySelector('.sk-table tbody')!.textContent).toContain('recreate');
    expect(await axeViolations()).toEqual([]);
    byText('button', 'Roll back to ccccccc', dlg)!.click();
    await settle();
    expect(e.plans.at(-1)).toEqual({ action: 'stack.rollback', target: 'stack:local/media', params: { commit: 'c'.repeat(40) } });
  });

  it('a failure that changed nothing offers no rollback; drift offers Accept edits', async () => {
    const { h, w } = await onStack({ 'GET /api/stacks/local/media': { status: 200, body: media({ drift: true }) } });
    await (await stuck(h, { log: ['web exited'], error: { code: 'drift', message: 'The file on disk changed outside Cha Dash.' } }))();
    const card = w.find('.sk-task');
    expect(card.findAll('button').map((b) => b.text().replace(/\s+/g, ' ').trim())).toEqual(['Follow the logs', 'Accept edits made outside Cha DashT1', 'Dismiss']);
    expect(card.find('.sk-next').text()).toBe('Accept the edits made outside Cha Dash, then try again.');
  });

  it('Roll back says why it can’t run on a drifted stack, and its name starts with what it shows', async () => {
    const { w, e } = await onStack({ 'GET /api/stacks/local/media': { status: 200, body: media({ drift: true }) } });
    const btn = w.findAll('.sk-h')[1]!.find('button');
    expect(btn.attributes('aria-label')).toBe('Roll back to this: ccccccc, Deploy media: first');
    expect(btn.attributes('aria-disabled')).toBe('true');
    expect(document.getElementById(btn.attributes('aria-describedby')!)!.textContent).toBe('Accept the edits made outside Cha Dash first.');
    await btn.trigger('click');
    await settle();
    expect(document.querySelector('dialog.sk-rb')).toBeNull();
    expect(e.plans).toEqual([]);
  });

  it('Roll back to this shows the change first; Cancel plans nothing and returns focus', async () => {
    const { w, e } = await onStack({}, (b) => (b.at ? BACK : SET));
    const btn = w.findAll('.sk-h')[1]!.find('button');
    (btn.element as HTMLElement).focus();
    await btn.trigger('click');
    await settle();
    expect(document.querySelector('dialog.sk-rb .sk-diff')).not.toBeNull();
    byText('dialog.sk-rb .dlg-foot button, dialog.sk-rb button', 'Cancel')!.click();
    await settle();
    expect(document.querySelector('dialog.sk-rb')).toBeNull();
    expect(e.plans).toEqual([]);
    expect(document.activeElement).toBe(btn.element);
  });
});

describe('the stack page: drafts', () => {
  it('Discard on a stack that is only a draft says the stack goes', async () => {
    const { w } = await onStack({ 'GET /api/stacks/local/media': { status: 200, body: media({ content: '', history: [], services: [], status: 'down' }) } });
    await w.findAll('button').find((b) => b.text() === 'Discard draft')!.trigger('click');
    const c = w.find('.st-confirm');
    expect(c.attributes('aria-label')).toBe('Delete the new stack media?');
    expect(c.text()).toContain('Delete the new stack media? It has never been deployed, so nothing else is kept.');
    expect(c.findAll('button').map((b) => b.text())).toEqual(['Delete stack', 'Keep it']);
  });

  it('a 409 says who saved theirs and when; Load theirs keeps yours to put back', async () => {
    const { w } = await onStack({
      'PUT /api/stacks/local/media': refuse(409, 'conflict', 'Someone saved first.', { revision: 4 }),
    });
    // Theirs, read after the 409.
    fakeFetch({
      'GET /api/stacks/local/media': { status: 200, body: media({ draft: { content: 'services: {}\n', revision: 4, updated_at: '2026-10-03T13:58:00Z', updated_by: 'alex' } }) },
      'POST /api/stacks/local/media/validate': { status: 200, body: SET },
      'GET /api/stacks/local/media/sync': { status: 200, body: { sync: null } },
      'PUT /api/stacks/local/media': refuse(409, 'conflict', 'Someone saved first.', { revision: 4 }),
    });
    await w.find('textarea').setValue(DRAFTED + '# mine\n');
    await w.findAll('button').find((b) => b.text() === 'Save draft')!.trigger('click');
    await settle();
    await settle();
    const note = w.find('.sk-conflict');
    expect(note.text()).toMatch(/^alex saved this draft .+, after you opened it \(now revision 4\)\. Load theirs to see it, or save yours over it\./);
    expect(note.findAll('button').map((b) => b.text())).toEqual(['Load theirs (drops your edits)', 'Save mine over theirs']);

    await note.findAll('button')[0]!.trigger('click');
    await settle();
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toBe('services: {}\n');
    expect(w.find('.sk-mine').text()).toContain('This is alex’s draft. Your edits aren’t in the editor now');
    await w.find('.sk-mine').findAll('button').find((b) => b.text() === 'Put mine back')!.trigger('click');
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toBe(DRAFTED + '# mine\n');
    expect(w.find('.sk-mine').exists()).toBe(false);
  });
});

describe('the stack page: New stack', () => {
  it('says the nodes are loading, or couldn’t load (Try again), before saying none is online', async () => {
    hub();
    const h = open('/settings/stacks/new');
    const loading = h.mountIn(StackEditor, { fresh: true, nodes: [], nodesStatus: 'loading' });
    await settle();
    expect(loading.find('.sk-new .st-skel').exists()).toBe(true);
    expect(loading.text()).not.toContain('No node is online');
    loading.unmount();

    const retry = vi.fn();
    const failed = h.mountIn(StackEditor, { fresh: true, nodes: [], nodesStatus: 'error', nodesError: 'Can’t reach the Cha Dash hub.', onRetry: retry });
    await settle();
    expect(failed.find('.sk-new [role="alert"]').text()).toContain('Can’t reach the Cha Dash hub. Without them there’s nowhere to put a new stack.');
    expect(failed.text()).not.toContain('No node is online');
    await failed.findAll('button').find((b) => b.text() === 'Try again')!.trigger('click');
    expect(retry).toHaveBeenCalledTimes(1);
    failed.unmount();

    const none = h.mountIn(StackEditor, { fresh: true, nodes: [{ ...NODES[1]!, online: false }], nodesStatus: 'ready' });
    await settle();
    expect(none.text()).toContain('No node is online, so there’s nowhere to put a new stack right now.');
  });

  it('StacksPane passes its load state, so a failed list shows Try again on New stack', async () => {
    hub({ 'GET /api/stacks': refuse(500, 'internal', 'The hub had a problem.') });
    const h = open('/settings/stacks/new');
    const w = h.mountIn(StacksPane);
    await settle();
    expect(w.find('.sk-new [role="alert"]').exists()).toBe(true);
    expect(w.text()).not.toContain('No node is online');
  });

  it('opens on the node ?node= names', async () => {
    hub();
    const h = open('/settings/stacks/new?node=edge');
    const w = h.mountIn(StacksPane);
    await settle();
    expect((w.find('.sk-new select').element as HTMLSelectElement).value).toBe('edge');
  });
});

describe('the stack page: sizes and phone width', () => {
  it('the plan scrolls in its own box, the diff scrolls sideways, and line buttons are 24 px at least', async () => {
    const { w } = await onStack();
    const box = w.find('.sk-plan .st-scroll');
    expect(box.attributes('tabindex')).toBe('0');
    expect(box.attributes('role')).toBe('group');
    expect(box.find('table.sk-table').exists()).toBe(true);
    // jsdom can't lay out: the rules are read from the component's own styles.
    const css = readFileSync(join(import.meta.dirname, '..', 'src', 'settings', 'StackEditor.vue'), 'utf8');
    const rule = (sel: string) => css.match(new RegExp(`\\n${sel.replace('.', '\\.')} \\{([^}]*)\\}`))?.[1] ?? '';
    expect(rule('.sk-line')).toContain('min-height: 24px');
    expect(rule('.sk-line')).toContain('min-width: 24px');
    expect(css).toMatch(/\.sk-diff \.dl \{[^}]*white-space: pre;/);
    expect(css).toMatch(/\.sk-diff,\n\.sk-log \{[^}]*overflow: auto;/);
    expect(w.find('.sk-line').attributes('aria-label')).toBe('Go to line 5');
    expect(w.find('.sk-line').text()).toBe('line 5');
  });

  it('Follow the logs and Stop following are one button, so focus stays on it', async () => {
    const { w } = await onStack();
    fakeLogStreams();
    const b = w.find('.sk-logs button');
    (b.element as HTMLElement).focus();
    await b.trigger('click');
    await settle();
    expect(w.find('.sk-logs button').element).toBe(b.element);
    expect(b.text()).toBe('Stop following');
    expect(document.activeElement).toBe(b.element);
    await b.trigger('click');
    await settle();
    expect(b.text()).toBe('Follow the logs');
  });
});

// Keep the debounce honest: typing doesn't check before it settles.
it('still checks the file 600 ms after the last key', async () => {
  const { f, w } = await onStack();
  const n = f.calls.filter((c) => c.path.endsWith('/validate')).length;
  await w.find('textarea').setValue(DRAFTED + '# a\n');
  expect(f.calls.filter((c) => c.path.endsWith('/validate')).length).toBe(n);
  await wait(650);
  await settle();
  expect(f.calls.filter((c) => c.path.endsWith('/validate')).length).toBe(n + 1);
});
