// The OpenID Connect client: Authorization Code flow with PKCE, as a
// confidential client, through the openid-client library, and the refresh
// grant that asks the provider whether it still vouches for a user. Every
// protocol step (discovery, authorization URL, token request, ID token checks)
// is the library's; this file wires it and turns its errors into categories.
//
// The library is loaded on first use, never when the client is created, so an
// install that signs in with Clerk never loads it.
import { readFile } from 'node:fs/promises';
import type { ClientAuth, Configuration, DiscoveryRequestOptions } from 'openid-client';
import { getAuthConfig } from './authConfig.js';
import type { OidcConfig } from './authConfig.js';
import { caCertProblem, providerFetch } from './providerFetch.js';

export type SignInFailure = 'provider_unreachable' | 'sign_in_failed';

const FAILURE_MESSAGES: Record<SignInFailure, string> = {
  provider_unreachable: 'The sign-in provider could not be reached.',
  sign_in_failed: 'The sign-in could not be completed.',
};

// The message is one of two fixed sentences: nothing the provider sent ever
// reaches it. The library's error is kept as `cause` and logged.
export class SignInError extends Error {
  readonly category: SignInFailure;
  constructor(category: SignInFailure, options?: { cause?: unknown }) {
    super(FAILURE_MESSAGES[category], options);
    this.name = 'SignInError';
    this.category = category;
  }
}

// Plain data: a later step seals it into a cookie as JSON.
export interface SignInTx {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  // Epoch milliseconds. Checked by the caller, not by completeSignIn.
  expiresAt: number;
}

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  name: string;
  email: string;
  oid: string | null;
  tid: string | null;
  claims: Record<string, unknown>;
  refreshToken: string | null;
}

// What a refresh-token exchange says about the user. `refused` is the
// provider's own no (invalid_grant) and nothing else: every failure to get a
// trustworthy answer is `unavailable`, with the reason.
export type RefreshOutcome =
  // claims null: the answer had no ID token. refreshToken null: keep the one you have.
  | { kind: 'ok'; claims: Record<string, unknown> | null; refreshToken: string | null }
  | { kind: 'refused' }
  | { kind: 'unavailable'; why: 'network' | 'timeout' | 'server' | 'client_rejected' | 'bad_token' | 'other_subject' | 'other' };

export type RefreshUnavailable = Extract<RefreshOutcome, { kind: 'unavailable' }>['why'];

export interface OidcClient {
  beginSignIn(returnTo: string, now?: Date): Promise<{ url: string; tx: SignInTx }>;
  completeSignIn(callbackUrl: URL, tx: SignInTx): Promise<VerifiedIdentity>;
  endSessionUrl(): Promise<string | null>;
  /** Exchanges a refresh token. Never throws: every failure is an outcome. */
  refresh(refreshToken: string, expectedSubject: string): Promise<RefreshOutcome>;
}

type OpenIdClient = typeof import('openid-client');

/**
 * The longest one refresh() takes, from its call: discovery, the token
 * request and the key set together. Each request also has its own 10 s limit,
 * but a refresh can make up to four in a row.
 */
export const REFRESH_DEADLINE_MS = 25_000;

/** How long a started sign-in can be completed: the transaction's expiry and its cookie's Max-Age. */
export const TX_LIFETIME_MS = 10 * 60_000;
// The return path travels in the sealed transaction cookie as JSON, and every
// byte of it lands in the browser's Cookie header (see the cookie budget in
// auth.routes.ts), so it is measured as stored.
const MAX_RETURN_TO_BYTES = 512;
const DISCOVERY_TTL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_SECONDS = 10;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// Endpoints of the discovery document that the client may contact or send a
// browser to.
const ENDPOINT_FIELDS = ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'end_session_endpoint'] as const;

function loadLibrary(): Promise<OpenIdClient> {
  return import('openid-client');
}

function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname);
}

function stringClaim(claims: Record<string, unknown>, name: string): string | null {
  const v = claims[name];
  return typeof v === 'string' && v !== '' ? v : null;
}

function field(err: unknown, name: string): unknown {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[name] : undefined;
}

function httpStatus(err: unknown): number | undefined {
  const own = field(err, 'status');
  if (typeof own === 'number') return own;
  const response = field(err, 'response');
  if (response instanceof Response) return response.status;
  const cause = field(err, 'cause');
  if (cause instanceof Response) return cause.status;
  return undefined;
}

