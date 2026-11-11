/**
 * Who is signed in, and which door the app shows: first-run setup, sign-in,
 * or the front page. Plain Vue reactivity; no store library.
 *
 * Offline: when the hub can't be reached at start-up but this device kept a
 * last-known snapshot (lib/snapshot.ts, written while signed in), the front
 * page opens on it under the offline banner. The session is confirmed with
 * the hub as soon as the realtime socket is back; signing out deletes the
 * snapshot.
 *
 * First paint: when the hub inlined a snapshot into index.html
 * (lib/inline.ts), it checked the session to do so, so the app starts
 * signed in with no request at all, and the front page renders from it.
 */
import { inject, provide, reactive, watch, type InjectionKey } from 'vue';
import { clearDismissed } from './muted';
import { ApiError, api, IP_BANNED_MESSAGE } from '../lib/api';
import type { InlineSnapshot } from '../lib/inline';
import type { Snapshot } from '../lib/snapshot';
import type { PublicSignIn } from '../settings/signin';

export interface User {
  id: string;
  username: string;
  role: string;
}

export type SessionPhase = 'loading' | 'setup' | 'login' | 'ready' | 'unreachable';

export interface SessionState {
  phase: SessionPhase;
  user: User | undefined;
  /** Why the hub couldn't be asked, in `unreachable`. */
  error: string;
  /**
   * The hub offers one-click dev login (a `-tags devlogin` build, as `bun run dev`
   * makes). Only ever true in the Vite dev server; the button is src/dev/.
   */
  devLogin: boolean;
  /**
   * The hub is the public demo (`GET /api/setup` → `public_demo`): visitors
   * are signed in as its operator with `POST /api/auth/demo`, never shown a
   * sign-in form.
   */
  publicDemo: boolean;
  /** Just created the owner: offer to add a passkey before the front page (skippable). */
  offerPasskey: boolean;
  /** Showing a last-known snapshot because the hub can't be reached; the session isn't confirmed yet. */
  offline: boolean;
  /**
   * How this account can step up (`GET /api/auth/session` → `step_up_methods`,
   * e.g. ["passkey", "password"]); undefined until a hub that has step-up says.
   */
  stepUpMethods: string[] | undefined;
  /**
   * Test automation is on (`GET /api/auth/session` → `automation`, or the
   * first-paint snapshot): a key on the hub signs in as the owner without a
   * passkey, so every page says so.
   */
  automation: boolean;
  /**
   * How the sign-in page may sign in (`GET /api/setup` → `sign_in`): the
   * identity provider's button, and whether the password form shows.
   * Undefined until the hub says, or on a hub without it.
   */
  signIn: PublicSignIn | undefined;
}

interface SessionDoc {
  user: User;
  step_up_until?: string | null;
  step_up_methods?: string[];
  automation?: boolean;
}

/** Mirrors internal/auth: 1–64 of letters, digits, . _ @ -, starting with a letter or digit. */
export const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
export const MIN_PASSWORD = 6;

/** Password length the way the hub counts it: characters, not bytes. */
export const passwordLength = (p: string) => [...p].length;

/** A sentence for the person at the form. Never raw server text for auth failures. */
export function authMessage(err: unknown, context: 'setup' | 'login' | 'dev'): string {
  if (!(err instanceof ApiError)) return 'Something went wrong. Try again.';
  if (err.status === 0) return "Can't reach the Cha Dash hub. Check that it's running, then try again.";
  if (err.status === 429) {
    return err.retryAfter ? `Too many attempts. Try again in ${err.retryAfter} s.` : 'Too many attempts. Try again in a minute.';
  }
  if (context === 'setup') {
    if (err.status === 409) return 'Setup is already done. Sign in instead.';
    if (err.status === 422 || err.code === 'unknown_host') return sentence(err.message);
  } else if (context === 'login' && err.status === 401) {
    return 'That username and password don’t match.';
  } else if (context === 'login' && err.code === 'ip_banned') {
    return IP_BANNED_MESSAGE;
  } else if (context === 'dev' && err.status === 404) {
    return 'This hub wasn’t built with dev login. Start it with bun run dev.';
  } else if (context === 'dev' && err.status === 403) {
    return 'Dev login only works at localhost or 127.0.0.1. Open Cha Dash there.';
  }
  return 'The hub couldn’t do that. Try again.';
}

const sentence = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.') : s);

export interface SessionOptions {
  /** The snapshot the hub inlined into index.html (takeInlineSnapshot()), if any. */
  inline?: InlineSnapshot | undefined;
}

