// A small OpenID Connect provider for tests: a real HTTP server on 127.0.0.1
// (or an https one, issuer https://localhost:<port>, when given a certificate)
// with discovery, JWKS, authorize, token and end-session endpoints. It checks
// what a provider checks (client, redirect URI, single-use code, PKCE), so a
// test that expects a refusal proves the client's check, not a lenient fake.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer, get as httpsGet } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair } from 'jose';
import type { CryptoKey, JWK } from 'jose';
import { loadAuthConfig } from '../../services/auth/authConfig.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

export interface Tamper {
  alg?: 'none' | 'HS256';
  issuer?: string;
  audience?: string;
  nonce?: string;
  expiredBySeconds?: number;
  wrongKey?: boolean;
  noRefreshToken?: boolean;
  // Each of these applies once, to the next refresh-grant answer only.
  // refreshError answers that status and does not spend the presented token.
  refreshError?: { status: number; error: string };
  refreshNoIdToken?: boolean;
  // An ID token for another subject.
  refreshSubject?: string;
  // The answer is sent after this delay; the token is rotated on arrival.
  refreshDelayMs?: number;
  // A 200 answer cut off mid-body (the connection is closed), after the
  // token was rotated: the answer is lost, the token spent.
  refreshCutBody?: boolean;
  authorizeError?: { error: string; description: string };
  // Applied to the next discovery document.
  discoveryIssuer?: string;
  discoveryTokenEndpoint?: string;
}

export interface FakeProvider {
  issuer: string;
  clientId: string;
  clientSecret: string;
  setUser(claims: Record<string, unknown>): void;
  // Each field applies once, to the next response of the endpoint it concerns:
  // authorizeError to /authorize, discovery* to discovery, the rest to /token.
  tamper(next: Tamper): void;
  // Requests the authorization URL without following the redirect; returns
  // the Location it gets (the callback URL).
  authorize(authorizationUrl: string): Promise<string>;
  down(isDown: boolean): void;
  // Every request to the token endpoint, refresh grants included.
  tokenRequests(): number;
  // How each token request sent the client secret, in order, refused ones
  // included: 'basic' (Authorization header) or 'post' (form body). A request
  // with both or neither is refused and not listed.
  tokenAuthMethods(): Array<'basic' | 'post'>;
  // The path and query of every request the provider got, in order.
  requestUrls(): string[];
  // Requests with grant_type=refresh_token, refused ones included.
  refreshRequests(): number;
  // Every refresh token issued for this subject, in every family, answers
  // invalid_grant from now on.
  revokeRefreshTokens(subject: string): void;
  discoveryRequests(): number;
  // The last ID token the token endpoint issued, for tests that search logs.
  lastIdToken(): string | null;
  close(): Promise<void>;
}

export interface FakeProviderOptions {
  // False: the discovery document has no end_session_endpoint.
  endSession?: boolean;
  // Serve https with this key and certificate (which must name localhost).
  // `ca` is the certificate that signed it, trusted by authorize() only.
  tls?: { key: string; cert: string; ca?: string };
  // False: a refresh keeps the presented token valid and the answer carries no
  // refresh_token. Default true: each use spends the token and issues a new one
  // in the same family; presenting a spent token revokes the whole family.
  rotateRefreshTokens?: boolean;
  // The methods discovery advertises and the token endpoint accepts. Default
  // both; a request that authenticates another way is refused (invalid_client).
  tokenAuthMethods?: Array<'basic' | 'post'>;
  // The client secret this provider knows (default: a fixed one).
  clientSecret?: string;
}

interface RefreshEntry {
  subject: string;
  family: string;
  spent: boolean;
  revoked: boolean;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  nonce: string | undefined;
  scope: string;
  used: boolean;
}

const CLIENT_ID = 'achilles-test-client';
const DEFAULT_CLIENT_SECRET = 'fake-client-secret-0123456789abcdef';
// The redirect URI configFor() produces.
const REGISTERED_REDIRECT = 'http://localhost:5173/api/auth/oidc/callback';

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// client_secret_basic: id and secret are form-encoded, then joined by ":".
function basicCredentials(header: string | undefined): { id: string; secret: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return null;
  const formDecode = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '));
  return { id: formDecode(decoded.slice(0, i)), secret: formDecode(decoded.slice(i + 1)) };
}

