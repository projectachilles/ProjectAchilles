// The console's view of its OIDC session: an external store for
// useSyncExternalStore, fed by GET /api/auth/session. The session itself is an
// HttpOnly cookie the browser sends on its own; the only secret this module
// holds is the CSRF token, and it holds it in memory only. Nothing here is
// written to localStorage, sessionStorage, a cookie or the page.
import { apiBaseUrl } from '../boot';
import type { AuthUser } from '../types';
import type { AppRole } from '@/types/roles';

export type SessionStatus = 'loading' | 'signedIn' | 'signedOut';

export interface OidcSession {
  user: AuthUser;
  role: AppRole;
  csrfToken: string;
  expiresAt: string;
}

export interface SessionSnapshot {
  status: SessionStatus;
  session: OidcSession | null;
}

const REQUEST_TIMEOUT_MS = 10_000;

const LOADING: SessionSnapshot = { status: 'loading', session: null };
const SIGNED_OUT: SessionSnapshot = { status: 'signedOut', session: null };

let snapshot: SessionSnapshot = LOADING;
const listeners = new Set<() => void>();
let inFlight: Promise<SessionSnapshot> | null = null;
// Moves on whenever the session is ended or the store reset, so the answer of
// a request started before that is dropped instead of signing the user back in.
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
    && a.role === b.role && a.csrfToken === b.csrfToken && a.expiresAt === b.expiresAt;
}

function setSnapshot(next: SessionSnapshot): void {
  if (next.status === snapshot.status && sameSession(next.session, snapshot.session)) return;
  snapshot = next;
  for (const listener of [...listeners]) listener();
}

function isRole(value: unknown): value is AppRole {
  return value === 'admin' || value === 'operator' || value === 'analyst' || value === 'explorer';
}

/** Reads the session body field by field; null when any field is missing or of the wrong kind. */
function parseSession(body: unknown): OidcSession | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { user, role, csrfToken, expiresAt } = body as Record<string, unknown>;
  if (typeof user !== 'object' || user === null || Array.isArray(user)) return null;
  const { id, name, email } = user as Record<string, unknown>;
  if (typeof id !== 'string' || id === '') return null;
  if (typeof name !== 'string' || typeof email !== 'string') return null;
  if (!isRole(role)) return null;
  if (typeof csrfToken !== 'string' || csrfToken === '') return null;
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) return null;
  return { user: { id, name, email }, role, csrfToken, expiresAt };
}

/** fetch with the options both requests share and a time limit; rejects on the timeout as on a network error. */
async function request(path: string, init: { method: 'GET' | 'POST'; headers?: Record<string, string> }): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(`${apiBaseUrl}${path}`, {
      method: init.method,
      headers: { Accept: 'application/json', ...init.headers },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** The session the answer proves, 'none' for a clean 401, or null when the answer proves nothing. */
async function readAnswer(): Promise<OidcSession | 'none' | null> {
  try {
    const res = await request('/api/auth/session', { method: 'GET' });
    if (res.status === 401) return 'none';
    if (res.status !== 200) return null;
    return parseSession(await res.json());
  } catch {
    // A network error, the timeout's abort, or a body that is not JSON.
    return null;
  }
}

async function load(): Promise<SessionSnapshot> {
  const started = generation;
  const answer = await readAnswer();
  if (started !== generation) return snapshot;
  if (answer === 'none') {
    setSnapshot(SIGNED_OUT);
  } else if (answer) {
    setSnapshot({ status: 'signedIn', session: answer });
  } else if (snapshot.status === 'loading') {
    // Nothing to keep: without a session the console cannot go on loading.
    setSnapshot(SIGNED_OUT);
  }
  // An answer that proves nothing leaves an existing session as it is: a
  // passing network fault must not sign the user out.
  return snapshot;
}

/** Asks the backend for the session. Callers while a request runs share it. */
export function loadSession(): Promise<SessionSnapshot> {
  if (!inFlight) {
    const attempt: Promise<SessionSnapshot> = load().finally(() => {
      if (inFlight === attempt) inFlight = null;
    });
    inFlight = attempt;
  }
  return inFlight;
}

/** Ends the session in this tab: no user, no token. A load in flight is dropped. */
export function markSignedOut(): void {
  generation += 1;
  inFlight = null;
  setSnapshot(SIGNED_OUT);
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

/**
 * Signs out on the backend. Whatever the answer, the store ends signed out.
 * Resolves to the provider's sign-out address when the backend names a safe one.
 */
export async function signOut(): Promise<string | null> {
  const token = snapshot.session?.csrfToken;
  // A load that started before sign-out must not put the session back.
  generation += 1;
  inFlight = null;
  let logoutUrl: string | null = null;
  try {
    const res = await request('/api/auth/logout', {
      method: 'POST',
      headers: token ? { 'X-CSRF-Token': token } : {},
    });
    if (res.status === 200) {
      const body: unknown = await res.json();
      if (typeof body === 'object' && body !== null) {
        logoutUrl = safeLogoutUrl((body as { logoutUrl?: unknown }).logoutUrl);
      }
    }
  } catch {
    // A network error, the timeout or a body that is not JSON: this tab
    // forgets the session all the same, and there is no address to go to.
  } finally {
    markSignedOut();
  }
  return logoutUrl;
}

/** Back to the first state, with no request in flight. Tests only. */
export function resetSessionForTests(): void {
  generation += 1;
  inFlight = null;
  snapshot = LOADING;
}