export function createSession(opts: SessionOptions = {}) {
  const state = reactive<SessionState>({
    phase: 'loading',
    user: undefined,
    error: '',
    devLogin: false,
    publicDemo: false,
    offerPasskey: false,
    offline: false,
    stepUpMethods: undefined,
    automation: false,
    signIn: undefined,
  });
  // Whatever ended the last session (sign-out, expiry, a revoke), the
  // sign-in page comes before the next one: dismissals in Needs attention
  // last until then (stores/muted.ts).
  watch(
    () => state.phase,
    (p) => {
      if (p === 'login' || p === 'setup') clearDismissed();
    },
  );
  /** The snapshot the offline front page opens on; taken once by the shell. Not reactive. */
  let restored: Snapshot | undefined;
  /** The hub's first-paint snapshot; taken once by the shell. Not reactive. */
  let inline = opts.inline;
  /** The hub vouched for this session when it served the page: the first refresh() has nothing to ask. */
  let vouched = false;
  if (inline) {
    state.user = inline.user;
    state.automation = inline.automation === true;
    state.phase = 'ready';
    vouched = true;
  }

  /** Open the front page on the last-known snapshot, if this device has one. */
  async function tryOffline(): Promise<boolean> {
    try {
      const { loadSnapshot } = await import('../lib/snapshot');
      const snap = await loadSnapshot();
      if (!snap) return false;
      restored = snap;
      state.user = snap.user;
      state.offline = true;
      state.phase = 'ready';
      return true;
    } catch {
      return false;
    }
  }

  function noteSignIn(v: unknown): void {
    if (!v || typeof v !== 'object') return;
    const s = v as { oidc?: { name?: unknown }; password_form?: unknown };
    const name = typeof s.oidc?.name === 'string' && s.oidc.name ? s.oidc.name : undefined;
    state.signIn = { password_form: s.password_form !== false, ...(name ? { oidc: { name } } : {}) };
  }

  /** Asks when the sign-in page will show without knowing: signing out of a first-paint session. */
  async function loadSignIn(): Promise<void> {
    if (state.signIn) return;
    try {
      noteSignIn((await api<{ sign_in?: unknown }>('/api/setup'))?.sign_in);
    } catch {
      /* the password form shows, as on a hub without it */
    }
  }

  function noteStepUp(s: SessionDoc | undefined): void {
    if (Array.isArray(s?.step_up_methods)) state.stepUpMethods = s.step_up_methods.filter((m) => typeof m === 'string');
    if (s) state.automation = s.automation === true;
  }

  async function refresh(): Promise<void> {
    if (vouched) {
      vouched = false;
      return;
    }
    try {
      const setup = await api<{ required: boolean; dev_login?: boolean; public_demo?: boolean; sign_in?: unknown }>('/api/setup');
      state.devLogin = import.meta.env.DEV && setup?.dev_login === true;
      state.publicDemo = setup?.public_demo === true;
      noteSignIn(setup?.sign_in);
      if (setup?.required) {
        state.user = undefined;
        state.phase = 'setup';
        return;
      }
      const s = await api<SessionDoc>('/api/auth/session');
      state.user = s.user;
      noteStepUp(s);
      state.phase = 'ready';
    } catch (first) {
      let err = first;
      if (err instanceof ApiError && err.status === 401 && state.publicDemo) {
        // The public demo: every visitor is its operator, no form.
        try {
          const res = await api<{ user: User }>('/api/auth/demo', { method: 'POST' });
          state.user = res.user;
          state.stepUpMethods = [];
          state.phase = 'ready';
          return;
        } catch (visit) {
          err = visit;
        }
      }
      if (err instanceof ApiError && err.status === 401) {
        state.user = undefined;
        state.phase = 'login';
        return;
      }
      const down = err instanceof ApiError && (err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504);
      if (down && (await tryOffline())) return;
      state.error = err instanceof ApiError && err.status === 0 ? "Can't reach the Cha Dash hub." : 'The hub answered with an error.';
      state.phase = 'unreachable';
    }
  }

  async function setup(username: string, password: string): Promise<void> {
    try {
      const res = await api<{ user: User }>('/api/setup', { method: 'POST', body: { username, password } });
      state.user = res.user;
      state.offerPasskey = true;
      state.phase = 'ready';
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) state.phase = 'login';
      throw err;
    }
  }

  async function login(username: string, password: string): Promise<void> {
    const res = await api<{ user: User }>('/api/auth/login', { method: 'POST', body: { username, password } });
    state.user = res.user;
    state.phase = 'ready';
  }

  /** After a passkey sign-in: the hub set the cookie; it may or may not have sent the user. */
  async function signedIn(user?: User): Promise<void> {
    if (user) {
      state.user = user;
      state.phase = 'ready';
      return;
    }
    await refresh();
  }

  async function logout(): Promise<void> {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } finally {
      state.user = undefined;
      state.offline = false;
      state.offerPasskey = false;
      restored = undefined;
      inline = undefined;
      state.phase = 'login';
      void loadSignIn(); // a first-paint session never asked
      try {
        const { clearSnapshot } = await import('../lib/snapshot');
        await clearSnapshot();
      } catch {
        /* nothing stored, or storage blocked */
      }
      // The public demo has no sign-in page: the next visit starts at once.
      if (state.publicDemo) await refresh();
    }
  }

  /** The hub is back after an offline start: confirm the session (or go to sign-in). */
  async function confirm(): Promise<void> {
    if (!state.offline) return;
    try {
      const s = await api<SessionDoc>('/api/auth/session');
      state.user = s.user;
      noteStepUp(s);
      state.offline = false;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        state.user = undefined;
        state.offline = false;
        state.phase = 'login';
      }
    }
  }

  /** The snapshot an offline start opened on, handed over once. */
  function takeRestored(): Snapshot | undefined {
    const s = restored;
    restored = undefined;
    return s;
  }

  /** The hub's first-paint snapshot, handed over once. */
  function takeInline(): InlineSnapshot | undefined {
    const s = inline;
    inline = undefined;
    return s;
  }

  /** Is the session still good? Used when the realtime socket keeps failing. */
  async function check(): Promise<boolean> {
    try {
      await api('/api/auth/session');
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        state.user = undefined;
        state.phase = 'login';
        return false;
      }
      return true; // unreachable is the banner's job, not a sign-out
    }
  }

  return { state, refresh, setup, login, signedIn, logout, check, confirm, takeRestored, takeInline, loadSignIn };
}

export type Session = ReturnType<typeof createSession>;

const KEY: InjectionKey<Session> = Symbol('session');
export const provideSession = (s: Session) => provide(KEY, s);
export function useSession(): Session {
  const s = inject(KEY);
  if (!s) throw new Error('useSession() outside the app');
  return s;
}
