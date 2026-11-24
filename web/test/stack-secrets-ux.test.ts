/**
 * Stack secrets, reworked around where each one is used: rows name the
 * stacks (and unset referenced names show as rows), Set and Replace edit in
 * the row, Add a secret says whether a name is new, Delete names what breaks
 * and handles the hub's 409 secret_in_use, a cancelled step-up keeps the
 * typed value, a failed or missing list hides every form, and ?secret=<name>
 * opens that row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import StackSecrets from '../src/settings/StackSecrets.vue';
import { navigate } from '../src/lib/router';
import { leaveBlocked } from '../src/lib/leave';
import { secretNameKind, secretNameProblem, type StackSecret } from '../src/settings/stacks';
import { axeViolations } from './axe';
import { fakeFetch, type Handler } from './fake-fetch';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';

type Routes = Record<string, Handler | { status: number; body?: unknown }>;

beforeEach(() => navigate('/', { replace: true }));
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
  await flushPromises();
}

const MEDIA = { node: 'local', node_name: 'Local', stack: 'media' };
const DNS = { node: 'edge', stack: 'dns' };
const LIST = [
  { name: 'api_key', set: false, used_by: [MEDIA] },
  { name: 'db_password', set: true, updated_at: '2026-10-03T10:00:00Z', used_by: [MEDIA, DNS] },
  { name: 'old_token', set: true },
];

const step = { status: 403, body: { error: { code: 'step_up_required', message: 'Confirm it’s you first.' } } };
const inUse = (stacks: { node: string; stack: string }[]) => ({
  status: 409,
  body: { error: { code: 'secret_in_use', message: `${stacks.map((s) => s.stack).join(' and ')} use db_password.` }, stacks },
});

function hub(over: Routes = {}, list: unknown[] = LIST) {
  return fakeFetch({ 'GET /api/stacks/secrets': { status: 200, body: { secrets: list } }, ...over });
}

async function mount(path = '/settings/stacks') {
  navigate(path, { replace: true });
  const h = harness(docs(withIncidents));
  const w = h.mountIn(StackSecrets);
  await settle();
  return { h, w };
}

const active = () => document.activeElement as HTMLElement | null;
const words = (el: DOMWrapper<Element> | Element) => ((el instanceof Element ? el : el.element).textContent ?? '').replace(/\s+/g, ' ').trim();
const row = (w: VueWrapper, name: string) => w.findAll('.sks-list > li').find((li) => li.find('.t').text() === name)!;
const btn = (w: VueWrapper, label: string) => w.find(`button[aria-label="${label}"]`);
const byText = (w: VueWrapper, text: string) => w.findAll('button').find((b) => b.text() === text)!;

async function press(el: DOMWrapper<Element>): Promise<void> {
  (el.element as HTMLElement).focus();
  (el.element as HTMLElement).click();
  await settle();
}

describe('the list says where each secret is used', () => {
  it('names the stacks, links them, and shows referenced names that aren’t set', async () => {
    hub();
    const { w } = await mount();
    expect(words(row(w, 'db_password').find('.sks-use'))).toMatch(/^set · changed .+ · Used by media on Local, dns on edge$/);
    expect(words(row(w, 'old_token').find('.sks-use'))).toBe('set · Not used by any stack');
    expect(words(row(w, 'api_key').find('.sks-use'))).toBe('not set · media on Local needs it');
    const link = row(w, 'db_password').find('a');
    expect(link.attributes('href')).toBe('/settings/stacks/local/media');
    // Nothing stored, nothing to delete: an unset row offers Set only.
    expect(btn(w, 'Delete api_key').exists()).toBe(false);
    expect(btn(w, 'Set api_key').exists()).toBe(true);
    expect(await axeViolations()).toEqual([]);
  });
});

describe('Set and Replace edit in the row', () => {
  it('opens a field labelled with the secret’s name, saves, and hands focus back to the row', async () => {
    const f = hub({ 'PUT /api/stacks/secrets/db_password': { status: 204 } });
    const { h, w } = await mount();
    const replace = btn(w, 'Replace db_password');
    await press(replace);
    expect(replace.attributes('aria-expanded')).toBe('true');
    const form = row(w, 'db_password').find('form.sks-edit');
    const input = form.find('input[autocomplete="new-password"]');
    expect(active()).toBe(input.element);
    expect(words(form.find(`label[for="${input.attributes('id')}"]`))).toBe('New value for db_password');
    expect(input.attributes('type')).toBe('password');
    expect(await axeViolations()).toEqual([]);

    await input.setValue('fake-rotated-value');
    await form.trigger('submit');
    await settle();
    expect(f.last('PUT', '/api/stacks/secrets/db_password')?.body).toEqual({ value: 'fake-rotated-value' });
    expect(row(w, 'db_password').find('form.sks-edit').exists()).toBe(false);
    expect(active()?.getAttribute('aria-label')).toBe('Replace db_password');
    expect(h.ui.state.toasts.at(-1)?.text).toBe('Saved db_password. media on Local and dns on edge use it from the next deploy.');
    expect(document.body.innerHTML).not.toContain('fake-rotated-value');
  });

  it('Cancel closes it, sends nothing, and returns focus to the row’s button', async () => {
    const f = hub();
    const { w } = await mount();
    await press(btn(w, 'Set api_key'));
    await row(w, 'api_key').find('input[type="password"]').setValue('typed-then-cancelled');
    await press(byText(w, 'Cancel'));
    expect(row(w, 'api_key').find('form').exists()).toBe(false);
    expect(active()?.getAttribute('aria-label')).toBe('Set api_key');
    expect(f.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a typed value that isn’t saved guards leaving, until Cancel clears it', async () => {
    hub();
    const { w } = await mount();
    expect(leaveBlocked()).toBe(false);
    await press(btn(w, 'Set api_key'));
    await row(w, 'api_key').find('input[type="password"]').setValue('typed-not-saved');
    expect(leaveBlocked()).toBe(true);
    await press(byText(w, 'Cancel'));
    expect(leaveBlocked()).toBe(false);
    w.unmount();
  });

  it('an empty value is refused on the field itself, with focus on it', async () => {
    const f = hub();
    const { w } = await mount();
    await press(btn(w, 'Set api_key'));
    await row(w, 'api_key').find('form').trigger('submit');
    await settle();
    const input = row(w, 'api_key').find('input[type="password"]');
    expect(input.attributes('aria-invalid')).toBe('true');
    expect(words(row(w, 'api_key').find('form [role="alert"]'))).toBe('Type the value for api_key.');
    expect(active()).toBe(input.element);
    expect(f.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a cancelled step-up keeps the typed value and says it wasn’t saved; Save then works', async () => {
    let n = 0;
    const f = hub({ 'PUT /api/stacks/secrets/api_key': () => (++n === 1 ? step : { status: 204 }) });
    const { h, w } = await mount();
    await press(btn(w, 'Set api_key'));
    const input = row(w, 'api_key').find('input[type="password"]');
    await input.setValue('fake-api-key');
    await row(w, 'api_key').find('form').trigger('submit');
    await settle();
    expect(h.ui.state.stepUp?.reason).toBe('Set the stack secret api_key');
    h.ui.stepUpDone(false);
    await settle();
    expect((input.element as HTMLInputElement).value).toBe('fake-api-key');
    expect(words(row(w, 'api_key').find('form [role="alert"]'))).toMatch(/^Not saved\. The value is still in the field/);

    await row(w, 'api_key').find('form').trigger('submit');
    await settle();
    expect(n).toBe(2);
    expect(f.last('PUT', '/api/stacks/secrets/api_key')?.body).toEqual({ value: 'fake-api-key' });
  });

  it('Show what I type is a checkbox with a fixed label, beside the field it shows', async () => {
    hub();
    const { w } = await mount();
    await press(btn(w, 'Replace db_password'));
    const form = row(w, 'db_password').find('form');
    const input = form.find('input[autocomplete="new-password"]');
    const show = form.find('input[type="checkbox"]');
    expect(words(show.element.closest('label')!)).toBe('Show what I type');
    expect(show.attributes('aria-controls')).toBe(input.attributes('id'));
    await show.setValue(true);
    expect(input.attributes('type')).toBe('text');
    await show.setValue(false);
    expect(input.attributes('type')).toBe('password');
    // No header toggle that sounds like it reveals stored values.
    expect(w.findAll('button').some((b) => /show values/i.test(b.text()))).toBe(false);
  });
});

describe('Add a secret', () => {
  it('says as you type whether the name is new, replaces one, or differs only in case', async () => {
    hub();
    const { w } = await mount();
    const form = w.find('form.sks-form');
    expect(words(form.find('#sks-add-h'))).toBe('Add a secret');
    const name = form.find('input[placeholder="db_password"]');
    const hint = () => words(form.find(`#${name.attributes('aria-describedby')!}`));
    const submit = form.find('button[type="submit"]');

    expect(hint()).toContain('case-sensitive');
    await name.setValue('db_password');
    expect(hint()).toBe('db_password is stored already. Saving replaces its value, used by media on Local and dns on edge.');
    expect(submit.text()).toBe('Replace secret');
    await name.setValue('DB_Password');
    expect(hint()).toBe('New secret. Names are case-sensitive, so this isn’t db_password.');
    expect(submit.text()).toBe('Save secret');
    await name.setValue('api_key');
    expect(hint()).toBe('New. media on Local needs it.');
    await name.setValue('smtp.pass');
    expect(hint()).toBe('New secret. No stack uses smtp.pass yet.');
    expect(words(form.find('.sr[role="status"]'))).toBe('New secret.');
    await name.setValue('my key');
    expect(hint()).toContain('spaces can’t be in a name.');
    expect(name.attributes('aria-invalid')).toBe('true');
  });

  it('refuses an invalid name in plain words, with focus on Name, and sends nothing', async () => {
    const f = hub();
    const { w } = await mount();
    const form = w.find('form.sks-form');
    await form.find('input[placeholder="db_password"]').setValue('-bad');
    await form.find('input[type="password"]').setValue('fake');
    await form.trigger('submit');
    await settle();
    expect(active()).toBe(form.find('input[placeholder="db_password"]').element);
    expect(form.text()).toContain('Start with a letter or digit, not “-”.');
    expect(f.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a cancelled step-up keeps the value and says so', async () => {
    hub({ 'PUT /api/stacks/secrets/smtp.pass': step });
    const { h, w } = await mount();
    const form = w.find('form.sks-form');
    await form.find('input[placeholder="db_password"]').setValue('smtp.pass');
    const value = form.find('input[type="password"]');
    await value.setValue('fake-smtp');
    await form.trigger('submit');
    await settle();
    h.ui.stepUpDone(false);
    await settle();
    expect((value.element as HTMLInputElement).value).toBe('fake-smtp');
    expect(form.text()).toContain('Not saved. The value is still in the field: press Save to try again.');
  });

  it('the name rule and kinds, as functions', () => {
    const known: StackSecret[] = [{ name: 'db_password', set: true, used_by: [] }];
    expect(secretNameProblem('ok.name-1_x')).toBe('');
    expect(secretNameProblem('a'.repeat(65))).toBe('That’s 65 characters. Names are up to 64.');
    expect(secretNameProblem('a/b')).toMatch(/^“\/” can’t be in a name\./);
    expect(secretNameKind('', known)).toEqual({ kind: 'empty' });
    expect(secretNameKind('DB_PASSWORD', known).kind).toBe('twin');
    expect(secretNameKind('db_password', known).kind).toBe('stored');
    expect(secretNameKind('fresh', known).kind).toBe('new');
  });
});

describe('Delete names what breaks', () => {
  it('names the stacks; the hub’s 409 for those same stacks goes ahead with force', async () => {
    let list: unknown[] = LIST;
    const f = hub({
      'GET /api/stacks/secrets': () => ({ status: 200, body: { secrets: list } }),
      'DELETE /api/stacks/secrets/db_password': inUse([MEDIA, DNS]),
      'DELETE /api/stacks/secrets/db_password?force=1': () => {
        // Still referenced, so it comes back as "not set".
        list = LIST.map((s) => (s.name === 'db_password' ? { name: 'db_password', set: false, used_by: [MEDIA, DNS] } : s));
        return { status: 204 };
      },
    });
    const { h, w } = await mount();
    await press(btn(w, 'Delete db_password'));
    const confirm = w.find('.sks-confirm');
    expect(words(confirm)).toContain('media on Local and dns on edge use it: the next deploy, Start, Update or roll back of each fails until it’s set again.');
    expect(active()?.textContent?.trim()).toBe('Cancel');
    await press(confirm.find('.btn.danger'));
    expect(f.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/api/stacks/secrets/db_password', '/api/stacks/secrets/db_password?force=1']);
    expect(h.ui.state.toasts.at(-1)?.text).toBe('Deleted db_password. media on Local and dns on edge won’t deploy until it’s set again.');
    // The row stays as "not set", and focus lands on its Set button.
    expect(active()?.getAttribute('aria-label')).toBe('Set db_password');
  });

  it('a 409 naming a stack the confirm didn’t shows the hub’s sentence and offers Delete anyway', async () => {
    const f = hub({
      'DELETE /api/stacks/secrets/old_token': inUse([{ node: 'edge', stack: 'vpn' }]),
      'DELETE /api/stacks/secrets/old_token?force=1': { status: 204 },
    });
    const { w } = await mount();
    await press(btn(w, 'Delete old_token'));
    expect(words(w.find('.sks-confirm'))).toContain('No stack uses it.');
    await press(w.find('.sks-confirm .btn.danger'));
    expect(f.calls.filter((c) => c.method === 'DELETE').length).toBe(1);
    expect(words(w.find('.sks-confirm [role="alert"]'))).toBe('vpn use db_password. The value can’t be read back.');
    const anyway = w.find('.sks-confirm .btn.danger');
    expect(anyway.text()).toBe('Delete anyway');
    await press(anyway);
    expect(f.last('DELETE', '/api/stacks/secrets/old_token?force=1')).toBeDefined();
  });

  it('after a delete that removes the row, focus moves to the neighbouring row', async () => {
    let list: unknown[] = LIST;
    hub({
      'GET /api/stacks/secrets': () => ({ status: 200, body: { secrets: list } }),
      'DELETE /api/stacks/secrets/old_token': () => {
        list = LIST.filter((s) => s.name !== 'old_token');
        return { status: 204 };
      },
    });
    const { w } = await mount();
    await press(btn(w, 'Delete old_token'));
    await press(w.find('.sks-confirm .btn.danger'));
    expect(active()?.getAttribute('aria-label')).toBe('Replace db_password');
  });
});

describe('when the list can’t load', () => {
  it('a hub with no stacks API (404) gets one plain sentence and no forms', async () => {
    fakeFetch({ 'GET /api/stacks/secrets': { status: 404, body: { error: { code: 'not_found', message: 'no such endpoint' } } } });
    const { w } = await mount();
    expect(w.text()).not.toContain('no such endpoint');
    expect(words(w.findAll('.st-note > span').at(-1)!)).toBe('This hub doesn’t keep stack secrets, so there’s nothing to set here.');
    expect(w.find('[role="alert"]').exists()).toBe(false);
    expect(w.findAll('form').length).toBe(0);
    expect(w.findAll('input').length).toBe(0);
    expect(w.findAll('button').map((b) => b.text())).toEqual(['Try again']);
  });

  it('any other failure says so plainly, hides the forms, and Try again loads the list', async () => {
    let n = 0;
    fakeFetch({ 'GET /api/stacks/secrets': () => (++n === 1 ? { status: 500, body: { error: { code: 'internal', message: 'sql: database is locked' } } } : { status: 200, body: { secrets: LIST } }) });
    const { w } = await mount();
    expect(words(w.findAll('.st-note.bad > span').at(-1)!)).toBe('Stack secrets couldn’t be loaded.');
    expect(w.findAll('form').length).toBe(0);
    await press(byText(w, 'Try again'));
    expect(w.find('.sks-list').exists()).toBe(true);
    expect(w.find('form.sks-form').exists()).toBe(true);
  });
});

describe('?secret=<name>', () => {
  it('opens that secret’s row in set mode with the value field focused', async () => {
    hub();
    const { w } = await mount('/settings/stacks?secret=api_key');
    const form = row(w, 'api_key').find('form.sks-edit');
    expect(form.exists()).toBe(true);
    expect(active()).toBe(form.find('input[type="password"]').element);
  });

  it('a name the list doesn’t have fills in Add a secret', async () => {
    hub();
    const { w } = await mount('/settings/stacks?secret=smtp.pass');
    const form = w.find('form.sks-form');
    expect((form.find('input[placeholder="db_password"]').element as HTMLInputElement).value).toBe('smtp.pass');
    expect(active()).toBe(form.find('input[type="password"]').element);
  });
});
