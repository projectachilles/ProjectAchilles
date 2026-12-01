// Finds out which sign-in mode the backend runs in, loads that mode's
// implementation and registers it with the seam. The app renders nothing
// that needs authentication until this has succeeded (components/auth/AuthGate).
//
// It never guesses: an answer it cannot read is an error the user can retry,
// never Clerk. The one exception is the backend's own 404, which is a backend
// that predates the endpoint (backend-serverless, older releases), and those
// only run Clerk.
import { isChunkReloadPending } from '@/lib/chunkReload';
import { setAuthImplementation } from './implementation';
import type { AuthConfigInfo, AuthImplementation } from './types';

/** The API's base address, read the same way as the API client reads it. */
export const apiBaseUrl: string = window.__env__?.VITE_API_URL || import.meta.env.VITE_API_URL || '';

/**
 * unreachable: no usable answer from the backend. split_origin: OIDC mode with
 * the API on another origin. chunk: the sign-in code itself did not load.
 */
export type AuthBootErrorKind = 'unreachable' | 'split_origin' | 'chunk';

export class AuthBootError extends Error {
  readonly kind: AuthBootErrorKind;

  constructor(kind: AuthBootErrorKind, message: string) {
    super(message);
    this.name = 'AuthBootError';
    this.kind = kind;
  }
}

const CONFIG_TIMEOUT_MS = 10_000;
const IMPORT_TIMEOUT_MS = 15_000;
// The provider's name is shown on screens; a longer one is cut.
const PROVIDER_NAME_MAX = 80;

let inFlight: Promise<AuthImplementation> | null = null;
let loaded: AuthImplementation | null = null;

/** Forgets the load in flight and the one that succeeded. Tests only. */
export function resetAuthBootForTests(): void {
  inFlight = null;
  loaded = null;
}

/** Reads the endpoint's body; null when it is not a mode this build knows. */
function parseConfig(body: unknown): AuthConfigInfo | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { mode, providerName } = body as Record<string, unknown>;
  if (mode !== 'clerk' && mode !== 'oidc') return null;
  const config: AuthConfigInfo = { mode };
  if (typeof providerName === 'string' && providerName.trim() !== '') {
    config.providerName = providerName.slice(0, PROVIDER_NAME_MAX);
  }
  return config;
}

/**
 * True for the 404 of a backend that has no such route: both backends'
 * not-found handler answers JSON with `error: 'Not Found'`. A 404 from a proxy,
 * a static host or the end of a redirect is not that, and is not read as Clerk.
 */
async function isBackendNotFound(res: Response): Promise<boolean> {
  if (res.redirected || !/\bapplication\/json\b/i.test(res.headers.get('content-type') ?? '')) return false;
  try {
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null && (body as { error?: unknown }).error === 'Not Found';
  } catch {
    return false;
  }
}

/** True when the API base names the page's own origin (an empty or relative base does). */
function sameOrigin(apiBase: string): boolean {
  try {
    return new URL(apiBase || '/', window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}

async function fetchConfig(fetchImpl: typeof fetch, apiBase: string): Promise<AuthConfigInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${apiBase}/api/auth/config`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      // The answer may be cached for minutes; after an install switches mode
      // the browser must not keep the old one.
      cache: 'no-store',
      signal: controller.signal,
    });
    if (res.status === 404) {
      if (await isBackendNotFound(res)) return { mode: 'clerk' };
      throw new AuthBootError('unreachable', 'The sign-in mode request got a 404 that is not the server\'s own');
    }
    if (!res.ok) throw new AuthBootError('unreachable', `The sign-in mode request failed with ${res.status}`);
    const config = parseConfig(await res.json());
    if (!config) throw new AuthBootError('unreachable', 'The server did not name a sign-in mode this console knows');
    return config;
  } catch (err) {
    if (err instanceof AuthBootError) throw err;
    // A network error, the timeout's abort, or a body that is not JSON.
    throw new AuthBootError('unreachable', 'The server could not be asked for its sign-in mode');
  } finally {
    clearTimeout(timer);
  }
}

/** Loads the Clerk implementation, or throws when it does not arrive in time. */
async function importClerk(): Promise<AuthImplementation> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The sign-in code took too long to load')), IMPORT_TIMEOUT_MS);
  });
  try {
    // Undefined when lib/chunkReload cancelled a failed load to reload the page.
    const mod = await Promise.race([import('./clerk'), timeout]);
    return mod.clerkAuth;
  } finally {
    clearTimeout(timer);
  }
}

async function load(fetchImpl: typeof fetch, apiBase: string): Promise<AuthImplementation> {
  const config = await fetchConfig(fetchImpl, apiBase);
  let impl: AuthImplementation;
  if (config.mode === 'clerk') {
    try {
      impl = await importClerk();
    } catch {
      // A chunk a newer deploy replaced: lib/chunkReload is already reloading the
      // page, so stay on the loading view rather than show an error screen.
      if (isChunkReloadPending()) await new Promise<never>(() => {});
      throw new AuthBootError('chunk', 'The sign-in code could not be loaded');
    }
  } else {
    // OIDC keeps its session in a cookie of the API's origin, so the console
    // must be served from that origin too.
    if (!sameOrigin(apiBase)) {
      throw new AuthBootError('split_origin', 'The API is on another origin than the console');
    }
    console.warn('The server runs in OIDC sign-in mode, which this build of the console does not have yet.');
    throw new AuthBootError('unreachable', 'This build has no OIDC sign-in mode');
  }
  setAuthImplementation(impl);
  loaded = impl;
  return impl;
}

/** Fetches /api/auth/config, loads the matching implementation and registers it. Idempotent once it has succeeded. */
export function loadAuthImplementation(
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  apiBase: string = apiBaseUrl,
): Promise<AuthImplementation> {
  if (loaded) return Promise.resolve(loaded);
  if (!inFlight) {
    // One request at a time; a failure is not kept, so the next call asks again.
    const attempt: Promise<AuthImplementation> = load(fetchImpl, apiBase).finally(() => {
      if (inFlight === attempt) inFlight = null;
    });
    inFlight = attempt;
  }
  return inFlight;
}
