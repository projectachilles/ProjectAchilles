// The console's view of its OIDC session: an external store for
// useSyncExternalStore, fed by GET /api/auth/session. The session itself is an
// HttpOnly cookie the browser sends on its own; the only secret this module
// holds is the CSRF token, and it holds it in memory only. The one thing it
// writes to storage is the deliberate sign-out marker, a timestamp.
import { apiBaseUrl } from '@/lib/apiBaseUrl';
import type { AuthUser } from '../types';
import { APP_ROLES } from '@/types/roles';
import type { AppRole } from '@/types/roles';
import { clearDeliberateSignOut, deliberateSignOutAt, markDeliberateSignOut } from './signInStart';

/**
 * loading: no answer yet. signedIn: a session, with its CSRF token.
 * signedOut: the backend said there is no session. unknown: the read proved
 * nothing and no session was held. leaving: a sign-out is in progress in this
 * tab; it lasts until the document is gone, or until the sign-out fails.
 */
export type SessionStatus = 'loading' | 'signedIn' | 'signedOut' | 'unknown' | 'leaving';

/** What one read of the session proved. */
export type SessionReadResult = 'signedIn' | 'signedOut' | 'unknown';

/** A sign-out the backend confirmed, with where to go next, or one it did not. */
export type SignOutResult = { ok: true; logoutUrl: string | null } | { ok: false };

/** A user's session ('oidc'), or one opened on the server with a one-time link ('break_glass'). */
export type OidcSessionKind = 'oidc' | 'break_glass';

export interface OidcSession {
  user: AuthUser;
  role: AppRole;
  csrfToken: string;
  expiresAt: string;
  kind: OidcSessionKind;
}

export interface SessionSnapshot {
  status: SessionStatus;
  /** The session for signedIn; for leaving, the one held when the sign-out began. Null otherwise. */
  session: OidcSession | null;
  /**
   * signedOut only, and only when the session that ended was a break-glass
   * session: the tab says so instead of starting a sign-in (the provider may
   * be the very thing that is down). Absent otherwise.
   */
  ended?: 'break_glass';
}

const REQUEST_TIMEOUT_MS = 10_000;

const LOADING: SessionSnapshot = { status: 'loading', session: null };
const SIGNED_OUT: SessionSnapshot = { status: 'signedOut', session: null };
const UNKNOWN: SessionSnapshot = { status: 'unknown', session: null };
const BREAK_GLASS_ENDED: SessionSnapshot = { status: 'signedOut', session: null, ended: 'break_glass' };

let snapshot: SessionSnapshot = LOADING;
const listeners = new Set<() => void>();
let inFlight: Promise<SessionReadResult> | null = null;
// The read that starts once the one in flight has settled, shared by the
// callers that asked for a fresh read meanwhile.
let freshAfter: Promise<SessionReadResult> | null = null;
// The sign-out in progress, shared by every caller while it runs. Kept once
// confirmed, so a second click gets the same answer and sends nothing.
let leaving: Promise<SignOutResult> | null = null;
// True once the backend confirmed this document's sign-out. The browser may
// keep the page in its back/forward cache and show it again; it then needs a
// fresh document (see AuthProvider).
let confirmedSignOut = false;
// Moves on whenever the session is ended, a sign-out starts or the store is
// reset, so the answer of a request started before that is dropped instead of
// signing the user back in.
let generation = 0;

/** The current state. The same object until something changes. */
export function getSnapshot(): SessionSnapshot {
  return snapshot;
}

/** Calls the listener once per change; returns the function that stops it. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sameSession(a: OidcSession | null, b: OidcSession | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.user.id === b.user.id && a.user.name === b.user.name && a.user.email === b.user.email
    && a.role === b.role && a.csrfToken === b.csrfToken && a.expiresAt === b.expiresAt && a.kind === b.kind;
}

function setSnapshot(next: SessionSnapshot): void {
  if (next.status === snapshot.status && next.ended === snapshot.ended && sameSession(next.session, snapshot.session)) return;
  snapshot = next;
  for (const listener of [...listeners]) listener();
}

function isRole(value: unknown): value is AppRole {
  return (APP_ROLES as readonly unknown[]).includes(value);
}

/**
 * Reads the session body field by field; null when any field is missing or of
 * the wrong kind. An answer without `kind` is a user's session ('oidc'); any
 * value other than the two known ones means the answer is not a session.
 */
function parseSession(body: unknown): OidcSession | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { user, role, csrfToken, expiresAt, kind = 'oidc' } = body as Record<string, unknown>;
  if (kind !== 'oidc' && kind !== 'break_glass') return null;
  if (typeof user !== 'object' || user === null || Array.isArray(user)) return null;
  const { id, name, email } = user as Record<string, unknown>;
  if (typeof id !== 'string' || id === '') return null;
  if (typeof name !== 'string' || typeof email !== 'string') return null;
  if (!isRole(role)) return null;
  if (typeof csrfToken !== 'string' || csrfToken === '') return null;
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) return null;
  return { user: { id, name, email }, role, csrfToken, expiresAt, kind };
}

