// The hourly re-check of a signed-in user with the provider, end to end: the
// real session chain, the sign-in router and a protected route, against the
// test provider, with the clock moved by hand.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

// The modules under test read the mode while they load: OIDC mode, and a
// stray load of the Clerk SDK fails the test. The transaction cookie and the
// refresh token are sealed with ENCRYPTION_SECRET from the environment.
const saved = vi.hoisted(() => {
  const secret = process.env.ENCRYPTION_SECRET;
  process.env.AUTH_MODE = 'oidc';
  process.env.ENCRYPTION_SECRET = 'e'.repeat(40);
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

const { createAuthRouter } = await import('../auth.routes.js');
const { buildSessionAuth } = await import('../../middleware/authChain.js');
const { requireClerkAuth, getUserRole } = await import('../../middleware/clerk.middleware.js');
const { createOidcClient, setSharedOidcClientForTests } = await import('../../services/auth/oidcClient.js');
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
const { listAuthUsers } = await import('../../services/auth/authUsers.js');
const { resetRevalidationNoticesForTests } = await import('../../services/auth/revalidation.js');

const UNREACHABLE = {
  success: false,
  error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
  code: 'provider_unreachable',
};

let p: FakeProvider;
let config: OidcConfig;
let app: express.Express;
let T0: number;

// T0 plus minutes and seconds, as the process's clock.
const at = (minutes: number, seconds = 0) => vi.setSystemTime(T0 + minutes * 60_000 + seconds * 1000);

beforeEach(async () => {
  testDb = createTestDatabase();
  resetRevalidationNoticesForTests();
  p = await startFakeProvider();
  p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
  config = configFor(p, { revalidateMinutes: 60 });
  setAuthConfigForTests(config);
  // One client for the router and the re-check, as in the server.
  const client = createOidcClient(config);
  setSharedOidcClientForTests(client);

  app = express();
  app.use(express.json());
  app.use(await buildSessionAuth(config));
  app.use('/api/auth', createAuthRouter(config, { client }));
  app.get('/api/me', requireClerkAuth(), (req: Request, res: Response) => { res.json({ role: getUserRole(req.auth) }); });

  // Only the clock is moved: sockets and the client's own time limits run on real timers.
  T0 = Date.now();
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setSharedOidcClientForTests(null);
  setAuthConfigForTests(null);
  await p.close();
});

// Signs in through the provider; returns the Cookie header for the session and its CSRF token.
async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const agent = request.agent(app);
  const start = await agent.get('/api/auth/oidc/login').query({ returnTo: '/' });
  const cb = new URL(await p.authorize(start.headers.location));
  const done = await agent.get(cb.pathname + cb.search);
  expect(done.status).toBe(302);
  expect(done.headers.location).toBe('/');
  const lines = ([] as string[]).concat(done.headers['set-cookie'] ?? []);
  const line = lines.find((l) => l.startsWith('achilles_session='));
  if (!line) throw new Error('no session cookie');
  const cookie = line.split(';')[0];
  const me = await request(app).get('/api/auth/session').set('Cookie', cookie);
  expect(me.status).toBe(200);
  return { cookie, csrf: me.body.csrfToken };
}

const get = (path: string, cookie: string) => request(app).get(path).set('Cookie', cookie);
// Requests through the grace period, within the session's two-hour idle limit: each passes.
async function useThroughGrace(cookie: string): Promise<void> {
  for (const minute of [61, 90, 119]) {
    at(minute);
    expect((await get('/api/me', cookie)).status).toBe(200);
  }
}
const liveSessions = () =>
  (testDb.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL').get() as { n: number }).n;

describe('sessions are re-checked with the provider', () => {
  it('asks the provider once the last check is older than the interval, and not again soon after', async () => {
    const { cookie } = await signIn();
    at(30);
    expect((await get('/api/me', cookie)).status).toBe(200);
    expect(p.refreshRequests()).toBe(0);
    at(61);
    const res = await get('/api/me', cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ role: 'admin' });
    expect(p.refreshRequests()).toBe(1);
    at(62);
    expect((await get('/api/me', cookie)).status).toBe(200);
    expect(p.refreshRequests()).toBe(1);
  });

  it('follows a role the provider lowered', async () => {
    const { cookie } = await signIn();
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['analyst'] });
    at(61);
    expect((await get('/api/me', cookie)).body).toEqual({ role: 'analyst' });
    const session = await get('/api/auth/session', cookie);
    expect(session.status).toBe(200);
    expect(session.body.role).toBe('analyst');
    expect(p.refreshRequests()).toBe(1);
  });

  it('signs the user out everywhere once the provider refuses their refresh token', async () => {
    const { cookie } = await signIn();
    p.revokeRefreshTokens('s1');
    at(61);
    const res = await get('/api/me', cookie);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: 'Authentication required' });
    const session = await get('/api/auth/session', cookie);
    expect(session.status).toBe(401);
    expect(session.body).toEqual({ success: false, error: 'Not signed in' });
    expect(listAuthUsers().map((u) => [u.subject, u.active])).toEqual([['s1', false]]);
  });

  it('keeps access through the grace period, then answers 503 while the provider cannot be reached', async () => {
    const { cookie, csrf } = await signIn();
    p.down(true);
    await useThroughGrace(cookie);
    at(121);
    const res = await get('/api/me', cookie);
    expect(res.status).toBe(503);
    expect(res.body).toEqual(UNREACHABLE);
    const session = await get('/api/auth/session', cookie);
    expect(session.status).toBe(503);
    expect(session.body).toEqual(UNREACHABLE);

    // Sign-out is still protected from other sites...
    const noToken = await request(app).post('/api/auth/logout').set('Cookie', cookie);
    expect(noToken.status).toBe(403);
    expect(noToken.body).toEqual({ success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });
    const wrongToken = await request(app).post('/api/auth/logout').set('Cookie', cookie).set('X-CSRF-Token', 'x'.repeat(43));
    expect(wrongToken.status).toBe(403);
    const crossSite = await request(app).post('/api/auth/logout').set('Cookie', cookie)
      .set('X-CSRF-Token', csrf).set('Origin', 'https://evil.example');
    expect(crossSite.status).toBe(403);
    expect(liveSessions()).toBe(1);

    // ...and still ends the session.
    const out = await request(app).post('/api/auth/logout').set('Cookie', cookie).set('X-CSRF-Token', csrf);
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ success: true, logoutUrl: null });
    expect(([] as string[]).concat(out.headers['set-cookie'] ?? []).some((l) => l.startsWith('achilles_session=;'))).toBe(true);
    expect(liveSessions()).toBe(0);
    const after = await get('/api/auth/session', cookie);
    expect(after.status).toBe(401);
    expect(after.body).toEqual({ success: false, error: 'Not signed in' });
    expect((await get('/api/me', cookie)).status).toBe(401);
  });

  it('lets the same cookie in again once the provider answers, after the retry gap', async () => {
    const { cookie } = await signIn();
    p.down(true);
    await useThroughGrace(cookie);
    at(121);
    expect((await get('/api/me', cookie)).status).toBe(503);
    p.down(false);
    at(121, 10);
    // An attempt failed less than 30 seconds ago: the provider is not asked yet.
    expect((await get('/api/me', cookie)).status).toBe(503);
    at(121, 31);
    const res = await get('/api/me', cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ role: 'admin' });
    expect(p.refreshRequests()).toBe(1);
    expect((await get('/api/auth/session', cookie)).status).toBe(200);
  });

  it('keeps a sign-in that got no refresh token until the session\'s own end, without asking the provider', async () => {
    p.tamper({ noRefreshToken: true });
    const { cookie } = await signIn();
    // Within the two-hour idle limit each time, to the end of the twelve-hour session.
    for (let minute = 61; minute < 720; minute += 100) {
      at(minute);
      expect((await get('/api/me', cookie)).status).toBe(200);
    }
    at(719);
    expect((await get('/api/me', cookie)).status).toBe(200);
    expect((await get('/api/auth/session', cookie)).status).toBe(200);
    at(721);
    expect((await get('/api/me', cookie)).status).toBe(401);
    expect(p.refreshRequests()).toBe(0);
  });

  it('leaves the sign-in mode and the start of a new sign-in working while the session cannot be confirmed', async () => {
    const { cookie } = await signIn();
    p.down(true);
    await useThroughGrace(cookie);
    at(121);
    expect((await get('/api/me', cookie)).status).toBe(503);
    // The provider answers again, but the last attempt failed less than 30
    // seconds ago: this session is still unconfirmed, and the flag set.
    p.down(false);
    at(121, 10);
    expect((await get('/api/me', cookie)).status).toBe(503);
    const cfg = await get('/api/auth/config', cookie);
    expect(cfg.status).toBe(200);
    expect(cfg.body).toEqual({ mode: 'oidc', providerName: config.providerName });
    const login = await get('/api/auth/oidc/login', cookie);
    expect(login.status).toBe(302);
    expect(login.headers.location.startsWith(`${p.issuer}/authorize?`)).toBe(true);
    expect(p.refreshRequests()).toBe(0);
  });
});
