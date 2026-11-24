/**
 * Unsaved edits ask before every way out (lib/leave.ts): the router's
 * navigate and back, the browser's Back (popstate), Settings closing by Esc,
 * the scrim and the ×, its nav, and the tab closing. Save, Leave without
 * saving and Stay each do what they say. Also: the code editor's first Esc
 * stays in the editor (it never closes Settings), and a toast's Undo is
 * announced and reachable by keyboard while Settings (aria-modal, Tab
 * trapped) is open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import LeaveDialog from '../src/components/LeaveDialog.vue';
import Toasts from '../src/components/Toasts.vue';
import SettingsSheet from '../src/settings/SettingsSheet.vue';
import UiCodeEditor from '../src/ui/CodeEditor.vue';
import { askLeave, leaveBlocked, leavePrompt, useLeaveGuard } from '../src/lib/leave';
import { back, navigate, route, startRouter, syncRoute } from '../src/lib/router';
import { trapTab } from '../src/lib/trap';
import { fakeFetch } from './fake-fetch';
import { harness as makeHarness } from './harness';

startRouter();

/** Every mount, unmounted after each test: guards and Settings' key listeners go with them. */
const mounted: { unmount: () => void }[] = [];
function harness() {
  const h0 = makeHarness();
  const mountIn: typeof h0.mountIn = (c, p) => {
    const w = h0.mountIn(c, p);
    mounted.push(w);
    return w;
  };
  return { ...h0, mountIn };
}

const dirty = ref(false);
const saver = { fn: vi.fn(async () => true) };

/** A page with edits: guarded while `dirty`. */
const Editor = defineComponent({
  props: { canSave: { type: Boolean, default: true } },
  setup(props) {
    useLeaveGuard({
      when: () => dirty.value,
      what: () => 'media',
      ...(props.canSave ? { save: () => saver.fn() } : {}),
    });
    return () => h('textarea', { class: 'test-editor', 'aria-label': 'compose.yaml' });
  },
});

/** What the front page mounts: the dialog while a question is open. */
const Shell = defineComponent({
  props: { settings: Boolean, canSave: { type: Boolean, default: true }, guard: { type: Boolean, default: true } },
  setup(props) {
    return () => [
      props.guard ? h(Editor, { canSave: props.canSave }) : null,
      props.settings ? h(SettingsSheet) : null,
      h(Toasts),
      leavePrompt.value ? h(LeaveDialog) : null,
    ];
  },
});

async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  await flushPromises();
  await nextTick();
  await flushPromises();
}

const dialog = () => document.querySelector<HTMLDialogElement>('dialog.leave-dlg');
const byText = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);
const key = (el: EventTarget, k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
};

