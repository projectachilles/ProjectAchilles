import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { ResponseBodyError } from 'openid-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configFor, startFakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider, Tamper } from '../../../__tests__/helpers/fakeOidcProvider.js';
import { createOidcClient, REFRESH_DEADLINE_MS, REFRESH_LOG_INTERVAL_MS, resetRefreshLogForTests } from '../oidcClient.js';
import type { OidcClient, RefreshOutcome } from '../oidcClient.js';

let p: FakeProvider;
let client: OidcClient;
beforeEach(async () => {
  resetRefreshLogForTests();
  p = await startFakeProvider();
  client = createOidcClient(configFor(p));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await p.close();
});

// Keeps the client's log lines out of the test output; tests that read them use the spies.
const quiet = () => ({
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
});

// Signs in as `sub` through `c` and returns the refresh token the provider issued.
async function signedIn(sub = 'sub-1', c: OidcClient = client, provider: FakeProvider = p): Promise<string> {
  provider.setUser({ sub, roles: ['viewer'] });
  const { url, tx } = await c.beginSignIn('/');
  const who = await c.completeSignIn(new URL(await provider.authorize(url)), tx);
  expect(who.refreshToken).toEqual(expect.any(String));
  return who.refreshToken!;
}

const unavailable = (why: string): RefreshOutcome => ({ kind: 'unavailable', why } as RefreshOutcome);

// AbortSignal.timeout runs on Node's own timers, which fake timers do not
// reach; this one runs on the fake setTimeout. Returns the limits requested.
function fakeRequestTimeouts(): number[] {
  const timeouts: number[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    timeouts.push(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    return controller.signal;
  });
  return timeouts;
}

// Waits in real time (setImmediate is not faked) until the condition holds.
async function until(cond: () => boolean): Promise<void> {
  const end = Date.now() + 2_000;
  while (!cond() && Date.now() < end) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

// Requests to these paths wait `ms` on the fake clock before going out; those
// in `failing` then fail as a network error instead. Returns the paths in the
// order their requests started (the wait is on the clock as soon as its path
// is listed), and those that failed.
function slowRequests(paths: string[], ms: number, failing: string[] = []) {
  const real = globalThis.fetch;
  const started: string[] = [];
  const failed: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (paths.includes(path)) {
      started.push(path);
      await new Promise((r) => setTimeout(r, ms));
      if (failing.includes(path)) {
        failed.push(path);
        throw new TypeError('fetch failed');
      }
    }
    return real(input, init);
  });
  return { started, failed };
}

// The body a fetch answers the token endpoint with, other requests going out.
function tokenEndpointAnswers(answer: () => Response | Promise<Response>) {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.endsWith('/token') ? answer() : real(input, init);
  });
}

const DISCOVERY = '/.well-known/openid-configuration';