// A network error, a timeout or a 5xx from the provider. fetch() reports a
// network failure as a TypeError with no code; the library's own argument
// errors are TypeErrors that carry a code.
function isUnreachable(err: unknown): boolean {
  if (err instanceof TypeError && typeof field(err, 'code') !== 'string') return true;
  const code = field(err, 'code');
  if (code === 'OAUTH_TIMEOUT' || code === 'OAUTH_ABORT') return true;
  const status = httpStatus(err);
  return status !== undefined && status >= 500;
}

// Name, code and message of the error and of its direct cause, plus an OAuth
// error response's error and error_description. Never the error object
// itself: its cause can hold the token response or the ID token's claims.
function describe(err: unknown): string {
  const parts: string[] = [];
  const add = (label: string, v: unknown) => {
    if (typeof v === 'string' || typeof v === 'number') parts.push(`${label}=${JSON.stringify(v)}`);
  };
  add('name', field(err, 'name'));
  add('code', field(err, 'code'));
  add('message', field(err, 'message'));
  add('status', httpStatus(err));
  add('error', field(err, 'error'));
  add('error_description', field(err, 'error_description'));
  const cause = field(err, 'cause');
  if (cause instanceof Error) {
    add('cause.name', cause.name);
    add('cause.code', field(cause, 'code'));
    add('cause.message', cause.message);
  }
  return parts.join(' ');
}

function toSignInError(step: string, err: unknown): SignInError {
  if (err instanceof SignInError) return err;
  const category: SignInFailure = isUnreachable(err) ? 'provider_unreachable' : 'sign_in_failed';
  console.warn(`[oidc] ${step} failed (${category}): ${describe(err)}`);
  return new SignInError(category, { cause: err });
}

// Library error codes raised while checking an answer that did arrive: the ID
// token's signature, algorithm, key, issuer, audience, expiry and shape, and
// the token response's own shape.
const BAD_ANSWER_CODES = new Set([
  'OAUTH_JWT_CLAIM_COMPARISON_FAILED',
  'OAUTH_JWT_TIMESTAMP_CHECK_FAILED',
  'OAUTH_KEY_SELECTION_FAILED',
  'OAUTH_INVALID_RESPONSE',
  'OAUTH_PARSE_ERROR',
  'OAUTH_UNSUPPORTED_OPERATION',
]);

// No answer, a late one, or a 5xx: the provider could not be asked.
function transportFailure(err: unknown): 'network' | 'timeout' | 'server' | null {
  if (err instanceof TypeError && typeof field(err, 'code') !== 'string') return 'network';
  const code = field(err, 'code');
  if (code === 'OAUTH_TIMEOUT' || code === 'OAUTH_ABORT') return 'timeout';
  if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'timeout';
  const status = httpStatus(err);
  if (status !== undefined && status >= 500) return 'server';
  return null;
}

// A 200 answer whose body could not be read to the end: the library reports
// a failed JSON parse whose own cause is the reset or the timeout. The token
// may already be spent at the provider, so this is the answer lost, not a bad
// one. Judged by the inner error's type and code, never its message.
function interruptedRead(err: unknown): 'network' | 'timeout' | null {
  const outer = field(err, 'cause');
  for (const inner of [outer, field(outer, 'cause')]) {
    if (inner instanceof TypeError && typeof field(inner, 'code') !== 'string') return 'network';
    if (inner instanceof DOMException && (inner.name === 'TimeoutError' || inner.name === 'AbortError')) return 'timeout';
  }
  return null;
}

// A failure to load the library or to discover the provider: never a refusal.
function discoveryFailure(err: unknown): RefreshUnavailable {
  if (err instanceof SignInError) {
    // provider_unreachable is OIDC_CA_CERT_FILE unusable; sign_in_failed is
    // a discovery document Achilles refuses (issuer, plain-http endpoint).
    return err.category === 'provider_unreachable' ? 'network' : 'other';
  }
  return transportFailure(err) ?? 'other';
}

