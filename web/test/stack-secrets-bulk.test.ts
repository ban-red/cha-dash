/**
 * Stack secrets: Show turns typed values into plain text (stored ones never
 * come back), and Edit in bulk reads `name=value` lines, saves them in one
 * request, and writes nothing while any line is wrong.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import StackSecrets from '../src/settings/StackSecrets.vue';
import { parseSecretBulk, secretBulkTemplate } from '../src/settings/stacks';
import { navigate } from '../src/lib/router';
import { axeViolations } from './axe';
import { fakeFetch } from './fake-fetch';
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

const hub = () =>
  fakeFetch({
    'GET /api/stacks/secrets': { status: 200, body: { secrets: [{ name: 'db_password', set: true }, { name: 'api_token', set: true }] } },
    'PUT /api/stacks/secrets': { status: 204 },
  });

describe('parseSecretBulk', () => {
  it('reads name=value lines, skips comments and blanks, keeps blank values unchanged', () => {
    const r = parseSecretBulk('# a comment\n\ndb_password=s3cr=et\napi_token=\nexport smtp.pass="quoted value"\nkey=\'x\'\r\n');
    expect(r.errors).toEqual([]);
    expect(r.set).toEqual({ db_password: 's3cr=et', 'smtp.pass': 'quoted value', key: 'x' });
  });

  it('names the line of a missing =, a bad name and a repeated name', () => {
    const r = parseSecretBulk('ok=1\njust words\n-bad=2\nok=3');
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 4]);
  });

  it('starts from every stored name with its value blank', () => {
    const t = secretBulkTemplate(['a', 'b']);
    expect(parseSecretBulk(t)).toEqual({ set: {}, errors: [] });
    expect(t).toContain('\na=\nb=\n');
  });
});

describe('StackSecrets', () => {
  it('Show values turns the value field into plain text and back', async () => {
    hub();
    const w = harness(docs(withIncidents)).mountIn(StackSecrets);
    await settle();
    const show = w.findAll('button').find((b) => b.text() === 'Show values')!;
    expect(show.attributes('aria-pressed')).toBe('false');
    await show.trigger('click');
    expect(w.find('.sks-fields input[autocomplete="new-password"]').attributes('type')).toBe('text');
    expect(show.attributes('aria-pressed')).toBe('true');
    await show.trigger('click');
    expect(w.find('.sks-fields input[autocomplete="new-password"]').attributes('type')).toBe('password');
  });

  it('Edit in bulk lists stored names, saves the filled ones in one request, and empties itself', async () => {
    const f = hub();
    const w = harness(docs(withIncidents)).mountIn(StackSecrets);
    await settle();
    await w.findAll('button').find((b) => b.text() === 'Edit in bulk')!.trigger('click');
    await settle();
    const ta = w.find('textarea.sks-bulk');
    expect(ta.classes()).toContain('masked');
    expect((ta.element as HTMLTextAreaElement).value).toContain('api_token=\ndb_password=');
    expect(document.activeElement).toBe(ta.element);
    expect(await axeViolations()).toEqual([]);

    await ta.setValue('db_password=fake-one\napi_token=\nnew.key=fake-two\n');
    await w.find('form[aria-labelledby="sks-bulk-h"] button[type="submit"]').trigger('submit');
    await settle();
    const put = f.last('PUT', '/api/stacks/secrets');
    expect(put?.body).toEqual({ secrets: { db_password: 'fake-one', 'new.key': 'fake-two' } });
    expect(w.find('textarea.sks-bulk').exists()).toBe(false);
  });

  it('writes nothing while a line is wrong, and says which', async () => {
    const f = hub();
    const w = harness(docs(withIncidents)).mountIn(StackSecrets);
    await settle();
    await w.findAll('button').find((b) => b.text() === 'Edit in bulk')!.trigger('click');
    await settle();
    await w.find('textarea.sks-bulk').setValue('good=1\nno equals here\n');
    await w.find('form[aria-labelledby="sks-bulk-h"]').trigger('submit');
    await settle();
    expect(f.last('PUT', '/api/stacks/secrets')).toBeUndefined();
    expect(w.text()).toContain('Line 2');
  });
});
