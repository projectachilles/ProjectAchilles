import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import request from 'supertest';
import type { Response as TestResponse } from 'supertest';
import { inspect } from 'node:util';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

// The modules under test read the mode while they load: OIDC mode, and a
// stray load of the Clerk SDK fails the test. The transaction cookie is
// sealed with ENCRYPTION_SECRET from the environment.
const saved = vi.hoisted(() => {
  const secret = process.env.ENCRYPTION_SECRET;
  process.env.AUTH_MODE = 'oidc';
  process.env.ENCRYPTION_SECRET = 'a'.repeat(32);
  return { secret };
});
vi.mock('@clerk/express', () => { throw new Error('Clerk was loaded in OIDC mode'); });
vi.mock('@clerk/backend', () => { throw new Error('Clerk was loaded in OIDC mode'); });
afterAll(() => {
  delete process.env.AUTH_MODE;
  if (saved.secret === undefined) delete process.env.ENCRYPTION_SECRET;
  else process.env.ENCRYPTION_SECRET = saved.secret;
});

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { createAuthRouter, logSafeUrl } = await import('../auth.routes.js');
const { buildSessionAuth } = await import('../../middleware/authChain.js');
const { requireClerkAuth } = await import('../../middleware/clerk.middleware.js');
const { acceptApiKey } = await import('../../middleware/apiKeyAuth.middleware.js');
const { createOidcClient } = await import('../../services/auth/oidcClient.js');
const { listAuthUsers } = await import('../../services/auth/authUsers.js');
const { seal } = await import('../../services/auth/sealed.js');
const { generateApiKey } = await import('../../services/apiKeys/apiKeys.service.js');

type Agent = ReturnType<typeof request.agent>;

let p: FakeProvider;
let config: OidcConfig;
let app: express.Express;
let agent: Agent;
let warn: MockInstance<typeof console.warn>;

// The app of server.ts in small: body parser, the session chain, an optional
// API key middleware, the sign-in router, and a route that needs a principal.
async function buildApp(cfg: OidcConfig, opts: { apiKeys?: boolean } = {}): Promise<express.Express> {
  const a = express();
  a.use(express.json());
  a.use(await buildSessionAuth(cfg));
  if (opts.apiKeys) a.use(acceptApiKey());
  a.use('/api/auth', createAuthRouter(cfg, { client: createOidcClient(cfg) }));
  const ok = (_req: Request, res: Response) => { res.json({ ok: true }); };
  a.get('/api/x', requireClerkAuth(), ok);
  a.post('/api/x', requireClerkAuth(), ok);
  return a;
}

beforeEach(async () => {
  testDb = createTestDatabase();
  p = await startFakeProvider();
  p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
  config = configFor(p);
  app = await buildApp(config);
  agent = request.agent(app);
  // The client logs one [oidc] line per failure; tests that read logs use the spy.
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await p.close();
});

const signIn = async (a: Agent, returnTo = '/tests'): Promise<TestResponse> => {
  const start = await a.get('/api/auth/oidc/login').query({ returnTo });
  const cb = new URL(await p.authorize(start.headers.location));
  return a.get(cb.pathname + cb.search);
};

function setCookies(res: TestResponse): string[] {
  const h = res.headers['set-cookie'] as unknown;
  if (Array.isArray(h)) return h.map(String);
  return typeof h === 'string' ? [h] : [];
}
// The full Set-Cookie line for one cookie name, or undefined.
function setCookieFor(res: TestResponse, name: string): string | undefined {
  return setCookies(res).find((c) => c.startsWith(`${name}=`));
}
function cookieValueOf(res: TestResponse, name: string): string | undefined {
  const line = setCookieFor(res, name);
  return line === undefined ? undefined : line.slice(name.length + 1).split(';')[0];
}
const sessionCookieOf = (res: TestResponse) => cookieValueOf(res, 'achilles_session');