/**
 * Sends a request with the options both requests share and reads its answer
 * with `read`, all within one time limit. fetch resolves as soon as the headers
 * arrive, so the limit must also cover reading the body: a body that stalls
 * after the headers would otherwise keep the read waiting for ever. On the
 * limit the request is aborted (which ends the browser's body read too) and
 * this rejects, as on a network error, whether or not the read noticed.
 */
async function request<T>(
  path: string,
  init: { method: 'GET' | 'POST'; headers?: Record<string, string> },
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const expired = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('The request took too long')), { once: true });
  });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await Promise.race([
      fetch(`${apiBaseUrl}${path}`, {
        method: init.method,
        headers: { Accept: 'application/json', ...init.headers },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      }),
      expired,
    ]);
    return await Promise.race([read(res), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** True for an object body whose `success` is the given value. */
function successIs(body: unknown, value: boolean): boolean {
  return typeof body === 'object' && body !== null && (body as { success?: unknown }).success === value;
}

/** True for the backend's own 401: JSON whose body is an object with `success: false`. */
async function isBackendSignedOut(res: Response): Promise<boolean> {
  if (!/\bapplication\/json\b/i.test(res.headers.get('content-type') ?? '')) return false;
  return successIs(await res.json(), false);
}

/**
 * The session the answer proves, 'none' for the backend's own 401, or null
 * when the answer proves nothing (a 401 from a proxy among them).
 */
async function readAnswer(): Promise<OidcSession | 'none' | null> {
  try {
    return await request('/api/auth/session', { method: 'GET' }, async (res) => {
      if (res.status === 401) return (await isBackendSignedOut(res)) ? 'none' : null;
      if (res.status !== 200) return null;
      return parseSession(await res.json());
    });
  } catch {
    // A network error, the timeout's abort, or a body that is not JSON.
    return null;
  }
}

/**
 * The signed-out state that follows `before`: marked as the end of a
 * break-glass session when that is what the tab held (or had already seen
 * end), so no sign-in starts by itself.
 */
function signedOutAfter(before: SessionSnapshot): SessionSnapshot {
  const breakGlass = (before.status === 'signedIn' && before.session?.kind === 'break_glass')
    || before.ended === 'break_glass';
  return breakGlass ? BREAK_GLASS_ENDED : SIGNED_OUT;
}

async function load(): Promise<SessionReadResult> {
  const started = generation;
  const sentAt = Date.now();
  const answer = await readAnswer();
  // Dropped: the session was ended, a sign-out started or the store was reset meanwhile.
  if (started !== generation) return 'unknown';
  if (answer === 'none') {
    setSnapshot(signedOutAfter(snapshot));
    return 'signedOut';
  }
  if (answer) {
    // A session is back: an earlier deliberate sign-out no longer holds. A
    // marker written after this read was sent stays: the backend may have
    // made this answer before that sign-out ended the session.
    const markedAt = deliberateSignOutAt();
    if (markedAt === null || markedAt < sentAt) clearDeliberateSignOut();
    setSnapshot({ status: 'signedIn', session: answer });
    return 'signedIn';
  }
  // An answer that proves nothing leaves a held session as it is (a passing
  // network fault must not sign the user out), and leaves the backend's last
  // "no session" as it is. Only a first read that proved nothing is unknown.
  if (snapshot.status === 'loading') setSnapshot(UNKNOWN);
  return 'unknown';
}

/**
 * Asks the backend for the session and resolves to what that read proved.
 * Callers while a request runs share it. With `fresh`, the read must start
 * after this call: when one is in flight it waits for it to settle and then
 * asks again (fresh callers in the meantime share that second read). While
 * leaving it sends nothing and resolves 'unknown': nothing may change the
 * store until the document is gone.
 */
export function loadSession({ fresh = false }: { fresh?: boolean } = {}): Promise<SessionReadResult> {
  if (snapshot.status === 'leaving') return Promise.resolve('unknown');
  if (fresh && inFlight) {
    if (!freshAfter) {
      const settled = inFlight.then(() => undefined, () => undefined);
      const next: Promise<SessionReadResult> = settled.then(() => {
        // The store was reset meanwhile: this read belongs to no one.
        if (freshAfter !== next) return 'unknown';
        freshAfter = null;
        return loadSession();
      });
      freshAfter = next;
    }
    return freshAfter;
  }
  if (!inFlight) {
    const attempt: Promise<SessionReadResult> = load().finally(() => {
      if (inFlight === attempt) inFlight = null;
    });
    inFlight = attempt;
  }
  return inFlight;
}

// A refused permission (a 403 with no code) re-reads the session at most
// once per this many milliseconds per page: a page that fires many requests
// the lowered role no longer allows must not flood the session route.
const FORBIDDEN_RECHECK_MS = 30_000;
// When the last refused permission sent a re-read; null when none has.
let forbiddenRecheckAt: number | null = null;

/**
 * Reads the session again after the backend refused a permission: the role
 * may have been lowered by the backend's re-check with the provider, and the
 * session route then answers the new one (subscribers are notified when it
 * differs). At most once per 30 seconds; a read already in flight may have
 * been sent before the change, so this one starts after it. A clock that went
 * back does not hold the next read back.
 */
export function recheckAfterForbidden(now: number = Date.now()): void {
  if (forbiddenRecheckAt !== null && now >= forbiddenRecheckAt && now - forbiddenRecheckAt < FORBIDDEN_RECHECK_MS) return;
  forbiddenRecheckAt = now;
  void loadSession({ fresh: true });
}

/**
 * Ends the session in this tab: no user, no token. A load in flight is
 * dropped. Does nothing while leaving. Only the store itself and tests call
 * it: an API route's 401 proves nothing about the session (see oidcAuth).
 */
export function markSignedOut(): void {
  if (snapshot.status === 'leaving') return;
  generation += 1;
  inFlight = null;
  setSnapshot(signedOutAfter(snapshot));
}

/**
 * The provider's sign-out address, when it is one the browser may go to: https,
 * or http on this machine for local development. Anything else is null.
 */
function safeLogoutUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol === 'https:') return value;
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return value;
  return null;
}

