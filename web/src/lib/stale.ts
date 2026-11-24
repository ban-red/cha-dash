/**
 * A tab left open through an update runs last release's code, and its next
 * lazy chunk is gone from the hub (a 404). Vite says so with
 * `vite:preloadError`: reload once instead of failing. main.ts arms it at
 * start, so every tab recovers, however the hub was updated (Settings →
 * Updates in another tab or device, a webhook deploy, the CLI).
 *
 * Once per page load, and not again within a minute of the last such
 * reload (kept in sessionStorage), so a chunk that is missing for another
 * reason can't reload the tab in a loop.
 */

/** Indirection, so tests can see a reload without leaving the page. */
export const page = { reload: (): void => location.reload() };

const KEY = 'chadash.staleReload';
const QUIET_MS = 60_000;

const armed = new WeakSet<object>();

function reloadedJustNow(now: number): boolean {
  try {
    const at = Number(sessionStorage.getItem(KEY));
    return Number.isFinite(at) && at > 0 && now - at < QUIET_MS;
  } catch {
    return false;
  }
}

function markReload(now: number): void {
  try {
    sessionStorage.setItem(KEY, String(now));
  } catch {
    // No storage: the once-per-load guard still holds.
  }
}

export function reloadOnStaleChunks(target: Pick<Window, 'addEventListener'> = window, now: () => number = Date.now): void {
  if (armed.has(target)) return;
  armed.add(target);
  let done = false;
  target.addEventListener('vite:preloadError', (e: Event) => {
    if (done) return;
    done = true;
    const t = now();
    // Reloaded for this a moment ago and still missing: let the error show.
    if (reloadedJustNow(t)) return;
    e.preventDefault();
    markReload(t);
    page.reload();
  });
}