// A failure of the refresh grant itself. Classified by the library's error
// types and fields, never by message text.
function grantFailure(lib: OpenIdClient, err: unknown): 'refused' | RefreshUnavailable {
  if (err instanceof lib.ResponseBodyError) {
    // A refusal ends the user's access, so it needs the provider's own no:
    // invalid_grant at a 4xx status. The library today builds this error for
    // 4xx answers only (a 5xx body comes as RESPONSE_IS_NOT_CONFORM, so
    // `server`), but that is its internals: the status is checked here, so an
    // upgrade cannot turn a failing provider into a refusal.
    if (err.error === 'invalid_grant' && err.status >= 400 && err.status <= 499) return 'refused';
    if (err.error === 'invalid_client' || err.error === 'unauthorized_client') return 'client_rejected';
    return err.status >= 500 ? 'server' : 'other';
  }
  // The library checks for a challenge before it reads the body, so a 4xx
  // invalid_grant that also carries a WWW-Authenticate header arrives here:
  // `client_rejected` at 401, else `other` or `server`. Never a refusal, which
  // is the safe direction.
  if (err instanceof lib.WWWAuthenticateChallengeError) {
    if (err.status === 401) return 'client_rejected';
    return err.status >= 500 ? 'server' : 'other';
  }
  const transport = transportFailure(err);
  if (transport) return transport;
  if (err instanceof lib.ClientError && err.code === 'OAUTH_PARSE_ERROR') {
    const lost = interruptedRead(err);
    if (lost) return lost;
  }
  if (err instanceof lib.ClientError && err.code !== undefined && BAD_ANSWER_CODES.has(err.code)) return 'bad_token';
  return 'other';
}

// Name, code, status and OAuth error code of the error, and name and code of
// its direct cause. Unlike describe(), never a message nor error_description:
// the provider writes the description, and a refresh must log nothing from
// its answer but the error code.
function describeRefreshFailure(err: unknown): string {
  const parts: string[] = [];
  const add = (label: string, v: unknown) => {
    if (typeof v === 'string' || typeof v === 'number') parts.push(`${label}=${JSON.stringify(v)}`);
  };
  add('name', field(err, 'name'));
  add('code', field(err, 'code'));
  add('status', httpStatus(err));
  add('error', field(err, 'error'));
  const cause = field(err, 'cause');
  if (cause instanceof Error) {
    add('cause.name', cause.name);
    add('cause.code', field(cause, 'code'));
  }
  return parts.join(' ');
}

let clientRejectedLogged = false;

/** A failed refresh's warning is written at most once per reason in this long, per process. */
export const REFRESH_LOG_INTERVAL_MS = 5 * 60_000;
// When each reason's warning was last written. While the provider is down
// every user's attempt fails the same way; one line per reason says so.
const refreshLoggedAt = new Map<string, number>();

/** Lets a test see every reason's first warning again. */
export function resetRefreshLogForTests(): void {
  refreshLoggedAt.clear();
}

/** Lets a test arrange that a reason's warning was just written, so the next one is left out. */
export function markRefreshLoggedForTests(why: string): void {
  refreshLoggedAt.set(why, Date.now());
}

type RefreshOk = Extract<RefreshOutcome, { kind: 'ok' }>;
// An exchange's result before it is logged: only the result that settles
// refresh() is logged, so a late one leaves no line.
type RefreshAttempt = RefreshOk | { kind: 'failed'; why: 'refused' | RefreshUnavailable; detail: string };

const failed = (why: 'refused' | RefreshUnavailable, detail: string): RefreshAttempt => ({ kind: 'failed', why, detail });

function refreshFailed(why: 'refused' | RefreshUnavailable, detail: string): RefreshOutcome {
  // The first of each reason is always written; later ones only once the
  // interval has passed (or the clock went back). A line left out is not
  // counted or summarised.
  const now = Date.now();
  const last = refreshLoggedAt.get(why);
  if (last === undefined || now - last >= REFRESH_LOG_INTERVAL_MS || now < last) {
    refreshLoggedAt.set(why, now);
    console.warn(`[oidc] refreshing a sign-in failed (${why})${detail ? `: ${detail}` : ''}`);
  }
  if (why === 'client_rejected' && !clientRejectedLogged) {
    clientRejectedLogged = true;
    console.error(
      `[oidc] the provider refuses this console's client credentials (OIDC_CLIENT_ID / OIDC_CLIENT_SECRET): `
      + `sign-ins cannot be re-checked until the client registration is fixed. ${detail}`,
    );
  }
  return why === 'refused' ? { kind: 'refused' } : { kind: 'unavailable', why };
}

// A failure of our own checks, logged with a reason that holds no secret.
function refused(step: string, reason: string): SignInError {
  console.warn(`[oidc] ${step} failed (sign_in_failed): ${reason}`);
  return new SignInError('sign_in_failed');
}

