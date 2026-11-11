/**
 * Warnings someone hid on this device. A hidden warning stays out of Needs
 * attention and the home briefing for as long as it is only a warning
 * (severity `attention`); once it turns critical (`down`) it shows again,
 * and it goes back to hidden if it eases to a warning. The tile and the
 * Inbox still show it, marked hidden, with "Show again".
 *
 * Kept in localStorage like the tile views: a per-device convenience, not
 * something the hub or other viewers see. The key is the kind of problem
 * and what it's about, so a warning that resolves and returns stays hidden.
 *
 * Dismissed is the shorter promise, for anything in Needs attention, critical
 * ones too: out of Needs attention and the briefing until the next sign-in.
 * The sign-in page clears it (stores/session.ts), however the session ended.
 * A warning dismissed that turns critical shows again. Also localStorage, so
 * it holds across reloads and tabs of the same session.
 */
import { reactive } from 'vue';
import type { Incident } from '../model/types';

export const MUTED_KEY = 'chadash.muted';
export const DISMISSED_KEY = 'chadash.dismissed';

function read(): Set<string> {
  try {
    const v: unknown = JSON.parse(globalThis.localStorage?.getItem(MUTED_KEY) ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Dismissed until the next sign-in: key → the severity it had when dismissed. */
function readDismissed(): Map<string, string> {
  try {
    const v: unknown = JSON.parse(globalThis.localStorage?.getItem(DISMISSED_KEY) ?? '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return new Map();
    return new Map(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return new Map();
  }
}

const state = reactive({ keys: read(), dismissed: readDismissed() });

function saveDismissed(): void {
  try {
    if (state.dismissed.size) globalThis.localStorage?.setItem(DISMISSED_KEY, JSON.stringify(Object.fromEntries(state.dismissed)));
    else globalThis.localStorage?.removeItem(DISMISSED_KEY);
  } catch {
    /* blocked storage: it holds until the page closes */
  }
}

function save(): void {
  try {
    globalThis.localStorage?.setItem(MUTED_KEY, JSON.stringify([...state.keys]));
  } catch {
    /* private window or blocked storage: it holds until the page closes */
  }
}

export const muteKey = (i: Incident) => `${i.scenario ?? i.title}|${i.target}`;

/** A warning can be hidden; a down (critical) problem, a repair and an approval can't. */
export const canMute = (i: Incident) => i.class === 'problem' && i.severity === 'attention';

/** Hidden now: marked hidden, and still only a warning. */
export const isMuted = (i: Incident) => canMute(i) && state.keys.has(muteKey(i));

/** Marked hidden, whatever its severity is at the moment. */
export const isMarked = (i: Incident) => state.keys.has(muteKey(i));

export function mute(i: Incident): void {
  state.keys.add(muteKey(i));
  save();
}

export function unmute(i: Incident): void {
  state.keys.delete(muteKey(i));
  save();
}

/** Anything in Needs attention can be dismissed until the next sign-in. */
export const canDismiss = (i: Incident) => i.status !== 'resolved';

/** Dismissed for this sign-in, unless it got worse since: a dismissed warning that turns critical shows again. */
export function isDismissed(i: Incident): boolean {
  const was = state.dismissed.get(muteKey(i));
  if (was === undefined) return false;
  return !(was !== 'down' && i.severity === 'down');
}

/** Out of Needs attention and the briefing: hidden for good, or dismissed for this sign-in. */
export const isHiddenNow = (i: Incident) => isMuted(i) || isDismissed(i);

export function dismiss(i: Incident): void {
  state.dismissed.set(muteKey(i), i.severity);
  saveDismissed();
}

export function undismiss(i: Incident): void {
  state.dismissed.delete(muteKey(i));
  saveDismissed();
}

/** A new sign-in: every dismissal ends. Hidden-for-good warnings stay hidden. */
export function clearDismissed(): void {
  if (!state.dismissed.size) return;
  state.dismissed = new Map();
  saveDismissed();
}

/** For tests: forget what was hidden and read storage again. */
export function resetMuted(): void {
  state.keys = read();
  state.dismissed = readDismissed();
}
