/**
 * Unsaved edits ask before they're lost. A component with edits calls
 *
 *   useLeaveGuard({ when: () => dirty.value, what: () => 'media', save: saveDraft });
 *
 * in its setup; the guard goes when it unmounts. While `when()` is true,
 * every way out asks first:
 *
 * - `navigate()` to another path and `back()` (lib/router.ts). That covers
 *   the Settings sheet closing (Esc, the scrim, the ×), the Settings nav and
 *   the command bar, which all go through the router.
 * - The browser's Back and Forward (popstate): the router puts the entry
 *   back, asks, and goes on only after Leave or Save.
 * - The tab closing or reloading (beforeunload): the browser asks in its
 *   own words.
 *
 * The question is one dialog (components/LeaveDialog.vue, mounted by the
 * front page while `leavePrompt` is set): "<what> has unsaved edits." with
 * Save (when the guard can save; it leaves once the save resolves true),
 * Leave without saving, and Stay, which has focus and is what Esc does.
 * If the dialog's chunk can't load, `askWithoutDialog` asks with the
 * browser's confirm (lib/leave-dialog.ts).
 *
 * No Vue component imports here beyond the lifecycle hook, so the router
 * (in the initial bundle) stays small.
 */
import { getCurrentInstance, onBeforeUnmount, shallowRef } from 'vue';

export interface LeaveGuard {
  /** True while there is something to lose. */
  when: () => boolean;
  /** What has the edits, as the dialog's sentence opens: "media", "The new stack". */
  what: () => string;
  /** Saves the edits; resolves true when they're safe, so leaving can go on. */
  save?: () => Promise<boolean>;
}

export type LeaveAnswer = 'save' | 'leave' | 'stay';

/** The open question, for LeaveDialog. */
export interface LeavePrompt {
  /** The dialog's sentence: "media has unsaved edits." */
  text: string;
  /** Offer Save. */
  canSave: boolean;
  /** Answer it. Save runs the guards' saves first and leaves only when they all succeed. */
  answer: (a: LeaveAnswer) => Promise<void>;
}

const guards: LeaveGuard[] = [];

export const leavePrompt = shallowRef<LeavePrompt | null>(null);

function blocking(): LeaveGuard[] {
  return guards.filter((g) => {
    try {
      return g.when();
    } catch {
      return false;
    }
  });
}

/** Some guard has unsaved edits: an exit now would ask first. */
export function leaveBlocked(): boolean {
  return blocking().length > 0;
}

/** "media has unsaved edits." The names are used as given: a stack's name keeps its case. */
function sentence(names: string[]): string {
  if (names.length < 2) return `${names[0] || 'This page'} has unsaved edits.`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} have unsaved edits.`;
}

let asking: Promise<boolean> | null = null;

/**
 * Ask whether to leave: resolves true at once when nothing is unsaved,
 * otherwise opens the dialog and resolves with the answer (true: go on).
 * A second exit while the dialog is open is refused rather than queued.
 */
export function askLeave(): Promise<boolean> {
  const open = blocking();
  if (!open.length) return Promise.resolve(true);
  if (asking) return Promise.resolve(false);
  asking = new Promise<boolean>((resolve) => {
    const finish = (go: boolean): void => {
      leavePrompt.value = null;
      asking = null;
      resolve(go);
    };
    const saves = open.map((g) => g.save);
    const canSave = saves.every((s) => typeof s === 'function');
    leavePrompt.value = {
      text: sentence(open.map((g) => g.what())),
      canSave,
      async answer(a) {
        if (a === 'stay') return finish(false);
        if (a === 'leave') return finish(true);
        if (!canSave) return;
        let ok = true;
        for (const s of saves) {
          try {
            ok = (await s!()) === true;
          } catch {
            ok = false;
          }
          if (!ok) break;
        }
        // A failed save stays, so its own error shows where the edits are.
        finish(ok);
      },
    };
  });
  return asking;
}

/**
 * The dialog couldn't be shown (its chunk failed to load: a network error,
 * or a hub updated from another tab): ask with the browser's own confirm
 * instead, so a way out is never refused without a word. No confirm (or it
 * throws) means Stay, which keeps the edits.
 */
export function askWithoutDialog(): void {
  const p = leavePrompt.value;
  if (!p) return;
  let go = false;
  try {
    go = typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(`${p.text} Leave without saving them?`);
  } catch {
    go = false;
  }
  void p.answer(go ? 'leave' : 'stay');
}

function onBeforeUnload(e: BeforeUnloadEvent): void {
  if (!leaveBlocked()) return;
  e.preventDefault();
  // Older engines want returnValue set; the browser shows its own words.
  e.returnValue = '';
}

let listening = false;

/** Guard a component's unsaved edits until it unmounts (see the header). */
export function useLeaveGuard(opts: LeaveGuard): void {
  guards.push(opts);
  if (!listening && typeof window !== 'undefined') {
    listening = true;
    window.addEventListener('beforeunload', onBeforeUnload);
  }
  const drop = (): void => {
    const i = guards.indexOf(opts);
    if (i >= 0) guards.splice(i, 1);
  };
  if (getCurrentInstance()) onBeforeUnmount(drop);
}