describe('refresh: the provider still vouches', () => {
  it('returns the new ID token\'s claims and the rotated refresh token', async () => {
    const rt = await signedIn('abc');
    const out = await client.refresh(rt, 'abc');
    expect(out.kind).toBe('ok');
    if (out.kind !== 'ok') return;
    expect(out.claims).toMatchObject({ sub: 'abc', iss: p.issuer, aud: p.clientId, roles: ['viewer'] });
    expect(out.refreshToken).toEqual(expect.any(String));
    expect(out.refreshToken).not.toBe(rt);
    expect(p.refreshRequests()).toBe(1);
    // The new token works; the old one is spent.
    expect((await client.refresh(out.refreshToken!, 'abc')).kind).toBe('ok');
  });

  it('carries a role claim that changed since the sign-in', async () => {
    const rt = await signedIn('abc');
    p.setUser({ sub: 'abc', roles: ['admin'] });
    const out = await client.refresh(rt, 'abc');
    expect(out).toMatchObject({ kind: 'ok', claims: { roles: ['admin'] } });
  });

  it('gives a copy of the claims', async () => {
    const rt = await signedIn('abc');
    const out = await client.refresh(rt, 'abc');
    if (out.kind !== 'ok' || !out.claims) throw new Error('expected claims');
    out.claims.roles = ['changed'];
    p.setUser({ sub: 'abc', roles: ['viewer'] });
    const again = await client.refresh(out.refreshToken!, 'abc');
    expect(again).toMatchObject({ kind: 'ok', claims: { roles: ['viewer'] } });
  });

  it('returns claims null when the answer has no ID token', async () => {
    const rt = await signedIn('abc');
    p.tamper({ refreshNoIdToken: true });
    const out = await client.refresh(rt, 'abc');
    expect(out).toEqual({ kind: 'ok', claims: null, refreshToken: expect.any(String) });
  });

  it('returns refreshToken null when the provider does not rotate (keep the one you have)', async () => {
    const fixed = await startFakeProvider({ rotateRefreshTokens: false });
    try {
      const c = createOidcClient(configFor(fixed));
      const rt = await signedIn('abc', c, fixed);
      const out = await c.refresh(rt, 'abc');
      expect(out).toMatchObject({ kind: 'ok', refreshToken: null, claims: { sub: 'abc' } });
      expect((await c.refresh(rt, 'abc')).kind).toBe('ok');
    } finally {
      await fixed.close();
    }
  });

  it('sends the refresh grant without a scope parameter', async () => {
    const rt = await signedIn('abc');
    const spy = vi.spyOn(globalThis, 'fetch');
    await client.refresh(rt, 'abc');
    const bodies = await Promise.all(spy.mock.calls.map(async ([, init]) => {
      const body = init?.body;
      return body instanceof URLSearchParams ? body : new URLSearchParams(typeof body === 'string' ? body : '');
    }));
    const grant = bodies.find((b) => b.get('grant_type') === 'refresh_token');
    expect(grant).toBeDefined();
    expect(grant!.get('refresh_token')).toBe(rt);
    expect(grant!.has('scope')).toBe(false);
  });

  it('shares the discovery made for the sign-in', async () => {
    const rt = await signedIn('abc');
    await client.refresh(rt, 'abc');
    expect(p.discoveryRequests()).toBe(1);
  });
});

describe('refresh: refused', () => {
  it('when the provider revoked the user\'s refresh tokens', async () => {
    quiet();
    const rt = await signedIn('abc');
    p.revokeRefreshTokens('abc');
    expect(await client.refresh(rt, 'abc')).toEqual({ kind: 'refused' });
  });

  it('when a spent refresh token is presented again', async () => {
    quiet();
    const rt = await signedIn('abc');
    expect((await client.refresh(rt, 'abc')).kind).toBe('ok');
    expect(await client.refresh(rt, 'abc')).toEqual({ kind: 'refused' });
  });

  it('when the token endpoint answers invalid_grant', async () => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper({ refreshError: { status: 400, error: 'invalid_grant' } });
    expect(await client.refresh(rt, 'abc')).toEqual({ kind: 'refused' });
  });

  it('for an unknown refresh token', async () => {
    quiet();
    await signedIn('abc');
    expect(await client.refresh('not-a-token-we-issued', 'abc')).toEqual({ kind: 'refused' });
  });
});

