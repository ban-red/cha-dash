/**
 * Stack secrets, Edit in bulk: one masked field per secret with its name in
 * plain text, a paste box that reads .env lines into those fields (pasted
 * values never show), one all-or-nothing request, and a retry that works
 * after a failed or cancelled save. parseSecretBulk reads lines the way a
 * .env file does, and its help says exactly that.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import StackSecrets from '../src/settings/StackSecrets.vue';
import { SECRET_BULK_HELP, parseSecretBulk } from '../src/settings/stacks';
import { navigate } from '../src/lib/router';
import { axeViolations } from './axe';
import { fakeFetch, type Handler } from './fake-fetch';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';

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

const hub = (put: Handler | { status: number; body?: unknown } = { status: 204 }) =>
  fakeFetch({
    'GET /api/stacks/secrets': { status: 200, body: { secrets: [{ name: 'db_password', set: true }, { name: 'api_token', set: false, used_by: [{ node: 'local', stack: 'media' }] }] } },
    'PUT /api/stacks/secrets': put,
  });

async function openBulk() {
  const h = harness(docs(withIncidents));
  const w = h.mountIn(StackSecrets);
  await settle();
  await w.findAll('button').find((b) => b.text() === 'Edit in bulk')!.trigger('click');
  await settle();
  return { h, w };
}

const form = (w: VueWrapper) => w.find('form[aria-labelledby="sks-bulk-h"]');
const field = (w: VueWrapper, name: string) => {
  const label = form(w)
    .findAll('.sks-bulk-list label')
    .find((l) => l.text() === name)!;
  return form(w).find(`#${CSS.escape(label.attributes('for')!)}`);
};
const valueOf = (w: VueWrapper, name: string) => (field(w, name).element as HTMLInputElement).value;

function paste(w: VueWrapper, text: string): Event {
  const e = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'clipboardData', { value: { getData: (t: string) => (t === 'text/plain' ? text : '') } });
  form(w).find('textarea').element.dispatchEvent(e);
  return e;
}

describe('parseSecretBulk reads lines like a .env file', () => {
  it('skips comments, blanks and export; a blank value keeps what’s stored', () => {
    const r = parseSecretBulk('# a comment\n\ndb_password=s3cr=et\napi_token=\nexport smtp.pass="quoted value"\nkey=\'x\'\r\n');
    expect(r.errors).toEqual([]);
    expect(r.set).toEqual({ db_password: 's3cr=et', 'smtp.pass': 'quoted value', key: 'x' });
  });

  it('drops spaces around = and the value, and a # comment after a space', () => {
    const r = parseSecretBulk('a = hunter2\nb=abc # prod\nc=abc#not-a-comment\nd= #only a comment\ne =  two words  ');
    expect(r.errors).toEqual([]);
    expect(r.set).toEqual({ a: 'hunter2', b: 'abc', c: 'abc#not-a-comment', e: 'two words' });
  });

  it('keeps what’s inside quotes exactly, spaces, # and backslashes too', () => {
    const r = parseSecretBulk('a=" padded # kept "\nb=\'back\\slash\\n\' # note\nc = "x"  ');
    expect(r.errors).toEqual([]);
    expect(r.set).toEqual({ a: ' padded # kept ', b: 'back\\slash\\n', c: 'x' });
  });

  it('names the line of each problem and never repeats a value', () => {
    const r = parseSecretBulk('ok=1\njust words\n-bad=fake-v1\nok=3\nq="fake-v2\nr="fake-v3" junk\n=fake-v4');
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(r.errors.map((e) => e.message)).toEqual([
      'Write it as name=value.',
      '“-bad” isn’t a valid name. Start with a letter or digit, not “-”.',
      'ok is listed twice.',
      'The quote before q’s value isn’t closed.',
      'Only a # comment can follow r’s closing quote.',
      'There’s no name before the =.',
    ]);
    expect(r.errors.map((e) => e.message).join(' ')).not.toMatch(/fake-v/);
  });

  it('the help states each of those rules', () => {
    for (const rule of ['Spaces around the = and around the value are dropped', 'a # comment after a space', 'kept exactly, backslashes too', '“export”', 'A blank value leaves that secret as it is'])
      expect(SECRET_BULK_HELP).toContain(rule);
  });
});

describe('Edit in bulk', () => {
  it('lists every secret by name in plain text, with a masked field for each value', async () => {
    hub();
    const { w } = await openBulk();
    const labels = form(w).findAll('.sks-bulk-list label').map((l) => l.text());
    expect(labels).toEqual(['api_token', 'db_password']);
    expect(field(w, 'db_password').attributes('type')).toBe('password');
    expect(field(w, 'db_password').attributes('placeholder')).toBe('Keep the stored value');
    expect(document.activeElement).toBe(field(w, 'api_token').element);
    // No CSS-only masking anywhere: values sit in real password inputs.
    expect(w.find('.masked').exists()).toBe(false);
    const show = form(w).find('input[type="checkbox"]');
    expect(show.element.closest('label')!.textContent!.trim()).toBe('Show what I type');
    expect(show.attributes('aria-controls')!.split(' ')).toEqual([field(w, 'api_token').attributes('id'), field(w, 'db_password').attributes('id')]);
    await show.setValue(true);
    expect(field(w, 'db_password').attributes('type')).toBe('text');
    expect(await axeViolations()).toEqual([]);
  });

  it('pasted .env lines go straight into the fields and never show in the box', async () => {
    hub();
    const { w } = await openBulk();
    const e = paste(w, 'db_password = fake-one # prod\nnew.key="fake two"\nbad line\n');
    await settle();
    expect(e.defaultPrevented).toBe(true);
    expect((form(w).find('textarea').element as HTMLTextAreaElement).value).toBe('');
    expect(valueOf(w, 'db_password')).toBe('fake-one');
    expect(valueOf(w, 'new.key')).toBe('fake two');
    expect(form(w).text()).toContain('Filled in 2 values: db_password and new.key. new.key is new.');
    expect(form(w).text()).toContain('Line 3 of what you pasted: Write it as name=value.');
    expect(document.body.innerHTML).not.toContain('fake-one');
  });

  it('typed lines move up with Fill in; lines that don’t read stay in the box', async () => {
    hub();
    const { w } = await openBulk();
    await form(w).find('textarea').setValue('api_token=fake-typed\nno equals\n');
    await w.findAll('button').find((b) => b.text() === 'Fill in')!.trigger('click');
    await settle();
    expect(valueOf(w, 'api_token')).toBe('fake-typed');
    expect((form(w).find('textarea').element as HTMLTextAreaElement).value).toBe('no equals');
    expect(form(w).text()).toContain('Line 1: Write it as name=value.');
    // Save waits while the box still has text.
    await form(w).trigger('submit');
    await settle();
    expect(form(w).text()).toContain('The paste box still has text.');
  });

  it('saves the filled fields in one request and closes', async () => {
    const f = hub();
    const { h, w } = await openBulk();
    await field(w, 'db_password').setValue('fake-one');
    paste(w, 'new.key=fake-two');
    await settle();
    const submit = form(w).find('button[type="submit"]');
    expect(submit.text()).toBe('Save 2 secrets');
    await form(w).trigger('submit');
    await settle();
    expect(f.last('PUT', '/api/stacks/secrets')?.body).toEqual({ secrets: { db_password: 'fake-one', 'new.key': 'fake-two' } });
    expect(form(w).exists()).toBe(false);
    expect(h.ui.state.toasts.at(-1)?.text).toBe('Saved db_password and new.key. new.key is new.');
  });

  it('after a failed save the values are still there, and Save sends them again', async () => {
    let n = 0;
    const f = hub(() => (++n === 1 ? { status: 413, body: { error: { code: 'too_large', message: 'That’s over 64 KiB.' } } } : { status: 204 }));
    const { w } = await openBulk();
    await field(w, 'api_token').setValue('fake-token');
    await form(w).trigger('submit');
    await settle();
    expect(form(w).text()).toContain('That’s over 64 KiB. Your values are still in the fields');
    expect(valueOf(w, 'api_token')).toBe('fake-token');
    expect(form(w).find('button[type="submit"]').text()).toBe('Save 1 secret');
    await form(w).trigger('submit');
    await settle();
    expect(n).toBe(2);
    expect(f.last('PUT', '/api/stacks/secrets')?.body).toEqual({ secrets: { api_token: 'fake-token' } });
  });

  it('after a cancelled step-up it says nothing was saved, and Save works', async () => {
    let n = 0;
    hub(() => (++n === 1 ? { status: 403, body: { error: { code: 'step_up_required', message: 'Confirm it’s you first.' } } } : { status: 204 }));
    const { h, w } = await openBulk();
    await field(w, 'api_token').setValue('fake-token');
    await form(w).trigger('submit');
    await settle();
    h.ui.stepUpDone(false);
    await settle();
    expect(form(w).text()).toContain('Not saved. Your values are still in the fields: press Save to try again.');
    await form(w).trigger('submit');
    await settle();
    expect(n).toBe(2);
    expect(form(w).exists()).toBe(false);
  });

  it('writes nothing with no value typed, and Cancel empties it', async () => {
    const f = hub();
    const { w } = await openBulk();
    await form(w).trigger('submit');
    await settle();
    expect(form(w).text()).toContain('Type a value for at least one secret.');
    await field(w, 'api_token').setValue('fake-token');
    await w.findAll('button').find((b) => b.text() === 'Cancel')!.trigger('click');
    await settle();
    expect(form(w).exists()).toBe(false);
    expect(f.calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(document.activeElement?.textContent?.trim()).toBe('Edit in bulk');
  });
});