type LogoutAnswer = { kind: 'confirmed'; logoutUrl: string | null } | { kind: 'csrf' } | { kind: 'failed' };

/**
 * One POST /api/auth/logout, judged: confirmed by the backend's 200 or by its
 * own 401 (there was no session to end), a refused CSRF token, or anything
 * else, which proves nothing.
 */
async function postLogout(token: string | undefined): Promise<LogoutAnswer> {
  try {
    return await request<LogoutAnswer>(
      '/api/auth/logout',
      { method: 'POST', headers: token ? { 'X-CSRF-Token': token } : {} },
      async (res) => {
        if (res.status === 401) return (await isBackendSignedOut(res)) ? { kind: 'confirmed', logoutUrl: null } : { kind: 'failed' };
        if (res.status === 403) {
          const body: unknown = await res.json();
          const csrf = typeof body === 'object' && body !== null && (body as { code?: unknown }).code === 'csrf_token';
          return csrf ? { kind: 'csrf' } : { kind: 'failed' };
        }
        if (res.status !== 200) return { kind: 'failed' };
        const body: unknown = await res.json();
        if (!successIs(body, true)) return { kind: 'failed' };
        return { kind: 'confirmed', logoutUrl: safeLogoutUrl((body as { logoutUrl?: unknown }).logoutUrl) };
      },
    );
  } catch {
    // A network error, the timeout or a body that is not JSON.
    return { kind: 'failed' };
  }
}

async function runSignOut(): Promise<SignOutResult> {
  const before = snapshot;
  const token = before.session?.csrfToken;
  // A load that started before sign-out must not put the session back, and
  // none may start until this one ends.
  generation += 1;
  inFlight = null;
  const started = generation;
  setSnapshot({ status: 'leaving', session: before.session });

  let answer = await postLogout(token);
  if (answer.kind === 'csrf') {
    // The token went stale. Read the session once, directly (loadSession
    // sends nothing while leaving), and repeat with what it holds.
    const fresh = await readAnswer();
    answer = fresh === null ? { kind: 'failed' } : await postLogout(fresh === 'none' ? undefined : fresh.csrfToken);
  }

  if (answer.kind === 'confirmed') {
    // The store stays leaving: the caller now moves the browser away.
    confirmedSignOut = true;
    markDeliberateSignOut();
    return { ok: true, logoutUrl: answer.logoutUrl };
  }
  // Not confirmed, so the person may still be signed in: back to how it was,
  // unless the store was reset meanwhile.
  if (started === generation) {
    setSnapshot(before);
    // The read this sign-out dropped was the first: ask again.
    if (before.status === 'loading') void loadSession();
  }
  return { ok: false };
}

/**
 * Signs out on the backend. While the request runs the store is leaving.
 * When the backend confirms, the store stays leaving and this resolves with
 * the provider's sign-out address when the backend names a safe one. When it
 * does not, the store goes back to what it held before and this resolves
 * `{ ok: false }`. Callers during a sign-out share it.
 */
export function signOut(): Promise<SignOutResult> {
  if (!leaving) {
    const attempt = runSignOut().then((result) => {
      if (!result.ok && leaving === attempt) leaving = null;
      return result;
    });
    leaving = attempt;
  }
  return leaving;
}

/** True once the backend confirmed a sign-out in this document. */
export function signOutConfirmed(): boolean {
  return confirmedSignOut;
}

/** Back to the first state, with no request in flight. Does not notify subscribers. Tests only. */
export function resetSessionForTests(): void {
  generation += 1;
  inFlight = null;
  freshAfter = null;
  leaving = null;
  confirmedSignOut = false;
  forbiddenRecheckAt = null;
  snapshot = LOADING;
}