/**
 * The path to return to after sign-in: a same-origin path, else "/".
 * Refuses another origin ("//host", "/\host", "https://..."), control
 * characters, API paths in any letter case and anything over 512 bytes as
 * stored: the UTF-8 length of its JSON text less the two quotes, so a `"`
 * counts twice.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string') return '/';
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') - 2 > MAX_RETURN_TO_BYTES) return '/';
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  if (value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return '/';
  const base = 'http://return-to.invalid';
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return '/';
  }
  if (url.origin !== base) return '/';
  const path = url.pathname.toLowerCase();
  if (path === '/api' || path.startsWith('/api/')) return '/';
  return value;
}

export function createOidcClient(config: OidcConfig): OidcClient {
  const issuerUrl = new URL(config.issuer);
  const allowHttp = issuerUrl.protocol === 'http:' && isLoopback(issuerUrl);

  let cached: { configuration: Configuration; at: number } | null = null;
  let inflight: Promise<Configuration> | null = null;
  // The fetch that trusts OIDC_CA_CERT_FILE, built from the file the first
  // time the provider is needed. A failed read is not kept.
  let caFetch: typeof fetch | undefined;

  async function providerRequests(): Promise<typeof fetch | undefined> {
    if (config.caCertFile === undefined) return undefined;
    if (caFetch) return caFetch;
    let pem: string;
    try {
      pem = await readFile(config.caCertFile, 'utf8');
    } catch (err) {
      console.warn(`[oidc] reading OIDC_CA_CERT_FILE failed (provider_unreachable): ${describe(err)}`);
      throw new SignInError('provider_unreachable', { cause: err });
    }
    const problem = caCertProblem(pem);
    if (problem) {
      console.warn(`[oidc] OIDC_CA_CERT_FILE ${problem} (provider_unreachable)`);
      throw new SignInError('provider_unreachable');
    }
    caFetch = providerFetch(pem);
    return caFetch;
  }

  async function discover(lib: OpenIdClient): Promise<Configuration> {
    const execute: Array<(c: Configuration) => void> = [lib.enableNonRepudiationChecks];
    // Plain http only for a provider on this machine (development and tests).
    if (allowHttp) execute.push(lib.allowInsecureRequests);
    const auth: ClientAuth = (config.tokenAuthMethod === 'post' ? lib.ClientSecretPost : lib.ClientSecretBasic)(config.clientSecret);
    const options: DiscoveryRequestOptions = { execute, timeout: REQUEST_TIMEOUT_SECONDS };
    // Given to discovery, the fetch is kept by the configuration and serves
    // every later request to the provider (key set, token endpoint).
    const requests = await providerRequests();
    if (requests) options[lib.customFetch] = requests;
    const configuration = await lib.discovery(issuerUrl, config.clientId, undefined, auth, options);

    const metadata = configuration.serverMetadata();
    // The library compares issuers as normalized URLs; Achilles requires the
    // exact text, which the ID token's "iss" is then compared with.
    if (metadata.issuer !== config.issuer) {
      throw refused('discovery', `the provider names its issuer ${JSON.stringify(metadata.issuer)}, OIDC_ISSUER is ${JSON.stringify(config.issuer)}`);
    }
    for (const name of ENDPOINT_FIELDS) {
      const value = metadata[name];
      if (value === undefined) continue;
      let url: URL | null = null;
      try {
        url = new URL(String(value));
      } catch {
        url = null;
      }
      // Plain http only when the issuer itself is plain http on this machine.
      const ok = url !== null && (url.protocol === 'https:' || (allowHttp && url.protocol === 'http:' && isLoopback(url)));
      if (!ok) throw refused('discovery', `the provider's ${name} is not an https address`);
    }
    return configuration;
  }

  // One discovery in flight is shared by every caller; a success is kept for
  // an hour, a failure is not kept.
  async function configuration(lib: OpenIdClient): Promise<Configuration> {
    if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.configuration;
    inflight ??= discover(lib)
      .then((c) => {
        cached = { configuration: c, at: Date.now() };
        return c;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  // One refresh-token exchange, from discovery on. Never rejects and logs
  // nothing of its own: refresh() logs the result it keeps.
  async function exchange(refreshToken: string, expectedSubject: string): Promise<RefreshAttempt> {
    let lib: OpenIdClient;
    let c: Configuration;
    try {
      lib = await loadLibrary();
      c = await configuration(lib);
    } catch (err) {
      return failed(discoveryFailure(err), describeRefreshFailure(err));
    }
    try {
      const tokens = await lib.refreshTokenGrant(c, refreshToken);
      const idClaims = tokens.claims();
      if (idClaims && idClaims.sub !== expectedSubject) {
        return failed('other_subject', 'the ID token names another subject');
      }
      const next = tokens.refresh_token;
      return {
        kind: 'ok',
        claims: idClaims ? { ...idClaims } : null,
        refreshToken: typeof next === 'string' && next !== '' ? next : null,
      };
    } catch (err) {
      return failed(grantFailure(lib, err), describeRefreshFailure(err));
    }
  }

  return {
    async beginSignIn(returnTo, now = new Date()) {
      try {
        const lib = await loadLibrary();
        const c = await configuration(lib);
        const verifier = lib.randomPKCECodeVerifier();
        const state = lib.randomState();
        const nonce = lib.randomNonce();
        const url = lib.buildAuthorizationUrl(c, {
          redirect_uri: config.redirectUri,
          scope: config.scopes,
          code_challenge: await lib.calculatePKCECodeChallenge(verifier),
          code_challenge_method: 'S256',
          state,
          nonce,
        });
        return {
          url: url.href,
          tx: { state, nonce, verifier, returnTo: safeReturnTo(returnTo), expiresAt: now.getTime() + TX_LIFETIME_MS },
        };
      } catch (err) {
        throw toSignInError('beginning the sign-in', err);
      }
    },

    async completeSignIn(callbackUrl, tx) {
      try {
        const lib = await loadLibrary();
        const c = await configuration(lib);
        // The library sends the callback URL, less its query, as the token
        // request's redirect_uri. Build it from the configured redirect URI so
        // that value is always the registered one, whatever address the
        // browser came back on.
        const current = new URL(config.redirectUri);
        current.search = callbackUrl.search;
        const tokens = await lib.authorizationCodeGrant(c, current, {
          pkceCodeVerifier: tx.verifier,
          expectedState: tx.state,
          expectedNonce: tx.nonce,
          idTokenExpected: true,
        });
        const idClaims = tokens.claims();
        if (!idClaims) throw refused('completing the sign-in', 'the token response holds no ID token');
        // The subject is the user's key: an empty one would name no one.
        if (typeof idClaims.sub !== 'string' || idClaims.sub.trim() === '') {
          throw refused('completing the sign-in', 'the ID token has an empty subject');
        }
        const claims: Record<string, unknown> = { ...idClaims };
        return {
          issuer: config.issuer,
          subject: idClaims.sub,
          name: stringClaim(claims, 'name') ?? stringClaim(claims, 'preferred_username') ?? '',
          email: stringClaim(claims, 'email') ?? '',
          oid: stringClaim(claims, 'oid'),
          tid: stringClaim(claims, 'tid'),
          claims,
          refreshToken: typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '' ? tokens.refresh_token : null,
        };
      } catch (err) {
        throw toSignInError('completing the sign-in', err);
      }
    },

    // The provider's sign-out page, or null when it has none or cannot be
    // reached. No ID token hint: none is kept.
    async endSessionUrl() {
      try {
        const lib = await loadLibrary();
        const c = await configuration(lib);
        if (!c.serverMetadata().end_session_endpoint) return null;
        return lib.buildEndSessionUrl(c, {
          client_id: config.clientId,
          post_logout_redirect_uri: `${config.publicUrl}/signed-out`,
        }).href;
      } catch (err) {
        toSignInError('building the sign-out address', err);
        return null;
      }
    },

    // The same configuration as a sign-in, so the private CA, the 10-second
    // limit per request and the signature check apply. No scope parameter: the
    // provider keeps the scope it granted at sign-in. The library checks a
    // returned ID token's signature, algorithm, issuer, audience and expiry;
    // the subject is compared here. The whole exchange has REFRESH_DEADLINE_MS:
    // past it the answer is `timeout` at once, and whatever the requests do
    // later is dropped unlogged.
    async refresh(refreshToken, expectedSubject) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<RefreshAttempt>((resolve) => {
        timer = setTimeout(
          () => resolve(failed('timeout', `no answer within ${REFRESH_DEADLINE_MS / 1000} s`)),
          REFRESH_DEADLINE_MS,
        );
      });
      const attempt = exchange(refreshToken, expectedSubject)
        .catch((err: unknown) => failed('other', describeRefreshFailure(err)));
      try {
        const result = await Promise.race([attempt, deadline]);
        return result.kind === 'ok' ? result : refreshFailed(result.why, result.detail);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

let shared: OidcClient | null = null;

/**
 * The process's one OIDC client, built from the install's settings on first
 * use, so sign-ins and refreshes share one discovery and one key set. Throws
 * outside OIDC mode.
 */
export function getSharedOidcClient(): OidcClient {
  if (shared) return shared;
  const config = getAuthConfig();
  if (config.mode !== 'oidc') throw new Error('getSharedOidcClient: this install does not sign in with OIDC');
  shared = createOidcClient(config);
  return shared;
}

export function setSharedOidcClientForTests(client: OidcClient | null): void {
  shared = client;
}
