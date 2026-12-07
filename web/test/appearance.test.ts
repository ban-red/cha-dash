import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { navigate } from '../src/lib/router';
import { boardDensity, currentTheme, loadAppearance, setTheme, textSize } from '../src/lib/theme';
import SettingsSheet from '../src/settings/SettingsSheet.vue';
import { axeViolations } from './axe';
import { fakeFetch } from './fake-fetch';
import { harness } from './harness';

const root = document.documentElement;
const boot = readFileSync('public/boot.js', 'utf8');
const keys = ['chadash.theme', 'chadash.text-size', 'chadash.density'];

function firstPaint(storage: Pick<Storage, 'getItem'> = localStorage) {
  const el = document.createElement('html');
  runInNewContext(boot, { window: { localStorage: storage }, document: { documentElement: el } });
  return el.dataset;
}

beforeEach(() => {
  for (const key of keys) localStorage.removeItem(key);
});

afterEach(() => {
  for (const key of keys) localStorage.removeItem(key);
  loadAppearance();
  delete root.dataset['textSize'];
  delete root.dataset['density'];
  navigate('/', { replace: true });
  vi.unstubAllGlobals();
});

it('applies saved appearance before first paint and falls back for invalid or unavailable storage', () => {
  localStorage.setItem('chadash.theme', 'paper');
  localStorage.setItem('chadash.text-size', 'larger');
  localStorage.setItem('chadash.density', 'compact');
  expect(firstPaint()).toMatchObject({
    theme: 'paper', surface: 'ruled', textSize: 'larger', density: 'compact',
  });
  loadAppearance();
  expect(root.dataset).toMatchObject(firstPaint());
  expect([currentTheme.value, textSize.value, boardDensity.value]).toEqual(['paper', 'larger', 'compact']);

  for (const key of keys) localStorage.setItem(key, 'invalid');
  const defaults = { theme: 'instrument-dark', textSize: 'default', density: 'comfortable' };
  expect(firstPaint()).toMatchObject(defaults);
  expect(firstPaint({ getItem() { throw new Error('storage blocked'); } })).toMatchObject(defaults);
  loadAppearance();
  expect(root.dataset).toMatchObject(defaults);
});

it('lets a viewer open Appearance, change the live page and return to the clock settings', async () => {
  const api = fakeFetch({});
  const h = harness();
  h.session.state.user = { id: 'u1', username: 'kim', role: 'viewer' };
  navigate('/settings/general');
  const sheet = h.mountIn(SettingsSheet);
  const styles = document.createElement('style');
  try {
    expect(document.querySelector('.st-pane')?.textContent).toContain('Time format');
    document.querySelector<HTMLAnchorElement>('a[href="/settings/general/appearance"]')!.click();
    await flushPromises();
    expect(location.pathname).toBe('/settings/general/appearance');
    expect(document.querySelector('a[href="/settings/general/appearance"]')?.getAttribute('aria-current')).toBe('page');
    expect(await axeViolations()).toEqual([]);

    styles.textContent = readFileSync('../design/tokens/dist/tokens.css', 'utf8') + readFileSync('src/styles/base.css', 'utf8');
    document.head.append(styles);
    expect(getComputedStyle(document.body).fontSize).toBe('14px');
    expect(getComputedStyle(root).getPropertyValue('--gutter')).toBe('12px');

    function select(selector: string) {
      const option = document.querySelector<HTMLInputElement>(selector)!;
      option.checked = true;
      option.dispatchEvent(new Event('change', { bubbles: true }));
    }

    select('input[value="oled"]');
    select('input[value="large"]');
    select('input[value="compact"]');
    expect(currentTheme.value).toBe('oled');
    expect(root.dataset).toMatchObject({ theme: 'oled', textSize: 'large', density: 'compact' });
    expect(getComputedStyle(document.body).fontSize).toBe('16.1px');
    expect(getComputedStyle(root).getPropertyValue('--gutter')).toBe('8px');

    // The existing quick theme picker uses the same setter.
    setTheme('paper');
    await flushPromises();
    expect(document.querySelector<HTMLInputElement>('input[value="paper"]')?.checked).toBe(true);
    expect(root.dataset).toMatchObject({ theme: 'paper', textSize: 'large', density: 'compact' });
    expect(firstPaint()).toMatchObject({ theme: 'paper', textSize: 'large', density: 'compact' });
    expect(api.calls).toEqual([]);

    document.querySelector<HTMLAnchorElement>('.general-tabs a[href="/settings/general"]')!.click();
    await flushPromises();
    expect(document.querySelector('.st-pane')?.textContent).toContain('Time format');
  } finally {
    styles.remove();
    sheet.unmount();
  }
});