export async function startFakeProvider(options: FakeProviderOptions = {}): Promise<FakeProvider> {
  const CLIENT_SECRET = options.clientSecret ?? DEFAULT_CLIENT_SECRET;
  const acceptedMethods = options.tokenAuthMethods ?? ['basic', 'post'];
  const authMethodsSeen: Array<'basic' | 'post'> = [];
  const urlsSeen: string[] = [];
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = b64url(randomBytes(8));
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  let otherKey: CryptoKey | null = null;

  const codes = new Map<string, PendingCode>();
  let user: Record<string, unknown> = { sub: 'sub-1' };
  let pending: Tamper = {};
  let isDown = false;
  let tokenCount = 0;
  let refreshCount = 0;
  const refreshTokens = new Map<string, RefreshEntry>();
  const delayTimers = new Set<NodeJS.Timeout>();
  const rotate = options.rotateRefreshTokens !== false;
  let discoveryCount = 0;
  let lastToken: string | null = null;
  let issuer = '';

  // Takes the named fields out of the pending tamper, so each applies once.
  function take<K extends keyof Tamper>(...keys: K[]): Pick<Tamper, K> {
    const out: Pick<Tamper, K> = {} as Pick<Tamper, K>;
    for (const k of keys) {
      if (pending[k] !== undefined) {
        out[k] = pending[k];
        delete pending[k];
      }
    }
    return out;
  }

  async function signIdToken(claims: Record<string, unknown>, fault: Tamper): Promise<string> {
    if (fault.alg === 'none') return new UnsecuredJWT(claims).encode();
    if (fault.alg === 'HS256') {
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .sign(new TextEncoder().encode(CLIENT_SECRET));
    }
    let key = privateKey;
    if (fault.wrongKey) {
      // Same kid as the published key, so the client finds a key and the
      // signature itself is what fails.
      otherKey ??= (await generateKeyPair('RS256')).privateKey;
      key = otherKey;
    }
    return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' }).sign(key);
  }

  function discovery(res: ServerResponse): void {
    discoveryCount += 1;
    const fault = take('discoveryIssuer', 'discoveryTokenEndpoint');
    json(res, 200, {
      issuer: fault.discoveryIssuer ?? issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: fault.discoveryTokenEndpoint ?? `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      ...(options.endSession === false ? {} : { end_session_endpoint: `${issuer}/end_session` }),
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      // A provider may list weak algorithms (Keycloak lists HS256; the spec
      // allows none). Listing them here means the client's own refusal is what
      // the tests exercise, not a refusal derived from this list.
      id_token_signing_alg_values_supported: ['RS256', 'HS256', 'none'],
      token_endpoint_auth_methods_supported: acceptedMethods.map((m) => (m === 'basic' ? 'client_secret_basic' : 'client_secret_post')),
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
    });
  }

  function authorize(url: URL, res: ServerResponse): void {
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri');
    // An unknown client or redirect URI gets an error page, never a redirect.
    if (q.get('client_id') !== CLIENT_ID || redirectUri !== REGISTERED_REDIRECT) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('invalid client or redirect_uri');
      return;
    }
    const back = new URL(redirectUri);
    const state = q.get('state');
    if (state !== null) back.searchParams.set('state', state);
    const fault = take('authorizeError');
    const challenge = q.get('code_challenge');
    if (fault.authorizeError) {
      back.searchParams.set('error', fault.authorizeError.error);
      back.searchParams.set('error_description', fault.authorizeError.description);
    } else if (q.get('response_type') !== 'code') {
      back.searchParams.set('error', 'unsupported_response_type');
    } else if (!challenge || q.get('code_challenge_method') !== 'S256') {
      back.searchParams.set('error', 'invalid_request');
      back.searchParams.set('error_description', 'PKCE with S256 is required');
    } else {
      const code = b64url(randomBytes(24));
      codes.set(code, {
        clientId: CLIENT_ID,
        redirectUri,
        codeChallenge: challenge,
        nonce: q.get('nonce') ?? undefined,
        scope: q.get('scope') ?? '',
        used: false,
      });
      back.searchParams.set('code', code);
    }
    res.writeHead(302, { location: back.href });
    res.end();
  }

  function newRefreshToken(subject: string, family: string): string {
    const value = b64url(randomBytes(24));
    refreshTokens.set(value, { subject, family, spent: false, revoked: false });
    return value;
  }

  async function refreshGrant(form: URLSearchParams, res: ServerResponse): Promise<void> {
    refreshCount += 1;
    const failure = take('refreshError').refreshError;
    if (failure) {
      json(res, failure.status, { error: failure.error });
      return;
    }
    const entry = refreshTokens.get(form.get('refresh_token') ?? '');
    if (!entry || entry.revoked) {
      json(res, 400, { error: 'invalid_grant' });
      return;
    }
    if (entry.spent) {
      // Reuse of a spent token: the whole family is revoked.
      for (const e of refreshTokens.values()) if (e.family === entry.family) e.revoked = true;
      json(res, 400, { error: 'invalid_grant' });
      return;
    }
    let next: string | undefined;
    if (rotate) {
      entry.spent = true;
      next = newRefreshToken(entry.subject, entry.family);
    }
    const fault = take('alg', 'issuer', 'audience', 'expiredBySeconds', 'wrongKey', 'refreshNoIdToken', 'refreshSubject', 'refreshDelayMs', 'refreshCutBody');
    const now = Math.floor(Date.now() / 1000);
    const exp = fault.expiredBySeconds !== undefined ? now - fault.expiredBySeconds : now + 300;
    // No nonce: a refresh has none. The token's own subject wins over setUser's.
    const claims: Record<string, unknown> = {
      ...user,
      sub: fault.refreshSubject ?? entry.subject,
      iss: fault.issuer ?? issuer,
      aud: fault.audience ?? CLIENT_ID,
      iat: exp - 300,
      exp,
    };
    const idToken = fault.refreshNoIdToken ? null : await signIdToken(claims, fault);
    if (idToken) lastToken = idToken;
    const body = {
      access_token: b64url(randomBytes(24)),
      token_type: 'Bearer',
      expires_in: 300,
      ...(idToken ? { id_token: idToken } : {}),
      ...(next ? { refresh_token: next } : {}),
    };
    if (fault.refreshCutBody) {
      const text = JSON.stringify(body);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': String(Buffer.byteLength(text)) });
      res.write(text.slice(0, Math.floor(text.length / 2)), () => res.socket?.destroy());
      return;
    }
    if (fault.refreshDelayMs) {
      const timer = setTimeout(() => {
        delayTimers.delete(timer);
        json(res, 200, body);
      }, fault.refreshDelayMs);
      delayTimers.add(timer);
      return;
    }
    json(res, 200, body);
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    tokenCount += 1;
    const form = new URLSearchParams(await readBody(req));
    const basic = basicCredentials(req.headers.authorization);
    const inBody = form.has('client_secret');
    // Exactly one way of sending the secret; the recorded method is the one used.
    const method: 'basic' | 'post' | null = basic && !inBody ? 'basic' : !basic && inBody ? 'post' : null;
    if (method) authMethodsSeen.push(method);
    const id = basic?.id ?? form.get('client_id');
    const secret = basic?.secret ?? form.get('client_secret');
    if (method === null || !acceptedMethods.includes(method) || id !== CLIENT_ID || secret !== CLIENT_SECRET) {
      json(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="fake"' });
      return;
    }
    if (form.get('grant_type') === 'refresh_token') return refreshGrant(form, res);
    if (form.get('grant_type') !== 'authorization_code') {
      json(res, 400, { error: 'unsupported_grant_type' });
      return;
    }
    const code = form.get('code') ?? '';
    const entry = codes.get(code);
    if (!entry || entry.used) {
      json(res, 400, { error: 'invalid_grant', error_description: 'unknown or used code' });
      return;
    }
    // A code is spent on its first presentation, valid or not.
    entry.used = true;
    if (entry.clientId !== id || form.get('redirect_uri') !== entry.redirectUri) {
      json(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      return;
    }
    const verifier = form.get('code_verifier') ?? '';
    if (b64url(createHash('sha256').update(verifier).digest()) !== entry.codeChallenge) {
      json(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      return;
    }

    const fault = take('alg', 'issuer', 'audience', 'nonce', 'expiredBySeconds', 'wrongKey', 'noRefreshToken');
    const now = Math.floor(Date.now() / 1000);
    const exp = fault.expiredBySeconds !== undefined ? now - fault.expiredBySeconds : now + 300;
    const claims: Record<string, unknown> = {
      ...user,
      iss: fault.issuer ?? issuer,
      aud: fault.audience ?? CLIENT_ID,
      iat: exp - 300,
      exp,
      ...(entry.nonce !== undefined || fault.nonce !== undefined ? { nonce: fault.nonce ?? entry.nonce } : {}),
    };
    const idToken = await signIdToken(claims, fault);
    lastToken = idToken;
    json(res, 200, {
      access_token: b64url(randomBytes(24)),
      token_type: 'Bearer',
      expires_in: 300,
      scope: entry.scope,
      id_token: idToken,
      ...(fault.noRefreshToken
        ? {}
        : { refresh_token: newRefreshToken(String(claims.sub), b64url(randomBytes(8))) }),
    });
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      const url = new URL(req.url ?? '/', issuer);
      urlsSeen.push(url.pathname + url.search);
      if (isDown) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('unavailable');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') return discovery(res);
      if (req.method === 'GET' && url.pathname === '/jwks') return json(res, 200, { keys: [publicJwk] });
      if (req.method === 'GET' && url.pathname === '/authorize') return authorize(url, res);
      if (req.method === 'POST' && url.pathname === '/token') return token(req, res);
      if (req.method === 'GET' && url.pathname === '/end_session' && options.endSession !== false) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('signed out');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  };
  const tls = options.tls;
  const server = tls ? createHttpsServer({ key: tls.key, cert: tls.cert }, handler) : createServer(handler);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  issuer = tls ? `https://localhost:${port}` : `http://127.0.0.1:${port}`;

  // GET without following the redirect. Over https it trusts only tls.ca.
  async function getWithoutFollowing(url: string): Promise<{ status: number; location: string | null }> {
    if (!tls) {
      const res = await fetch(url, { redirect: 'manual' });
      await res.arrayBuffer();
      return { status: res.status, location: res.headers.get('location') };
    }
    return new Promise((resolve, reject) => {
      httpsGet(url, { ca: tls.ca === undefined ? [] : [tls.ca] }, (res) => {
        res.resume();
        res.on('end', () => {
          const location = res.headers.location;
          resolve({ status: res.statusCode ?? 0, location: typeof location === 'string' ? location : null });
        });
        res.on('error', reject);
      }).on('error', reject);
    });
  }
  let closed: Promise<void> | null = null;

  return {
    issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    setUser(claims) {
      user = { sub: 'sub-1', ...claims };
    },
    tamper(next) {
      pending = { ...pending, ...next };
    },
    async authorize(authorizationUrl) {
      const { status, location } = await getWithoutFollowing(authorizationUrl);
      if (status !== 302 || !location) throw new Error(`authorize answered ${status} without a redirect`);
      return location;
    },
    down(value) {
      isDown = value;
    },
    tokenRequests: () => tokenCount,
    refreshRequests: () => refreshCount,
    tokenAuthMethods: () => [...authMethodsSeen],
    requestUrls: () => [...urlsSeen],
    revokeRefreshTokens(subject) {
      for (const e of refreshTokens.values()) if (e.subject === subject) e.revoked = true;
    },
    discoveryRequests: () => discoveryCount,
    lastIdToken: () => lastToken,
    close() {
      for (const t of delayTimers) clearTimeout(t);
      delayTimers.clear();
      closed ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closed;
    },
  };
}

/** An OidcConfig for this provider: public URL http://localhost:5173, role map and lifetimes at their defaults. */
export function configFor(p: FakeProvider, overrides: Partial<OidcConfig> = {}): OidcConfig {
  const config = loadAuthConfig({
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: p.issuer,
    OIDC_CLIENT_ID: p.clientId,
    OIDC_CLIENT_SECRET: p.clientSecret,
    CORS_ORIGIN: 'http://localhost:5173',
    ENCRYPTION_SECRET: 'a'.repeat(32),
  });
  if (config.mode !== 'oidc') throw new Error('configFor: expected an OIDC config');
  return { ...config, ...overrides };
}
