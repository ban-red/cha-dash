/**
 * Every Settings form that holds typed input asks before a way out drops it
 * (lib/leave.ts). For each form: nothing typed, no question; something typed,
 * the question names the form; Save in the question is offered only where
 * the form saves without a step-up or a once-only secret, and a save that
 * lands clears the guard. The board's tile editor asks too; the board itself
 * saves every step as it's made, so it has nothing to guard.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import TileEditor from '../src/board/TileEditor.vue';
import { askLeave, leaveBlocked, leavePrompt } from '../src/lib/leave';
import { navigate, syncRoute } from '../src/lib/router';
import AddNode from '../src/settings/AddNode.vue';
import AgentsSetting from '../src/settings/AgentsSetting.vue';
import BackupPane from '../src/settings/BackupPane.vue';
import DisplaysPane from '../src/settings/DisplaysPane.vue';
import DozzleSetting from '../src/settings/DozzleSetting.vue';
import HistoryPane from '../src/settings/HistoryPane.vue';
import InstalledSpecs from '../src/settings/InstalledSpecs.vue';
import IntegrationEditor from '../src/settings/IntegrationEditor.vue';
import NotificationsPane from '../src/settings/NotificationsPane.vue';
import SecurityLevel from '../src/settings/SecurityLevel.vue';
import SignInPane from '../src/settings/SignInPane.vue';
import StackHooks from '../src/settings/StackHooks.vue';
import StackSync from '../src/settings/StackSync.vue';
import StepUpSetting from '../src/settings/StepUpSetting.vue';
import TokensPane from '../src/settings/TokensPane.vue';
import UpdateWindows from '../src/settings/UpdateWindows.vue';
import UsersPane from '../src/settings/UsersPane.vue';
import { resetIntegrations } from '../src/stores/integrations';
import { fakeFetch } from './fake-fetch';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';


/** Every mount, unmounted after each test: the guards go with them. */
const mounted: { unmount: () => void }[] = [];

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
  await flushPromises();
}

async function open(component: Parameters<ReturnType<typeof harness>['mountIn']>[0], props: Record<string, unknown> = {}): Promise<VueWrapper> {
  const h = harness(docs(withIncidents));
  const w = h.mountIn(component, props);
  mounted.push(w);
  await settle();
  return w as unknown as VueWrapper;
}

const button = (w: VueWrapper, text: string) => w.findAll('button').find((b) => b.text().trim() === text);

/** Ask to leave: the question's sentence and whether it offers Save. Leaves it open. */
async function ask(): Promise<{ text: string; canSave: boolean; go: Promise<boolean> }> {
  const go = askLeave();
  await nextTick();
  const p = leavePrompt.value;
  if (!p) throw new Error('No question was asked.');
  return { text: p.text, canSave: p.canSave, go };
}

/** Answer Save and wait for the way out: true when it went on. */
async function answerSave(go: Promise<boolean>): Promise<boolean> {
  const p = leavePrompt.value!.answer('save');
  await settle();
  await p;
  return go;
}

/** Answer Stay: the edits stay, and so does the guard. */
async function answerStay(go: Promise<boolean>): Promise<void> {
  await leavePrompt.value!.answer('stay');
  expect(await go).toBe(false);
  expect(leaveBlocked()).toBe(true);
}