describe('refresh: unavailable, and never refused', () => {
  it('network: nothing listens at the token endpoint', async () => {
    quiet();
    const rt = await signedIn('abc');
    await p.close();
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('network'));
  });

  it('network: nothing listens for discovery', async () => {
    quiet();
    await p.close();
    expect(await createOidcClient(configFor(p)).refresh('rt', 'abc')).toEqual(unavailable('network'));
  });

  it('network: OIDC_CA_CERT_FILE cannot be read', async () => {
    quiet();
    const missing = join(tmpdir(), `achilles-no-such-ca-${randomBytes(8).toString('hex')}.pem`);
    const c = createOidcClient(configFor(p, { caCertFile: missing }));
    expect(await c.refresh('rt', 'abc')).toEqual(unavailable('network'));
    expect(p.discoveryRequests()).toBe(0);
  });

  it('server: the provider answers 503', async () => {
    quiet();
    const rt = await signedIn('abc');
    p.down(true);
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('server'));
  });

  it('server: discovery answers 503', async () => {
    quiet();
    p.down(true);
    expect(await createOidcClient(configFor(p)).refresh('rt', 'abc')).toEqual(unavailable('server'));
  });

  it('server: the token endpoint answers 500 with an OAuth error', async () => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper({ refreshError: { status: 500, error: 'server_error' } });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('server'));
    // The token was not spent.
    expect((await client.refresh(rt, 'abc')).kind).toBe('ok');
  });

  it('timeout: the answer takes longer than 10 seconds', async () => {
    quiet();
    const rt = await signedIn('abc');
    const timeouts = fakeRequestTimeouts();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    p.tamper({ refreshDelayMs: 60_000 });
    const pending = client.refresh(rt, 'abc');
    let settled = false;
    void pending.then(() => { settled = true; });
    // Wait for the request to reach the provider before moving the clock (in
    // real time: vi.waitFor would move the fake clock while it polls).
    await until(() => p.refreshRequests() === 1);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toEqual(unavailable('timeout'));
    expect(timeouts).toContain(10_000);
  });

  it.each([
    ['invalid_client', 401],
    ['invalid_client', 400],
    ['unauthorized_client', 400],
  ])('client_rejected: the token endpoint answers %s (%i)', async (error, status) => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper({ refreshError: { status, error } });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('client_rejected'));
  });

  it('client_rejected: a 401 challenge to the console\'s own credentials', async () => {
    quiet();
    const rt = await signedIn('abc');
    const wrong = createOidcClient(configFor(p, { clientSecret: 'not-the-secret' }));
    expect(await wrong.refresh(rt, 'abc')).toEqual(unavailable('client_rejected'));
    // The provider did not spend the token.
    expect((await client.refresh(rt, 'abc')).kind).toBe('ok');
  });

  it.each<[string, Tamper]>([
    ['a token signed with another key', { wrongKey: true }],
    ['an unsigned token', { alg: 'none' }],
    ['a token signed with the client secret', { alg: 'HS256' }],
    ['a wrong issuer', { issuer: 'https://evil.example' }],
    ['a wrong audience', { audience: 'someone-else' }],
    ['an expired token', { expiredBySeconds: 3600 }],
  ])('bad_token: %s', async (_name, fault) => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper(fault);
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('bad_token'));
  });

  it('other_subject: a valid ID token for someone else', async () => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper({ refreshSubject: 'someone-else' });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('other_subject'));
  });

  it('other_subject: the expected subject is not the token\'s', async () => {
    quiet();
    const rt = await signedIn('abc');
    expect(await client.refresh(rt, 'xyz')).toEqual(unavailable('other_subject'));
  });

  it.each([500, 502])('server, never refused: the token endpoint answers invalid_grant with %i', async (status) => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper({ refreshError: { status, error: 'invalid_grant' } });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('server'));
  });

  it('refuses only at a 4xx status, whatever error the library hands over', async () => {
    quiet();
    const rt = await signedIn('abc');
    let status = 502;
    tokenEndpointAnswers(() => {
      throw new ResponseBodyError('server responded with an error in the response body', {
        cause: { error: 'invalid_grant' }, response: new Response(null, { status }),
      });
    });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('server'));
    status = 400;
    expect(await client.refresh(rt, 'abc')).toEqual({ kind: 'refused' });
  });

  it('network: a 200 answer cut short mid-body (the token was spent at the provider)', async () => {
    const { warn } = quiet();
    const rt = await signedIn('abc');
    p.tamper({ refreshCutBody: true });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('network'));
    // Read as a lost answer (a failed parse of the body), not as a plain network failure.
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('refreshing a sign-in failed'));
    expect(line).toContain('(network)');
    expect(line).toContain('"OAUTH_PARSE_ERROR"');
  });

  it('bad_token: a complete 200 answer whose ID token has a garbled segment', async () => {
    quiet();
    const rt = await signedIn('abc');
    tokenEndpointAnswers(() => new Response(JSON.stringify({
      access_token: 'a', token_type: 'Bearer', expires_in: 300, refresh_token: 'r',
      id_token: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.%%%not-base64url%%%.c2lnbmF0dXJl',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('bad_token'));
  });

  it('timeout: a 200 answer whose body stops at the time limit', async () => {
    quiet();
    const rt = await signedIn('abc');
    tokenEndpointAnswers(() => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"access_token":"a'));
        c.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('timeout'));
  });

  it('bad_token: a complete 200 answer that is not JSON', async () => {
    quiet();
    const rt = await signedIn('abc');
    tokenEndpointAnswers(() => new Response('{"access_token": nope', {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('bad_token'));
  });

  it.each([
    ['invalid_request', 400],
    ['invalid_scope', 400],
    ['temporarily_unavailable', 429],
    ['access_denied', 403],
  ])('other: the token endpoint answers %s (%i)', async (error, status) => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper({ refreshError: { status, error } });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('other'));
  });

  it('other: a 404 with no OAuth body from the token endpoint', async () => {
    quiet();
    const rt = await signedIn('abc');
    p.tamper({ discoveryTokenEndpoint: `${p.issuer}/nowhere` });
    expect(await createOidcClient(configFor(p)).refresh(rt, 'abc')).toEqual(unavailable('other'));
  });

  it('other: a discovery document that names another issuer', async () => {
    quiet();
    p.tamper({ discoveryIssuer: 'https://evil.example' });
    expect(await createOidcClient(configFor(p)).refresh('rt', 'abc')).toEqual(unavailable('other'));
  });

  it('other: an empty refresh token, without throwing', async () => {
    quiet();
    await expect(client.refresh('', 'abc')).resolves.toEqual(unavailable('other'));
  });
});

describe('refresh: one overall time limit', () => {
  it('is 25 seconds', () => {
    expect(REFRESH_DEADLINE_MS).toBe(25_000);
  });

  it('times out at 25 s, not before, when discovery, the token answer and the key set are each slow but under 10 s', async () => {
    quiet();
    const rt = await signedIn('abc');
    // A client that has not discovered yet: discovery and the key set are fetched again.
    const fresh = createOidcClient(configFor(p));
    fakeRequestTimeouts();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { started } = slowRequests([DISCOVERY, '/token', '/jwks'], 9_000);
    let settled = false;
    const pending = fresh.refresh(rt, 'abc').finally(() => { settled = true; });
    await until(() => started.length === 1);
    await vi.advanceTimersByTimeAsync(9_000); // 9 s: discovery answers
    await until(() => started.includes('/token'));
    await vi.advanceTimersByTimeAsync(9_000); // 18 s: the token endpoint answers
    await until(() => started.includes('/jwks'));
    await vi.advanceTimersByTimeAsync(6_900); // 24.9 s
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200); // 25.1 s
    await until(() => settled);
    expect(await pending).toEqual(unavailable('timeout'));
  });

  it('leaves no timer pending when the exchange settles first', async () => {
    const rt = await signedIn('abc');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { started } = slowRequests(['/token'], 5_000);
    const pending = client.refresh(rt, 'abc');
    await until(() => started.length === 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toMatchObject({ kind: 'ok' });
    // fetch's idle-connection timer (a few seconds) is on the same fake clock:
    // let it run out. 15 s in all, short of the 25 s limit, so a limit timer
    // left behind would still be counted.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards a failure that comes after the limit: no unhandled rejection, no second log line', async () => {
    const { warn } = quiet();
    const rt = await signedIn('abc');
    const fresh = createOidcClient(configFor(p));
    fakeRequestTimeouts();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The key set request fails as a network error at 27 s, after the limit.
    const { started, failed } = slowRequests([DISCOVERY, '/token', '/jwks'], 9_000, ['/jwks']);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let settled = false;
      const pending = fresh.refresh(rt, 'abc').finally(() => { settled = true; });
      await until(() => started.length === 1);
      await vi.advanceTimersByTimeAsync(9_000);
      await until(() => started.includes('/token'));
      await vi.advanceTimersByTimeAsync(9_000);
      await until(() => started.includes('/jwks'));
      await vi.advanceTimersByTimeAsync(7_100); // 25.1 s
      await until(() => settled);
      expect(await pending).toEqual(unavailable('timeout'));
      await vi.advanceTimersByTimeAsync(5_000); // 30.1 s: the late failure
      await until(() => failed.length === 1);
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
      const refreshLines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('refreshing a sign-in failed'));
      expect(refreshLines).toHaveLength(1);
      expect(refreshLines[0]).toContain('(timeout)');
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('refresh: logging', () => {
  it('logs one warning per failed refresh, naming the reason and the OAuth error code', async () => {
    const { warn } = quiet();
    const rt = await signedIn('abc');
    warn.mockClear();
    p.tamper({ refreshError: { status: 400, error: 'invalid_scope' } });
    await client.refresh(rt, 'abc');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('(other)');
    expect(String(warn.mock.calls[0][0])).toContain('invalid_scope');

    warn.mockClear();
    p.revokeRefreshTokens('abc');
    await client.refresh(rt, 'abc');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('(refused)');
    expect(String(warn.mock.calls[0][0])).toContain('invalid_grant');
  });

  it('writes the warning at most once per reason per 5 minutes; the first of each reason always', async () => {
    const { warn } = quiet();
    const rt = await signedIn('abc');
    warn.mockClear();
    const refreshLines = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('refreshing a sign-in failed'));
    // Only Date is faked: sockets and the client's own limits run on real timers.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const start = Date.now();
    p.down(true);
    for (let i = 0; i < 3; i += 1) expect(await client.refresh(rt, 'abc')).toEqual(unavailable('server'));
    expect(refreshLines()).toHaveLength(1);
    expect(refreshLines()[0]).toContain('(server)');
    // Another reason is written the first time it comes.
    p.down(false);
    p.tamper({ refreshError: { status: 400, error: 'invalid_scope' } });
    await client.refresh(rt, 'abc');
    expect(refreshLines()).toHaveLength(2);
    expect(refreshLines()[1]).toContain('(other)');
    // Just short of 5 minutes after the first: still not written, and nothing counts it.
    p.down(true);
    vi.setSystemTime(start + REFRESH_LOG_INTERVAL_MS - 1);
    await client.refresh(rt, 'abc');
    expect(refreshLines()).toHaveLength(2);
    vi.setSystemTime(start + REFRESH_LOG_INTERVAL_MS);
    await client.refresh(rt, 'abc');
    expect(refreshLines()).toHaveLength(3);
    expect(refreshLines()[2]).toBe(refreshLines()[0]);
    await client.refresh(rt, 'abc');
    expect(refreshLines()).toHaveLength(3);
  });

  it('is 5 minutes', () => {
    expect(REFRESH_LOG_INTERVAL_MS).toBe(5 * 60_000);
  });

  it('a rejected client keeps its own error line even when its warning is not written', async () => {
    quiet();
    vi.resetModules();
    const fresh = await import('../oidcClient.js');
    const c = fresh.createOidcClient(configFor(p));
    const rt = await signedIn('abc', c);
    const warn = vi.mocked(console.warn);
    const error = vi.mocked(console.error);
    warn.mockClear();
    error.mockClear();
    // The second client_rejected warning within 5 minutes is not written; the error line is its own.
    p.tamper({ refreshError: { status: 401, error: 'invalid_client' } });
    expect(await c.refresh(rt, 'abc')).toEqual(unavailable('client_rejected'));
    p.tamper({ refreshError: { status: 401, error: 'invalid_client' } });
    expect(await c.refresh(rt, 'abc')).toEqual(unavailable('client_rejected'));
    const lines = warn.mock.calls.map((x) => String(x[0])).filter((l) => l.includes('(client_rejected)'));
    expect(lines).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('logs nothing for a refresh that succeeds', async () => {
    const { warn, error } = quiet();
    const rt = await signedIn('abc');
    warn.mockClear();
    await client.refresh(rt, 'abc');
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('logs a rejected client once per process, at error level', async () => {
    quiet();
    // A fresh module: the once-per-process flag starts unset.
    vi.resetModules();
    const fresh = await import('../oidcClient.js');
    const c = fresh.createOidcClient(configFor(p));
    const rt = await signedIn('abc', c);
    const error = vi.mocked(console.error);
    error.mockClear();
    p.tamper({ refreshError: { status: 401, error: 'invalid_client' } });
    expect(await c.refresh(rt, 'abc')).toEqual(unavailable('client_rejected'));
    p.tamper({ refreshError: { status: 400, error: 'unauthorized_client' } });
    expect(await fresh.createOidcClient(configFor(p)).refresh(rt, 'abc')).toEqual(unavailable('client_rejected'));
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toMatch(/client/i);
  });

  it('never logs a refresh token, an ID token, the client secret or a provider\'s description', async () => {
    const spies = [
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];
    const tokens: string[] = [];
    const rt = await signedIn('abc');
    tokens.push(rt);

    const ok = await client.refresh(rt, 'abc');
    if (ok.kind !== 'ok') throw new Error('expected ok');
    tokens.push(ok.refreshToken!, p.lastIdToken()!);
    let current = ok.refreshToken!;

    for (const fault of [
      { wrongKey: true }, { expiredBySeconds: 3600 }, { refreshSubject: 'someone-else' },
      { refreshError: { status: 400, error: 'invalid_scope' } },
      { refreshError: { status: 401, error: 'invalid_client' } },
      { refreshError: { status: 500, error: 'server_error' } },
    ] satisfies Tamper[]) {
      p.tamper(fault);
      const out = await client.refresh(current, 'abc');
      expect(out.kind).toBe('unavailable');
      if (p.lastIdToken()) tokens.push(p.lastIdToken()!);
      // A refused answer did not rotate; an answered one did, so sign in again for the next.
      current = await signedIn('abc');
      tokens.push(current, p.lastIdToken()!);
    }
    await client.refresh(rt, 'abc'); // spent: refused, the family revoked
    await client.refresh(current, 'xyz');
    await new Promise((r) => setImmediate(r));

    // inspect, not String: a token nested in a logged object is seen too.
    const out = spies.flatMap((s) => s.mock.calls).flat().map((a) => inspect(a, { depth: 10 })).join('\n');
    expect(out).not.toBe('');
    for (const t of tokens) expect(out).not.toContain(t);
    expect(out).not.toContain(p.clientSecret);
  });

  it('logs no error_description from the provider', async () => {
    const { warn } = quiet();
    const rt = await signedIn('abc');
    // The fake sends only `error`; give it a description through a fetch that answers by hand.
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/token')) {
        return new Response(JSON.stringify({ error: 'invalid_request', error_description: `PROVIDER-DETAIL-${rt}` }), {
          status: 400, headers: { 'content-type': 'application/json' },
        });
      }
      return real(input, init);
    });
    expect(await client.refresh(rt, 'abc')).toEqual(unavailable('other'));
    const out = warn.mock.calls.flat().map(String).join('\n');
    expect(out).toContain('invalid_request');
    expect(out).not.toContain('PROVIDER-DETAIL');
  });
});