describe('sign-in routes (OIDC mode)', () => {
  it('signs in, answers the session, and signs out', async () => {
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['operator', 'admin'] });
    const done = await signIn(agent);
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe('/tests');
    const me = await agent.get('/api/auth/session');
    expect(me.status).toBe(200);
    expect(me.body).toEqual({
      user: { id: expect.stringMatching(/^ou_/), name: 'Ana', email: 'ana@example.org' },
      role: 'admin', csrfToken: expect.any(String), expiresAt: expect.any(String),
    });
    expect((await agent.post('/api/x')).status).toBe(403);
    expect((await agent.post('/api/x').set('X-CSRF-Token', me.body.csrfToken)).status).toBe(200);
    const out = await agent.post('/api/auth/logout').set('X-CSRF-Token', me.body.csrfToken);
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ success: true, logoutUrl: null });
    expect((await agent.get('/api/auth/session')).status).toBe(401);
    expect((await agent.get('/api/x')).status).toBe(401);
  });

  it('answers the session lifetime it set, with the user row\'s id', async () => {
    const before = Date.now();
    await signIn(agent);
    const me = await agent.get('/api/auth/session');
    const expires = new Date(me.body.expiresAt).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + 12 * 3_600_000 - 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 12 * 3_600_000);
    expect(listAuthUsers().map((u) => [u.id, u.subject, u.role])).toEqual([[me.body.user.id, 's1', 'admin']]);
  });

  it('same token twice: a second load of the session does not change the CSRF token', async () => {
    await signIn(agent);
    const first = await agent.get('/api/auth/session');
    const second = await agent.get('/api/auth/session');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.csrfToken).toEqual(expect.any(String));
    expect(second.body.csrfToken).toBe(first.body.csrfToken);
    expect(second.body.expiresAt).toBe(first.body.expiresAt);
    // The token is still the one a write needs.
    expect((await agent.post('/api/x').set('X-CSRF-Token', first.body.csrfToken)).status).toBe(200);
  });

  it('old session: signing in again ends the session the browser held', async () => {
    const first = sessionCookieOf(await signIn(agent));
    expect(first).toEqual(expect.any(String));
    const second = sessionCookieOf(await signIn(agent));
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    expect((await request(app).get('/api/x').set('Cookie', `achilles_session=${first}`)).status).toBe(401);
    expect((await request(app).get('/api/x').set('Cookie', `achilles_session=${second}`)).status).toBe(200);
  });

  it('a callback that arrives cross-site with an old session cookie completes and ends the old session', async () => {
    const first = sessionCookieOf(await signIn(agent));
    const start = await agent.get('/api/auth/oidc/login').set('Sec-Fetch-Site', 'cross-site').query({ returnTo: '/tests' });
    expect(start.status).toBe(302);
    expect(start.headers.location.startsWith(`${p.issuer}/authorize?`)).toBe(true);
    const cb = new URL(await p.authorize(start.headers.location));
    const done = await agent.get(cb.pathname + cb.search).set('Sec-Fetch-Site', 'cross-site');
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe('/tests');
    const second = sessionCookieOf(done);
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    expect((await request(app).get('/api/x').set('Cookie', `achilles_session=${first}`)).status).toBe(401);
    expect((await agent.get('/api/auth/session')).status).toBe(200);
  });

  it('gives no session without a mapped role', async () => {
    for (const claims of [{ sub: 'n1' }, { sub: 'n2', roles: ['Everyone'] }]) {
      p.setUser(claims);
      const res = await signIn(request.agent(app));
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/no-access');
      expect(String(res.headers['set-cookie'])).not.toContain('achilles_session=');
    }
    expect(listAuthUsers()).toEqual([]);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 0 });
    // One warning per refusal, naming the subject and the claim, never its values.
    const lines = warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('no-access') || l.includes('role'));
    expect(lines.some((l) => l.includes('n2') && l.includes('roles'))).toBe(true);
    expect(lines.join('\n')).not.toContain('Everyone');
  });

  it('ends at the signed-out page for a callback with no transaction, a wrong state, or a provider error', async () => {
    expect((await request(app).get('/api/auth/oidc/callback?code=a&state=b')).headers.location)
      .toBe('/signed-out?reason=expired');

    // Wrong state: a second browser's transaction with the first browser's callback.
    const startA = await agent.get('/api/auth/oidc/login');
    const cbA = new URL(await p.authorize(startA.headers.location));
    const other = request.agent(app);
    await other.get('/api/auth/oidc/login');
    const wrong = await other.get(cbA.pathname + cbA.search);
    expect(wrong.status).toBe(302);
    expect(wrong.headers.location).toBe('/signed-out?reason=sign_in_failed');
    expect(sessionCookieOf(wrong)).toBeUndefined();

    // The provider refuses: its text is logged by the client, never sent.
    p.tamper({ authorizeError: { error: 'access_denied', description: 'PROVIDER-DETAIL-123' } });
    const refused = await signIn(request.agent(app));
    expect(refused.status).toBe(302);
    expect(refused.headers.location).toBe('/signed-out?reason=sign_in_failed');
    expect(refused.headers.location).not.toContain('PROVIDER-DETAIL-123');
    expect(refused.text).not.toContain('PROVIDER-DETAIL-123');
    expect(JSON.stringify(refused.headers)).not.toContain('PROVIDER-DETAIL-123');
    expect(listAuthUsers()).toEqual([]);
  });

  it('reads a transaction it cannot use as expired', async () => {
    const start = await request(app).get('/api/auth/oidc/login');
    const tx = cookieValueOf(start, 'achilles_oidc_tx');
    expect(tx).toEqual(expect.any(String));
    const cb = new URL(await p.authorize(start.headers.location));
    const callback = (cookie: string) => request(app).get(cb.pathname + cb.search).set('Cookie', cookie);
    const good = { state: 's', nonce: 'n', verifier: 'v', returnTo: '/', expiresAt: Date.now() + 60_000 };
    const cases = [
      `achilles_oidc_tx=${tx}; achilles_oidc_tx=${tx}`, // sent twice
      `achilles_oidc_tx=${tx}x`, // tampered
      `achilles_oidc_tx=${seal('another-purpose', JSON.stringify(good))}`,
      `achilles_oidc_tx=${seal('oidc-tx-v1', 'not json')}`,
      `achilles_oidc_tx=${seal('oidc-tx-v1', JSON.stringify({ ...good, verifier: 7 }))}`,
      `achilles_oidc_tx=${seal('oidc-tx-v1', JSON.stringify({ ...good, expiresAt: String(good.expiresAt) }))}`,
      `achilles_oidc_tx=${seal('oidc-tx-v1', JSON.stringify([good]))}`,
      `achilles_oidc_tx=${seal('oidc-tx-v1', JSON.stringify({ ...good, expiresAt: Date.now() - 1 }))}`,
    ];
    for (const cookie of cases) {
      const res = await callback(cookie);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/signed-out?reason=expired');
    }
    // None of them reached the provider's token endpoint; the real transaction still works.
    expect(p.tokenRequests()).toBe(0);
    const done = await callback(`achilles_oidc_tx=${tx}`);
    expect(done.headers.location).toBe('/');
    expect(p.tokenRequests()).toBe(1);
  });

  it('callback twice: the second time ends at the signed-out page and the session stays', async () => {
    const start = await agent.get('/api/auth/oidc/login');
    const cb = new URL(await p.authorize(start.headers.location));
    expect((await agent.get(cb.pathname + cb.search)).headers.location).toBe('/');
    const again = await agent.get(cb.pathname + cb.search);
    expect(again.status).toBe(302);
    expect(again.headers.location).toBe('/signed-out?reason=expired');
    expect((await agent.get('/api/auth/session')).status).toBe(200);
    // The code was spent once.
    expect(p.tokenRequests()).toBe(1);
  });

  it('never redirects to another site', async () => {
    for (const returnTo of ['https://evil.example', '//evil.example', '/\\evil.example', '/api/x']) {
      expect((await signIn(request.agent(app), returnTo)).headers.location).toBe('/');
    }
  });

  it('provider down: sign-in says so, the rest of the API works, and it recovers', async () => {
    const appWithApiKeyAuth = await buildApp(config, { apiKeys: true });
    const key = generateApiKey({ name: 'k', scope: 'read', createdBy: 'u', orgId: null });
    // Signed in through another app (another client), so this app's client
    // has not read the provider's discovery document yet when it goes down.
    const before = sessionCookieOf(await signIn(request.agent(appWithApiKeyAuth)));

    p.down(true);
    const login = await agent.get('/api/auth/oidc/login');
    expect(login.status).toBe(302);
    expect(login.headers.location).toBe('/signed-out?reason=provider_unreachable');
    expect(setCookieFor(login, 'achilles_oidc_tx')).toBeUndefined();
    expect((await request(appWithApiKeyAuth).get('/api/x').set('Authorization', `Bearer ${key.key}`)).status).toBe(200);
    // A session made before the outage keeps working: it never asks the provider.
    expect((await request(app).get('/api/x').set('Cookie', `achilles_session=${before}`)).status).toBe(200);

    p.down(false);
    expect((await signIn(agent)).headers.location).toBe('/tests');
  });

  it('says the provider is unreachable when it goes down between the start and the callback', async () => {
    const start = await agent.get('/api/auth/oidc/login');
    const cb = new URL(await p.authorize(start.headers.location));
    p.down(true);
    const res = await agent.get(cb.pathname + cb.search);
    expect(res.headers.location).toBe('/signed-out?reason=provider_unreachable');
    expect(sessionCookieOf(res)).toBeUndefined();
  });

  it('sets host-only, HttpOnly, Secure, SameSite=Lax cookies when the public URL is https', async () => {
    // The fake provider accepts only the http://localhost redirect URI, so the
    // https case is the same config with Secure cookies on, which is what
    // loadAuthConfig derives from an https public URL.
    const httpsApp = await buildApp(configFor(p, { secureCookies: true }));
    const start = await request(httpsApp).get('/api/auth/oidc/login');
    const tx = String(start.headers['set-cookie']);
    expect(tx.startsWith('__Host-achilles_oidc_tx=')).toBe(true);
    for (const part of ['Max-Age=600', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) expect(tx.split('; ')).toContain(part);
    expect(tx).not.toMatch(/Domain=/i);

    const cb = new URL(await p.authorize(start.headers.location));
    const txValue = cookieValueOf(start, '__Host-achilles_oidc_tx');
    const done = await request(httpsApp).get(cb.pathname + cb.search).set('Cookie', `__Host-achilles_oidc_tx=${txValue}`);
    expect(done.headers.location).toBe('/');
    const session = setCookieFor(done, '__Host-achilles_session');
    expect(session).toEqual(expect.any(String));
    for (const part of ['Max-Age=43200', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) expect(session!.split('; ')).toContain(part);
    expect(session).not.toMatch(/Domain=/i);
    expect(setCookieFor(done, 'achilles_session')).toBeUndefined();

    const value = cookieValueOf(done, '__Host-achilles_session');
    const me = await request(httpsApp).get('/api/auth/session').set('Cookie', `__Host-achilles_session=${value}`);
    expect(me.status).toBe(200);
    expect(me.body.role).toBe('admin');
  });

  it('sets the cookies without the prefix and without Secure on http://localhost', async () => {
    const start = await request(app).get('/api/auth/oidc/login');
    const tx = setCookieFor(start, 'achilles_oidc_tx');
    expect(tx).toEqual(expect.any(String));
    for (const part of ['Max-Age=600', 'Path=/', 'HttpOnly', 'SameSite=Lax']) expect(tx!.split('; ')).toContain(part);
    expect(tx!.split('; ')).not.toContain('Secure');
    const done = await signIn(agent);
    const session = setCookieFor(done, 'achilles_session');
    for (const part of ['Max-Age=43200', 'Path=/', 'HttpOnly', 'SameSite=Lax']) expect(session!.split('; ')).toContain(part);
    expect(session!.split('; ')).not.toContain('Secure');
  });

  it('clears the transaction cookie on every way out of the callback', async () => {
    const cleared = (res: TestResponse) => {
      const line = setCookieFor(res, 'achilles_oidc_tx');
      expect(line).toEqual(expect.any(String));
      const parts = line!.split('; ');
      expect(parts[0]).toBe('achilles_oidc_tx=');
      for (const part of ['Path=/', 'HttpOnly', 'SameSite=Lax', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT']) expect(parts).toContain(part);
      expect(line).not.toMatch(/Domain=/i);
    };
    const begin = async (a: Agent) => {
      const start = await a.get('/api/auth/oidc/login');
      const cb = new URL(await p.authorize(start.headers.location));
      return () => a.get(cb.pathname + cb.search);
    };

    // Signed in.
    const ok = await signIn(request.agent(app));
    expect(ok.headers.location).toBe('/tests');
    cleared(ok);
    // No role.
    p.setUser({ sub: 'n1' });
    const noRole = await signIn(request.agent(app));
    expect(noRole.headers.location).toBe('/no-access');
    cleared(noRole);
    p.setUser({ sub: 's1', roles: ['admin'] });
    // Refused by the provider.
    p.tamper({ authorizeError: { error: 'access_denied', description: 'no' } });
    const failed = await signIn(request.agent(app));
    expect(failed.headers.location).toBe('/signed-out?reason=sign_in_failed');
    cleared(failed);
    // No transaction, and an unreadable one.
    const none = await request(app).get('/api/auth/oidc/callback?code=a&state=b');
    expect(none.headers.location).toBe('/signed-out?reason=expired');
    cleared(none);
    const bad = await request(app).get('/api/auth/oidc/callback?code=a&state=b').set('Cookie', 'achilles_oidc_tx=zzz');
    expect(bad.headers.location).toBe('/signed-out?reason=expired');
    cleared(bad);
    // The provider is down at the callback.
    const unreachable = await begin(request.agent(app));
    p.down(true);
    const down = await unreachable();
    expect(down.headers.location).toBe('/signed-out?reason=provider_unreachable');
    cleared(down);
    p.down(false);
    // An unexpected failure after the provider answered (the database is gone).
    const broken = await begin(request.agent(app));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    testDb.close();
    const crashed = await broken();
    expect(crashed.status).toBe(302);
    expect(crashed.headers.location).toBe('/signed-out?reason=sign_in_failed');
    cleared(crashed);
    expect(sessionCookieOf(crashed)).toBeUndefined();
    const logged = [...errors.mock.calls, ...warn.mock.calls].map((c) => c.join(' '));
    expect(logged.some((l) => l.startsWith('[auth]'))).toBe(true);
  });

  it('answers 401 for the session and sign-out without a session, and no-store on all four routes', async () => {
    const session = await request(app).get('/api/auth/session');
    expect(session.status).toBe(401);
    expect(session.body).toEqual({ success: false, error: 'Not signed in' });
    expect(session.headers['cache-control']).toBe('no-store');
    const logout = await request(app).post('/api/auth/logout');
    expect(logout.status).toBe(401);
    expect(logout.body).toEqual({ success: false, error: 'Not signed in' });
    expect(logout.headers['cache-control']).toBe('no-store');
    // A cookie that names no live session is no session either.
    const stale = await request(app).get('/api/auth/session').set('Cookie', `achilles_session=${'A'.repeat(43)}`);
    expect(stale.status).toBe(401);

    const start = await agent.get('/api/auth/oidc/login');
    expect(start.headers['cache-control']).toBe('no-store');
    const cb = new URL(await p.authorize(start.headers.location));
    const done = await agent.get(cb.pathname + cb.search);
    expect(done.headers['cache-control']).toBe('no-store');
    const me = await agent.get('/api/auth/session');
    expect(me.headers['cache-control']).toBe('no-store');
    const out = await agent.post('/api/auth/logout').set('X-CSRF-Token', me.body.csrfToken);
    expect(out.headers['cache-control']).toBe('no-store');
    // Sign-out clears the session cookie with the flags it was set with.
    const clear = setCookieFor(out, 'achilles_session');
    expect(clear).toEqual(expect.any(String));
    for (const part of ['achilles_session=', 'Path=/', 'HttpOnly', 'SameSite=Lax']) expect(clear!.split('; ')).toContain(part);
  });

  it('refuses sign-out without the CSRF token, and the session stays', async () => {
    await signIn(agent);
    const out = await agent.post('/api/auth/logout');
    expect(out.status).toBe(403);
    expect((await agent.get('/api/auth/session')).status).toBe(200);
  });

  it('answers the provider\'s sign-out address when OIDC_LOGOUT is provider', async () => {
    const providerApp = await buildApp(configFor(p, { logout: 'provider' }));
    const a = request.agent(providerApp);
    await signIn(a);
    const me = await a.get('/api/auth/session');
    const out = await a.post('/api/auth/logout').set('X-CSRF-Token', me.body.csrfToken);
    expect(out.status).toBe(200);
    expect(out.body.success).toBe(true);
    const url = new URL(out.body.logoutUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`${p.issuer}/end_session`);
    expect(url.searchParams.get('client_id')).toBe(p.clientId);
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe('http://localhost:5173/signed-out');
    expect((await a.get('/api/auth/session')).status).toBe(401);
  });

  it('limits sign-in attempts per address', async () => {
    const codes: number[] = [];
    let limited: TestResponse | undefined;
    for (let i = 0; i < 35; i++) {
      const res = await request(app).get('/api/auth/oidc/login');
      codes.push(res.status);
      if (res.status === 429) limited = res;
    }
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(5);
    expect(codes.slice(0, 30).every((c) => c === 302)).toBe(true);
    expect(limited!.body).toEqual({ success: false, error: 'Too many sign-in attempts' });
    expect(limited!.headers['cache-control']).toBe('no-store');
    // The callback shares the budget; the session route does not.
    expect((await request(app).get('/api/auth/oidc/callback')).status).toBe(429);
    expect((await request(app).get('/api/auth/session')).status).toBe(401);
  });

  it('answers nothing but /config in Clerk mode', async () => {
    const clerkApp = express().use('/api/auth', createAuthRouter({ mode: 'clerk' }));
    for (const path of ['/oidc/login', '/oidc/callback', '/session']) {
      expect((await request(clerkApp).get('/api/auth' + path)).status).toBe(404);
    }
    expect((await request(clerkApp).post('/api/auth/logout')).status).toBe(404);
    expect((await request(clerkApp).get('/api/auth/config')).body).toEqual({ mode: 'clerk' });
  });

  it('logs no token, code or cookie value', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const start = await agent.get('/api/auth/oidc/login').query({ returnTo: '/tests' });
    const tx = cookieValueOf(start, 'achilles_oidc_tx')!;
    const cb = new URL(await p.authorize(start.headers.location));
    const done = await agent.get(cb.pathname + cb.search);
    const session = sessionCookieOf(done)!;
    const me = await agent.get('/api/auth/session');
    await agent.post('/api/auth/logout').set('X-CSRF-Token', me.body.csrfToken);
    // A failed callback too: the client logs a line there.
    p.tamper({ authorizeError: { error: 'access_denied', description: 'no' } });
    await signIn(agent);

    const secrets = [
      tx, session, me.body.csrfToken as string, cb.searchParams.get('code')!, cb.searchParams.get('state')!,
      p.lastIdToken()!, p.clientSecret,
    ];
    for (const s of secrets) expect(s.length).toBeGreaterThan(8);
    const logged = spies.flatMap((s) => s.mock.calls).map((args) => args.map((a) => inspect(a, { depth: 5 })).join(' ')).join('\n');
    for (const s of secrets) expect(logged).not.toContain(s);
  });
});

describe('logSafeUrl (the request log)', () => {
  it('keeps the path of the callback and drops its query, in any spelling Express routes', () => {
    for (const path of ['/api/auth/oidc/callback', '/api/auth/oidc/callback/', '/API/Auth/OIDC/Callback']) {
      expect(logSafeUrl(`${path}?code=SECRET-CODE&state=S`)).toBe(`${path}?[redacted]`);
    }
  });

  it('leaves every other URL as it is', () => {
    for (const url of ['/api/auth/oidc/callback', '/api/auth/oidc/login?returnTo=%2Ftests', '/api/x?code=1', '/api/auth/oidc/callbackx?code=1']) {
      expect(logSafeUrl(url)).toBe(url);
    }
  });
});