beforeEach(() => {
  navigate('/settings/general', { replace: true, force: true });
  syncRoute();
  resetIntegrations();
});
afterEach(async () => {
  await leavePrompt.value?.answer('stay');
  for (const w of mounted.splice(0)) {
    try {
      w.unmount();
    } catch {
      // Already gone.
    }
  }
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

// ── forms with a plain Save: the question saves them ──

describe('leave guard: forms the question can save', () => {
  it('an integration: an edited field asks, Save in the question PUTs only the change and clears it', async () => {
    const SCHEMA = { type: 'object', required: ['url'], properties: { url: { type: 'string', format: 'uri', title: 'URL' } } };
    const f = fakeFetch({
      'GET /api/integrations/catalog': { status: 200, body: [{ id: 'adguard', name: 'AdGuard', version: '1.0.0', tier: 1, category: 'network', config_schema: SCHEMA }] },
      'GET /api/integrations/instances': { status: 200, body: [{ id: 'i1', integration: 'adguard', name: 'AdGuard', status: 'ok', warnings: [] }] },
      'GET /api/integrations/instances/i1': { status: 200, body: { id: 'i1', integration: 'adguard', name: 'AdGuard', status: 'ok', config: { url: 'https://dns.home.example' }, secrets: {} } },
      'PUT /api/integrations/instances/i1': { status: 200, body: {} },
    });
    const w = await open(IntegrationEditor, { instanceRef: 'i1' });
    expect(leaveBlocked()).toBe(false);
    await w.find('#f-url').setValue('https://dns2.home.example');
    expect(leaveBlocked()).toBe(true);
    const q = await ask();
    expect(q).toMatchObject({ text: 'AdGuard has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    expect(f.last('PUT', '/api/integrations/instances/i1')!.body).toEqual({ config: { url: 'https://dns2.home.example' } });
    expect(leaveBlocked()).toBe(false);
  });

  it('a new integration saved from the question stays where the way out goes, and a refused one stays put', async () => {
    const SCHEMA = { type: 'object', required: ['url'], properties: { url: { type: 'string', format: 'uri', title: 'URL' } } };
    let posts = 0;
    const f = fakeFetch({
      'GET /api/integrations/catalog': { status: 200, body: [{ id: 'adguard', name: 'AdGuard', version: '1.0.0', tier: 1, category: 'network', config_schema: SCHEMA }] },
      'GET /api/integrations/instances': { status: 200, body: [] },
      'POST /api/integrations/instances': () => (++posts === 1 ? { status: 500, body: { error: { code: 'internal', message: 'internal error' } } } : { status: 201, body: { id: 'i9' } }),
    });
    const w = await open(IntegrationEditor, { integrationId: 'adguard' });
    // A fresh form with its defaults loses nothing.
    expect(leaveBlocked()).toBe(false);
    await w.find('#f-url').setValue('https://dns.home.example');
    const q = await ask();
    expect(q.text).toBe('The new AdGuard has unsaved edits.');
    // The hub refuses: the question closes, the way out doesn't happen, and the error shows.
    expect(await answerSave(q.go)).toBe(false);
    expect(w.text()).toContain('Couldn’t save. Nothing changed.');
    expect(leaveBlocked()).toBe(true);

    const q2 = await ask();
    expect(await answerSave(q2.go)).toBe(true);
    expect(f.calls.filter((c) => c.method === 'POST')).toHaveLength(2);
    expect(leaveBlocked()).toBe(false);
    // The save didn't open the new instance's page under the way out.
    expect(location.pathname).toBe('/settings/general');
  });

  it('notifications: a picked wait asks and saves; the channel form asks and saves; both clear', async () => {
    const RULE = { id: 'incident.attention', label: 'Needs attention for a while', description: '', enabled: true, resolved: false, grace_minutes: 5, channels: null, has_resolved: true, defaults: { enabled: true, resolved: false, grace_minutes: 5, channels: null }, updated_at: null };
    const f = fakeFetch({
      'GET /api/notify/rules': { status: 200, body: { rules: [RULE] } },
      'GET /api/notify/channels': { status: 200, body: { channels: [], public_url: true, web_push: false } },
      'GET /api/notify/deliveries': { status: 200, body: { deliveries: [] } },
      'GET /api/notify/push/subscriptions': { status: 200, body: { subscriptions: [] } },
      'PUT /api/notify/rules/incident.attention': (b) => ({ status: 200, body: { ...RULE, ...(b as object) } }),
      'POST /api/notify/channels': (b) => ({ status: 201, body: { id: 'nc_new', builtin: false, enabled: true, secrets: {}, last: null, created_at: '', updated_at: '', ...(b as object) } }),
    });
    const w = await open(NotificationsPane);
    expect(leaveBlocked()).toBe(false);
    await w.find('.nr-rule select').setValue('15');
    const q = await ask();
    expect(q).toMatchObject({ text: 'Notification rules has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    expect(f.last('PUT', '/api/notify/rules/incident.attention')!.body).toEqual({ grace_minutes: 15 });
    expect(leaveBlocked()).toBe(false);

    await button(w, 'Add a channel')!.trigger('click');
    await settle();
    // An opened form with nothing typed loses nothing.
    expect(leaveBlocked()).toBe(false);
    const form = w.find('form.nc-form');
    await form.findAll('input').find((i) => i.attributes('maxlength') === '64' && i.attributes('type') === 'text')!.setValue('Desk');
    await form.findAll('input[type="text"]')[1]!.setValue('desk-alerts');
    const q2 = await ask();
    expect(q2).toMatchObject({ text: 'The new channel has unsaved edits.', canSave: true });
    expect(await answerSave(q2.go)).toBe(true);
    expect(f.last('POST', '/api/notify/channels')!.body).toMatchObject({ kind: 'ntfy', name: 'Desk' });
    expect(leaveBlocked()).toBe(false);
  });

  it('a display being edited asks and saves; a new one asks without Save', async () => {
    const DISPLAY = { id: 'dsp_hall', name: 'Hall tablet', board: { id: 'b1', name: 'Home' }, quiet: null, style: 'wall', created_at: 0, created_by: 'owner', last_seen_at: null, last_seen_ip: null };
    const f = fakeFetch({
      'GET /api/displays': { status: 200, body: { displays: [DISPLAY] } },
      'GET /api/boards': { status: 200, body: { boards: [{ id: 'b1', name: 'Home' }] } },
      'PATCH /api/displays/dsp_hall': (b) => ({ status: 200, body: { display: { ...DISPLAY, ...(b as object) } } }),
    });
    const w = await open(DisplaysPane);
    await w.find('button[aria-label="Edit Hall tablet"]').trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    await w.find('form.dpl-edit input').setValue('Kitchen tablet');
    const q = await ask();
    expect(q).toMatchObject({ text: 'Hall tablet has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    expect(f.last('PATCH', '/api/displays/dsp_hall')!.body).toEqual({ name: 'Kitchen tablet' });
    expect(leaveBlocked()).toBe(false);

    await button(w, 'New display')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    await w.find('form.dpl-add input').setValue('Garage TV');
    const q2 = await ask();
    // Making a display shows its link once: the question can't do that on the way out.
    expect(q2).toMatchObject({ text: 'The new display has unsaved edits.', canSave: false });
    await answerStay(q2.go);
  });

  it('history: each part picked and not saved asks, and Save in the question saves them all', async () => {
    const view = (over: Record<string, unknown> = {}) => ({
      level: 'standard',
      locked: false,
      demo: false,
      series: 10,
      resources: 4,
      file_bytes: 1_000_000,
      max_bytes: 1e9,
      trimmed_at: null,
      tiers: [],
      instances: [],
      excluded: [],
      exclude_keys: [],
      estimates: {},
      ...over,
    });
    let current = view();
    const f = fakeFetch({
      'GET /api/integrations/instances': { status: 200, body: { instances: [] } },
      'GET /api/settings/history': () => ({ status: 200, body: current }),
      'PUT /api/settings/history': (b) => {
        const body = b as Record<string, unknown>;
        current = view({ ...current, ...('max_bytes' in body ? { max_bytes: body['max_bytes'] } : {}), ...('exclude_keys' in body ? { exclude_keys: (body['exclude_keys'] as string[]).map((p) => ({ pattern: p, series: 0 })) } : {}) });
        return { status: 200, body: current };
      },
    });
    const w = await open(HistoryPane);
    expect(leaveBlocked()).toBe(false);
    await w.find('#hp-limit').setValue(String(512e6));
    await w.find('form.hp-limit input').setValue('docker.*.net_*');
    const q = await ask();
    expect(q).toMatchObject({ text: 'History settings has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    const puts = f.calls.filter((c) => c.method === 'PUT').map((c) => c.body);
    expect(puts).toEqual([{ max_bytes: 512e6 }, { exclude_keys: ['docker.*.net_*'] }]);
    expect(leaveBlocked()).toBe(false);
  });

  it('the Dozzle address asks and saves', async () => {
    const f = fakeFetch({
      'GET /api/settings/dozzle': { status: 200, body: { url: '' } },
      'PUT /api/settings/dozzle': (b) => ({ status: 200, body: b }),
    });
    const w = await open(DozzleSetting);
    expect(leaveBlocked()).toBe(false);
    await w.find('input').setValue('https://logs.home.example');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The Dozzle address has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    expect(f.last('PUT', '/api/settings/dozzle')!.body).toEqual({ url: 'https://logs.home.example' });
    expect(leaveBlocked()).toBe(false);
  });

  it('a maintenance window asks once it differs from how it opened, and saves', async () => {
    const f = fakeFetch({ 'POST /api/windows': { status: 201, body: {} } });
    const w = await open(UpdateWindows, { windows: [], status: 'ready', error: '' });
    await button(w, 'Add window')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    const name = document.querySelector<HTMLInputElement>('dialog input[maxlength="80"]')!;
    name.value = 'Sunday night';
    name.dispatchEvent(new Event('input'));
    // The first host: a window needs one.
    document.querySelectorAll<HTMLInputElement>('dialog input[type="checkbox"]')[1]!.click();
    await nextTick();
    const q = await ask();
    expect(q).toMatchObject({ text: 'The new maintenance window has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    expect(f.last('POST', '/api/windows')!.body).toMatchObject({ name: 'Sunday night', weekly: true });
    expect(leaveBlocked()).toBe(false);
  });

  it('the Agents setting asks and saves', async () => {
    const f = fakeFetch({
      'GET /api/settings/agents': { status: 200, body: { enabled: true, max_pending: 3, max_per_hour: 20 } },
      'PUT /api/settings/agents': (b) => ({ status: 200, body: b }),
    });
    const w = await open(AgentsSetting);
    expect(leaveBlocked()).toBe(false);
    await w.find('input[type="number"]').setValue('5');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The Agents setting has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    expect(f.last('PUT', '/api/settings/agents')!.body).toEqual({ enabled: true, max_pending: 5, max_per_hour: 20 });
    expect(leaveBlocked()).toBe(false);
  });

  it('the security level asks and saves', async () => {
    const LEVELS = [
      { id: 'relaxed', label: 'Relaxed', description: '' },
      { id: 'standard', label: 'Standard', description: '' },
    ];
    const f = fakeFetch({
      'GET /api/settings/security': { status: 200, body: { posture: 'relaxed', levels: LEVELS } },
      'PUT /api/settings/security': (b) => ({ status: 200, body: { levels: LEVELS, ...(b as object) } }),
    });
    const w = await open(SecurityLevel);
    expect(leaveBlocked()).toBe(false);
    const std = w.find('input[value="standard"]');
    await std.setValue(true);
    await std.trigger('change');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The security level has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    expect(f.last('PUT', '/api/settings/security')!.body).toEqual({ posture: 'standard' });
    expect(leaveBlocked()).toBe(false);
  });

  it('the tile editor asks, and its Save hands the change to the board', async () => {
    fakeFetch({});
    const w = await open(TileEditor, { item: { id: 'clock', type: 'clock' }, config: { name: 'Clock' } });
    expect(leaveBlocked()).toBe(false);
    const name = document.querySelector<HTMLInputElement>('dialog.edit-dlg input')!;
    name.value = 'Kitchen clock';
    name.dispatchEvent(new Event('input'));
    await nextTick();
    const q = await ask();
    expect(q).toMatchObject({ text: 'Kitchen clock has unsaved edits.', canSave: true });
    expect(await answerSave(q.go)).toBe(true);
    const editor = w.findComponent(TileEditor);
    expect(editor.emitted('save')?.[0]?.[0]).toMatchObject({ name: 'Kitchen clock' });
  });
});

// ── forms whose save asks for a step-up, a review or shows a secret once: the question only asks ──

describe('leave guard: forms the question asks about without Save', () => {
  it('sign-in settings ask without Save, and clear once the form saves', async () => {
    const VIEW = {
      oidc: { enabled: false, name: '', issuer: '', client_id: '', scopes: ['openid', 'profile', 'email', 'groups'], group_claim: 'groups' },
      forward_auth: { enabled: false, trusted_proxies: [], user_header: 'Remote-User', groups_header: 'Remote-Groups', name_header: 'Remote-Name', email_header: 'Remote-Email' },
      mappings: [],
      auto_create: false,
      hide_password: false,
      client_secret_set: false,
      redirect_uri: 'https://dash.home.example/api/auth/oidc/callback',
      last_test: null,
      forward_groups: null,
    };
    let saved: Record<string, unknown> = VIEW;
    fakeFetch({
      'GET /api/settings/sign-in': () => ({ status: 200, body: saved }),
      'PUT /api/settings/sign-in': (b) => {
        saved = { ...VIEW, ...(b as object) };
        return { status: 200, body: saved };
      },
    });
    const w = await open(SignInPane);
    expect(leaveBlocked()).toBe(false);
    await w.find('input[placeholder="Pocket ID"]').setValue('Pocket ID');
    const q = await ask();
    expect(q).toMatchObject({ text: 'Sign-in settings has unsaved edits.', canSave: false });
    await answerStay(q.go);
    await w.find('form.si-form').trigger('submit');
    await settle();
    expect(leaveBlocked()).toBe(false);
  });

  it('a new user and a picked role ask without Save; adding the user clears it', async () => {
    const USERS = [
      { id: 'u1', username: 'owner', role: 'owner', disabled: false, has_passkey: true, last_seen_at: null },
      { id: 'u2', username: 'sam', role: 'operator', disabled: false, has_passkey: false, last_seen_at: null },
    ];
    fakeFetch({
      'GET /api/users': { status: 200, body: USERS },
      'GET /api/bans': { status: 200, body: [] },
      'POST /api/users': (b) => ({ status: 201, body: { id: 'u4', disabled: false, has_passkey: false, last_seen_at: null, ...(b as object), password: undefined } }),
    });
    const w = await open(UsersPane);
    expect(leaveBlocked()).toBe(false);
    await w.findAll('.us-row')[1]!.find('select').setValue('admin');
    const q = await ask();
    expect(q).toMatchObject({ text: 'A role change has unsaved edits.', canSave: false });
    await answerStay(q.go);
    await w.findAll('.us-row')[1]!.find('select').setValue('operator');
    expect(leaveBlocked()).toBe(false);

    await button(w, 'Add a user')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    await w.find('input[autocomplete="off"]').setValue('robin');
    await w.find('input[type="password"]').setValue('a-long-enough-password');
    const q2 = await ask();
    expect(q2).toMatchObject({ text: 'The new user has unsaved edits.', canSave: false });
    await answerStay(q2.go);
    await button(w, 'Add user')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
  });

  it('a new API token asks without Save, and clears once made', async () => {
    const SCOPES = {
      reads: [{ scope: 'graph.read', label: 'Read the home graph', available: true }],
      families: [],
      actions: [],
      all: { scope: '*', label: 'Every action', available: true },
      default_days: 90,
      max_days: 365,
    };
    fakeFetch({
      'GET /api/tokens': { status: 200, body: { tokens: [] } },
      'GET /api/tokens/scopes': { status: 200, body: SCOPES },
      'POST /api/tokens': (b) => ({
        status: 201,
        body: { token: { id: 'tok_1', user_id: 'u1', username: 'owner', kind: 'api', created_at: '2026-11-01T00:00:00Z', expires_at: null, last_used_at: null, revoked_at: null, ...(b as object) }, secret: 'cdt_fake_secret_for_tests' },
      }),
    });
    const w = await open(TokensPane);
    await button(w, 'New token')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    await w.find('input[autocomplete="off"]').setValue('backup script');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The new token has unsaved edits.', canSave: false });
    await answerStay(q.go);
    await w.find('input[value="graph.read"]').setValue(true);
    await w.find('form').trigger('submit');
    await settle();
    expect(leaveBlocked()).toBe(false);
  });

  it('a spec typed in asks without Save', async () => {
    fakeFetch({ 'GET /api/specs/installed': { status: 200, body: { specs: [] } } });
    const w = await open(InstalledSpecs);
    await button(w, 'Add from a spec file')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    await w.find('textarea').setValue('apiVersion: chadash/v1alpha1\nkind: Integration\n');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The new spec has unsaved edits.', canSave: false });
    await answerStay(q.go);
  });

  it('a pasted Home file asks without Save', async () => {
    fakeFetch({});
    const w = await open(BackupPane);
    expect(leaveBlocked()).toBe(false);
    await w.find('textarea').setValue('apiVersion: chadash/v1\nkind: Home\n');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The Home file to import has unsaved edits.', canSave: false });
    await answerStay(q.go);
  });

  it('the step-up setting asks without Save', async () => {
    fakeFetch({ 'GET /api/settings/security': { status: 200, body: { posture: 'relaxed', step_up: 'passkey_or_password', levels: [] } } });
    const w = await open(StepUpSetting, { hasPasskey: true });
    expect(leaveBlocked()).toBe(false);
    const only = w.find('input[value="passkey_only"]');
    await only.setValue(true);
    await only.trigger('change');
    const q = await ask();
    expect(q).toMatchObject({ text: 'How destructive actions are confirmed has unsaved edits.', canSave: false });
    await answerStay(q.go);
  });

  it('Follow git asks without Save once the form differs from how it opened', async () => {
    fakeFetch({ 'GET /api/stacks/local/media/sync': { status: 200, body: { sync: null } } });
    const w = await open(StackSync, { node: 'local', stack: 'media', secretNames: [] });
    await button(w, 'Follow git')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    await w.find('input[type="url"]').setValue('https://git.lab.example/ops/stacks.git');
    const q = await ask();
    expect(q).toMatchObject({ text: 'Follow git for media has unsaved edits.', canSave: false });
    await answerStay(q.go);
  });

  it('a new webhook asks without Save', async () => {
    fakeFetch({ 'GET /api/stacks/hooks': { status: 200, body: { hooks: [] } }, 'GET /api/stacks': { status: 200, body: { nodes: [] } } });
    const w = await open(StackHooks);
    await button(w, 'New webhook')!.trigger('click');
    await settle();
    expect(leaveBlocked()).toBe(false);
    await w.find('input[type="url"]').setValue('https://git.lab.example/ops/stacks.git');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The new webhook has unsaved edits.', canSave: false });
    await answerStay(q.go);
  });

  it('a node named and no join token made asks without Save', async () => {
    fakeFetch({});
    const w = await open(AddNode);
    expect(leaveBlocked()).toBe(false);
    await w.find('input[maxlength="63"]').setValue('garage');
    const q = await ask();
    expect(q).toMatchObject({ text: 'The new node has unsaved edits.', canSave: false });
    await answerStay(q.go);
  });
});