beforeEach(() => {
  // The panes ask the hub for their data; here every call is a 404.
  fakeFetch({});
  dirty.value = false;
  saver.fn = vi.fn(async () => true);
  navigate('/', { replace: true, force: true });
});
afterEach(async () => {
  dirty.value = false;
  // Close a question a test left open, so the next one starts clean.
  await leavePrompt.value?.answer('stay');
  for (const w of mounted.splice(0)) {
    try {
      w.unmount();
    } catch {
      // Already unmounted by the test.
    }
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('leave guard: the router', () => {
  it('navigate to another path asks; Stay stays, with focus on Stay first', async () => {
    const h0 = harness();
    h0.mountIn(Shell);
    navigate('/settings/general');
    await settle();
    expect(route.value.path).toBe('/settings/general');

    dirty.value = true;
    expect(leaveBlocked()).toBe(true);
    navigate('/settings/stacks');
    await settle();
    expect(route.value.path).toBe('/settings/general');
    expect(location.pathname).toBe('/settings/general');
    const d = dialog();
    expect(d?.textContent).toContain('media has unsaved edits.');
    expect(document.activeElement?.textContent?.trim()).toBe('Stay');
    expect([...d!.querySelectorAll('.dlg-foot button')].map((b) => b.textContent?.trim())).toEqual(['Leave without saving', 'Stay', 'Save']);

    byText('Stay')!.click();
    await settle();
    expect(dialog()).toBeNull();
    expect(route.value.path).toBe('/settings/general');
  });

  it('Leave without saving goes on; Save saves first, and a failed save stays', async () => {
    const h0 = harness();
    h0.mountIn(Shell);
    dirty.value = true;

    navigate('/settings/stacks');
    await settle();
    byText('Leave without saving')!.click();
    await settle();
    expect(route.value.path).toBe('/settings/stacks');
    expect(saver.fn).not.toHaveBeenCalled();

    saver.fn = vi.fn(async () => false);
    navigate('/settings/nodes');
    await settle();
    byText('Save')!.click();
    await settle();
    expect(saver.fn).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(route.value.path).toBe('/settings/stacks');

    saver.fn = vi.fn(async () => {
      dirty.value = false;
      return true;
    });
    navigate('/settings/nodes');
    await settle();
    byText('Save')!.click();
    await settle();
    expect(saver.fn).toHaveBeenCalledTimes(1);
    expect(route.value.path).toBe('/settings/nodes');
  });

  it('a guard that cannot save offers Leave and Stay only; Esc on the dialog means Stay', async () => {
    const h0 = harness();
    h0.mountIn(Shell, { canSave: false });
    dirty.value = true;
    navigate('/settings/stacks');
    await settle();
    expect(byText('Save')).toBeUndefined();
    expect(dialog()?.textContent).toContain('If you leave now');
    dialog()!.dispatchEvent(new Event('cancel', { cancelable: true }));
    await settle();
    expect(dialog()).toBeNull();
    expect(route.value.path).toBe('/');
  });

  it('a query change on the same path is not leaving; force skips the question', async () => {
    const h0 = harness();
    h0.mountIn(Shell);
    navigate('/settings/stacks', { force: true });
    dirty.value = true;
    navigate('/settings/stacks?secret=api_key');
    await settle();
    expect(dialog()).toBeNull();
    expect(route.value.query).toEqual({ secret: 'api_key' });
    navigate('/settings/nodes', { force: true });
    await settle();
    expect(dialog()).toBeNull();
    expect(route.value.path).toBe('/settings/nodes');
  });

  it('back() asks, and goes back only after Leave', async () => {
    const h0 = harness();
    h0.mountIn(Shell);
    navigate('/settings/general');
    dirty.value = true;
    back('/');
    await settle();
    expect(location.pathname).toBe('/settings/general');
    byText('Leave without saving')!.click();
    await settle();
    expect(location.pathname).toBe('/');
    expect(route.value.path).toBe('/');
  });

  it("the browser's Back (popstate) puts the entry back while it asks", async () => {
    const h0 = harness();
    h0.mountIn(Shell);
    navigate('/settings/general');
    dirty.value = true;
    history.back();
    await settle();
    expect(location.pathname).toBe('/settings/general');
    expect(route.value.path).toBe('/settings/general');
    expect(dialog()).not.toBeNull();

    byText('Stay')!.click();
    await settle();
    expect(location.pathname).toBe('/settings/general');

    history.back();
    await settle();
    byText('Leave without saving')!.click();
    await settle();
    expect(location.pathname).toBe('/');
    expect(route.value.path).toBe('/');
  });

  it('nothing unsaved: no question anywhere, and an unmounted guard is gone', async () => {
    const h0 = harness();
    const w = h0.mountIn(Shell);
    navigate('/settings/general');
    navigate('/settings/stacks');
    expect(route.value.path).toBe('/settings/stacks');
    expect(await askLeave()).toBe(true);
    dirty.value = true;
    expect(leaveBlocked()).toBe(true);
    w.unmount();
    expect(leaveBlocked()).toBe(false);
    navigate('/');
    expect(route.value.path).toBe('/');
  });

  it('beforeunload asks only while edits are unsaved', () => {
    const h0 = harness();
    h0.mountIn(Shell);
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    dirty.value = true;
    const unsaved = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unsaved);
    expect(unsaved.defaultPrevented).toBe(true);
  });
});

describe('leave guard: Settings', () => {
  async function openSettings() {
    const h0 = harness();
    navigate('/settings/general');
    syncRoute();
    h0.mountIn(Shell, { settings: true });
    await settle();
    expect(document.querySelector('.settings')).not.toBeNull();
    dirty.value = true;
    return h0;
  }

  it('Esc asks before Settings closes', async () => {
    await openSettings();
    key(document.querySelector('.settings')!, 'Escape');
    await settle();
    expect(dialog()?.textContent).toContain('media has unsaved edits.');
    expect(location.pathname).toBe('/settings/general');
    // Esc on the open dialog doesn't reach Settings: it stays, and so does the dialog's answer.
    byText('Stay')!.click();
    await settle();
    expect(location.pathname).toBe('/settings/general');
    expect(document.querySelector('.settings')).not.toBeNull();
  });

  it('the scrim asks, and Leave closes Settings', async () => {
    await openSettings();
    document.querySelector<HTMLElement>('.st-scrim')!.click();
    await settle();
    expect(dialog()).not.toBeNull();
    byText('Leave without saving')!.click();
    await settle();
    expect(location.pathname).toBe('/');
  });

  it('the × asks', async () => {
    await openSettings();
    document.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    await settle();
    expect(dialog()).not.toBeNull();
    byText('Stay')!.click();
    await settle();
    expect(location.pathname).toBe('/settings/general');
  });

  it('a nav click asks before the pane changes', async () => {
    await openSettings();
    const link = [...document.querySelectorAll<HTMLAnchorElement>('.st-nav a')].find((a) => a.textContent?.trim() === 'Account')!;
    link.click();
    await settle();
    expect(dialog()).not.toBeNull();
    expect(location.pathname).toBe('/settings/general');
    byText('Leave without saving')!.click();
    await settle();
    expect(location.pathname).toBe('/settings/account');
  });
});

describe("the code editor's Esc (#0)", () => {
  it('the first Esc stays in the editor; the second reaches the page', async () => {
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    const h0 = harness();
    const text = ref('a: 1');
    h0.mountIn(defineComponent({ setup: () => () => h(UiCodeEditor, { modelValue: text.value, 'onUpdate:modelValue': (v: string) => (text.value = v), language: 'yaml', 'aria-label': 'YAML' }) }));
    const ta = document.querySelector('textarea')!;
    ta.focus();
    const first = key(ta, 'Escape');
    expect(first.defaultPrevented).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    await nextTick();
    expect(document.querySelector('.ce-keys')?.textContent).toBe('Press Tab to move on.');
    const second = key(ta, 'Escape');
    expect(second.defaultPrevented).toBe(false);
    expect(outer).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', outer);
  });

  it('Esc then Tab in Settings leaves the editor and keeps Settings open', async () => {
    const h0 = harness();
    navigate('/settings/general');
    syncRoute();
    const text = ref('a: 1');
    h0.mountIn(
      defineComponent({
        setup: () => () => [h(SettingsSheet), h(UiCodeEditor, { modelValue: text.value, 'onUpdate:modelValue': (v: string) => (text.value = v), language: 'yaml', 'aria-label': 'YAML' })],
      }),
    );
    await settle();
    const ta = document.querySelector<HTMLTextAreaElement>('textarea.ce-ta')!;
    ta.focus();
    key(ta, 'Escape');
    await settle();
    expect(location.pathname).toBe('/settings/general');
    expect(document.querySelector('.settings')).not.toBeNull();
    // Tab now moves on (Settings' trap takes it from here) instead of indenting.
    key(ta, 'Tab');
    await nextTick();
    expect(text.value).toBe('a: 1');
  });

  it('a read-only editor lets Esc through at once', () => {
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    const h0 = harness();
    h0.mountIn(defineComponent({ setup: () => () => h(UiCodeEditor, { modelValue: 'a: 1', language: 'yaml', readonly: true, 'aria-label': 'YAML' }) }));
    key(document.querySelector('textarea')!, 'Escape');
    expect(outer).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', outer);
  });
});

describe('toasts while Settings is open (#9)', () => {
  async function withUndo() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h0 = harness();
    navigate('/settings/general');
    syncRoute();
    h0.mountIn(Shell, { settings: true, guard: false });
    await settle();
    const run = vi.fn();
    h0.ui.toast('Started: Stop media.', 'ok', 10_000, { label: 'Undo', run });
    await settle();
    return { h0, run };
  }

  it('the toast is inside the dialog, announced politely, and the page copy steps aside', async () => {
    await withUndo();
    const regions = document.querySelectorAll('.toasts');
    expect(regions.length).toBe(1);
    const region = regions[0]!;
    expect(region.closest('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toContain('Started: Stop media.');
    expect(region.querySelector('.sr')?.textContent).toMatch(/(Alt|Option)\+N reaches Undo\./);
  });

  it("Tab reaches Undo inside Settings' trap", async () => {
    await withUndo();
    const panel = document.querySelector<HTMLElement>('.settings')!;
    const undo = byText('Undo')!;
    const first = panel.querySelector<HTMLElement>('input, a, button')!;
    // Shift+Tab from the first stop wraps to the last ones: the toast's.
    first.focus();
    const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    trapTab(e, panel);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Dismiss');
    expect(panel.contains(undo)).toBe(true);
  });

  it('Alt+N moves focus to Undo; it stays past its time while focused, and Undo hands focus back', async () => {
    const { h0, run } = await withUndo();
    const start = document.querySelector<HTMLElement>('#st-find')!;
    start.focus();
    expect(key(start, 'n', { altKey: true, code: 'KeyN' }).defaultPrevented).toBe(true);
    const undo = byText('Undo')!;
    expect(document.activeElement).toBe(undo);

    vi.advanceTimersByTime(11_000);
    await nextTick();
    expect(h0.ui.state.toasts.length).toBe(0);
    expect(byText('Undo')).toBeDefined();

    byText('Undo')!.click();
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(start);
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('a held toast goes once focus leaves it', async () => {
    const { h0 } = await withUndo();
    byText('Undo')!.focus();
    vi.advanceTimersByTime(11_000);
    await nextTick();
    expect(h0.ui.state.toasts.length).toBe(0);
    expect(byText('Undo')).toBeDefined();
    document.querySelector<HTMLElement>('#st-find')!.focus();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(byText('Undo')).toBeUndefined();
  });

  it('Alt+N does nothing when no toast has a button', async () => {
    const h0 = harness();
    h0.mountIn(Shell, { guard: false });
    h0.ui.toast('Saved.');
    await settle();
    expect(key(document.body, 'n', { altKey: true, code: 'KeyN' }).defaultPrevented).toBe(false);
  });
});
