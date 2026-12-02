// The CLI in OIDC mode, end to end: the real session chain, the CLI token
// check, the sign-in router, the CLI device-flow router and a protected route,
// against the test provider, with the clock moved by hand.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import request from 'supertest';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

// The modules under test read the mode while they load: OIDC mode, and a
// stray load of the Clerk SDK fails the test. The refresh token is sealed with
// ENCRYPTION_SECRET, and CLI tokens are signed with CLI_AUTH_SECRET.
const CLI_SECRET = 'cli-oidc-e2e-secret';
const saved = vi.hoisted(() => {
  const s = { secret: process.env.ENCRYPTION_SECRET, cli: process.env.CLI_AUTH_SECRET };
  process.env.AUTH_MODE = 'oidc';
  process.env.ENCRYPTION_SECRET = 'e'.repeat(40);
  process.env.CLI_AUTH_SECRET = 'cli-oidc-e2e-secret';
  return s;
});
vi.mock('@clerk/express', () => { throw new Error('Clerk was loaded in OIDC mode'); });
vi.mock('@clerk/backend', () => { throw new Error('Clerk was loaded in OIDC mode'); });
afterAll(() => {
  delete process.env.AUTH_MODE;
  if (saved.secret === undefined) delete process.env.ENCRYPTION_SECRET;
  else process.env.ENCRYPTION_SECRET = saved.secret;
  if (saved.cli === undefined) delete process.env.CLI_AUTH_SECRET;
  else process.env.CLI_AUTH_SECRET = saved.cli;
});

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { createAuthRouter } = await import('../auth.routes.js');
const { buildSessionAuth, buildCliAuth, buildCliRoutes } = await import('../../middleware/authChain.js');
const { requireClerkAuth, getUserRole, getUserDisplayName, getUserId, getUserOrgId } = await import('../../middleware/clerk.middleware.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { cliTokenAudience } = await import('../../middleware/cliAuth.middleware.js');
const { createOidcClient, setSharedOidcClientForTests } = await import('../../services/auth/oidcClient.js');
type OidcClient = ReturnType<typeof createOidcClient>;
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
const { listAuthUsers } = await import('../../services/auth/authUsers.js');
const { resetRevalidationNoticesForTests } = await import('../../services/auth/revalidation.js');

const UNREACHABLE = {
  success: false,
  error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
  code: 'provider_unreachable',
};
const NOT_SIGNED_IN = { success: false, error: 'Authentication required' };
const REFRESH_REFUSED = { success: false, error: 'Invalid or expired refresh token' };

let p: FakeProvider;
let config: OidcConfig;
let app: express.Express;
let client: OidcClient;
let T0: number;

// The CLI routes keep their rate limiters across tests (one router per
// process, keyed by address). Each test starts two days after the last one
// began, so their windows have passed.
const START = Date.now();
let testIndex = 0;

// T0 plus minutes and seconds, as the process's clock.
const at = (minutes: number, seconds = 0) => vi.setSystemTime(T0 + minutes * 60_000 + seconds * 1000);

beforeEach(async () => {
  testDb = createTestDatabase();
  resetRevalidationNoticesForTests();
  p = await startFakeProvider();
  p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
  await useConfig(configFor(p, { revalidateMinutes: 60 }));

  // Only the clock is moved: sockets and the client's own time limits run on real timers.
  testIndex += 1;
  T0 = START + testIndex * 2 * 24 * 60 * 60_000;
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setSharedOidcClientForTests(null);
  setAuthConfigForTests(null);
  await p.close();
});

// The settings the process runs with, its one client and the app, mounted in
// server.ts's order: the session chain, the CLI token check, the sign-in
// router, the CLI router and a protected route.
async function useConfig(next: OidcConfig): Promise<void> {
  config = next;
  setAuthConfigForTests(config);
  client = createOidcClient(config);
  setSharedOidcClientForTests(client);
  const cliRoutes = buildCliRoutes(config);
  if (!cliRoutes) throw new Error('no CLI routes in OIDC mode');
  app = express();
  app.use(express.json());
  app.use(await buildSessionAuth(config));
  app.use(buildCliAuth(config));
  app.use('/api/auth', createAuthRouter(config, { client }));
  app.use('/api/cli/auth', cliRoutes);
  app.get('/api/me', requireClerkAuth(), (req: Request, res: Response) => {
    res.json({
      userId: getUserId(req.auth), role: getUserRole(req.auth), name: getUserDisplayName(req.auth) ?? null,
      orgId: getUserOrgId(req.auth) ?? null,
    });
  });
  app.use(errorHandler);
}

// Signs in through the provider; returns the Cookie header for the session and its CSRF token.
async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const agent = request.agent(app);
  const start = await agent.get('/api/auth/oidc/login').query({ returnTo: '/' });
  const cb = new URL(await p.authorize(start.headers.location));
  const done = await agent.get(cb.pathname + cb.search);
  expect(done.status).toBe(302);
  const lines = ([] as string[]).concat(done.headers['set-cookie'] ?? []);
  const line = lines.find((l) => l.startsWith('achilles_session='));
  if (!line) throw new Error('no session cookie');
  const cookie = line.split(';')[0];
  const me = await request(app).get('/api/auth/session').set('Cookie', cookie);
  expect(me.status).toBe(200);
  return { cookie, csrf: me.body.csrfToken };
}

interface CliTokens {
  access_token: string;
  refresh_token: string;
  expires_at: string;
  session_expires_at: string;
  user_id: string;
  org_id: string;
  role: string;
  email?: string;
  display_name?: string;
}

// The device flow, as `achilles login` runs it: a code, approved in the
// console with the session cookie and its CSRF token, then collected.
async function cliSignIn(): Promise<CliTokens> {
  const { cookie, csrf } = await signIn();
  const code = await request(app).post('/api/cli/auth/device-code');
  expect(code.status).toBe(200);
  const verify = await request(app).post('/api/cli/auth/verify')
    .set('Cookie', cookie).set('X-CSRF-Token', csrf).send({ user_code: code.body.data.user_code });
  expect(verify.status).toBe(200);
  const poll = await request(app).post('/api/cli/auth/poll').send({ device_code: code.body.data.device_code });
  expect(poll.status).toBe(200);
  return poll.body.data as CliTokens;
}

const me = (accessToken: string) => request(app).get('/api/me').set('Authorization', `Bearer ${accessToken}`);
const refresh = (refreshToken: string) => request(app).post('/api/cli/auth/refresh').send({ refresh_token: refreshToken });
const cliRows = (userId: string) =>
  (testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n;
const userId = () => listAuthUsers()[0].id;

describe('the CLI in OIDC mode', () => {
  it('signs in with a device code approved in the console, and acts as that user', async () => {
    const tokens = await cliSignIn();
    const id = userId();
    expect(id).toMatch(/^ou_/);
    expect(tokens).toMatchObject({
      user_id: id,
      role: 'admin',
      email: 'ana@example.org',
      display_name: 'Ana',
      session_expires_at: new Date(T0 + 7 * 24 * 60 * 60_000).toISOString(),
      expires_at: new Date(T0 + 60 * 60_000).toISOString(),
    });
    expect(cliRows(id)).toBe(1);
    const res = await me(tokens.access_token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: id, role: 'admin', name: 'Ana', orgId: null });
    expect(p.refreshRequests()).toBe(0);
  });

  it("acts in the install's configured organization, not the one the token was issued in", async () => {
    await useConfig(configFor(p, { revalidateMinutes: 60, orgId: 'org_a' }));
    const tokens = await cliSignIn();
    expect(tokens.org_id).toBe('org_a');
    expect((await me(tokens.access_token)).body.orgId).toBe('org_a');
    // The operator changes OIDC_ORG_ID: a CLI sign-in made before follows it, as a console session does.
    await useConfig(configFor(p, { revalidateMinutes: 60, orgId: 'org_b' }));
    const res = await me(tokens.access_token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: userId(), role: 'admin', name: 'Ana', orgId: 'org_b' });
  });

  it.each([
    ['unset', undefined],
    ['holding two origins', 'https://one.example.org,https://two.example.org'],
  ])('achilles login prints the console address from the OIDC settings, with CORS_ORIGIN %s', async (_name, cors) => {
    const savedCors = process.env.CORS_ORIGIN;
    if (cors === undefined) delete process.env.CORS_ORIGIN;
    else process.env.CORS_ORIGIN = cors;
    try {
      await useConfig(configFor(p, { revalidateMinutes: 60, publicUrl: 'https://console.example.org' }));
      const res = await request(app).post('/api/cli/auth/device-code');
      expect(res.status).toBe(200);
      expect(res.body.data.verification_url).toBe('https://console.example.org/cli-auth');
    } finally {
      if (savedCors === undefined) delete process.env.CORS_ORIGIN;
      else process.env.CORS_ORIGIN = savedCors;
    }
  });

  it('refuses to approve a device code with a CLI token: the console session only', async () => {
    const tokens = await cliSignIn();
    const code = await request(app).post('/api/cli/auth/device-code');
    const verify = await request(app).post('/api/cli/auth/verify')
      .set('Authorization', `Bearer ${tokens.access_token}`).send({ user_code: code.body.data.user_code });
    expect(verify.status).toBe(403);
    expect(verify.body).toEqual({ success: false, error: 'This action requires a signed-in user session' });
    const poll = await request(app).post('/api/cli/auth/poll').send({ device_code: code.body.data.device_code });
    expect(poll.status).toBe(202);
  });

  it('asks the provider once the last check is older than the interval, and not again soon after', async () => {
    const first = await cliSignIn();
    // An access token lives an hour: the CLI refreshes before it ends. The check is not due yet.
    at(50);
    const renewed = await refresh(first.refresh_token);
    expect(renewed.status).toBe(200);
    expect(p.refreshRequests()).toBe(0);
    at(61);
    const res = await me(renewed.body.data.access_token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: userId(), role: 'admin', name: 'Ana', orgId: null });
    expect(p.refreshRequests()).toBe(1);
    at(62);
    expect((await me(renewed.body.data.access_token)).status).toBe(200);
    expect(p.refreshRequests()).toBe(1);
  });

  it('a role lowered at the provider ends the CLI sign-in at the next check', async () => {
    const first = await cliSignIn();
    at(50);
    const renewed = await refresh(first.refresh_token);
    expect(renewed.status).toBe(200);
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['analyst'] });
    // The request that makes the check passes with the new role; the role
    // change ends the user's CLI sessions, so the token it came with is
    // refused from then on, and its refresh token is gone.
    at(61);
    const checked = await me(renewed.body.data.access_token);
    expect(checked.status).toBe(200);
    expect(checked.body.role).toBe('analyst');
    expect(p.refreshRequests()).toBe(1);
    at(61, 1);
    const after = await me(renewed.body.data.access_token);
    expect(after.status).toBe(401);
    expect(after.body).toEqual(NOT_SIGNED_IN);
    const again = await refresh(renewed.body.data.refresh_token);
    expect(again.status).toBe(401);
    expect(again.body).toEqual(REFRESH_REFUSED);
    expect(cliRows(userId())).toBe(0);
  });

  it('a user the provider no longer vouches for loses the CLI at the next check', async () => {
    const first = await cliSignIn();
    at(50);
    const renewed = await refresh(first.refresh_token);
    expect(renewed.status).toBe(200);
    p.revokeRefreshTokens('s1');
    at(61);
    const res = await me(renewed.body.data.access_token);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(NOT_SIGNED_IN);
    expect(p.refreshRequests()).toBe(1);
    const again = await refresh(renewed.body.data.refresh_token);
    expect(again.status).toBe(401);
    expect(cliRows(userId())).toBe(0);
    expect(listAuthUsers().map((u) => [u.subject, u.active])).toEqual([['s1', false]]);
  });

  it('answers 503 past the grace period while the provider cannot be reached, keeps the sign-in, and resumes', async () => {
    const first = await cliSignIn();
    const id = userId();
    at(50);
    const r1 = await refresh(first.refresh_token);
    expect(r1.status).toBe(200);
    p.down(true);
    // Within twice the interval of the last check: the CLI keeps working.
    at(61);
    expect((await me(r1.body.data.access_token)).status).toBe(200);
    at(100);
    const r2 = await refresh(r1.body.data.refresh_token);
    expect(r2.status).toBe(200);
    at(121);
    const res = await me(r2.body.data.access_token);
    expect(res.status).toBe(503);
    expect(res.body).toEqual(UNREACHABLE);
    at(121, 10);
    const r3 = await refresh(r2.body.data.refresh_token);
    expect(r3.status).toBe(503);
    expect(r3.body).toEqual({ success: false, error: UNREACHABLE.error });
    expect(cliRows(id)).toBe(1);
    // The provider answers again: once the retry gap has passed, the next request goes through.
    p.down(false);
    at(121, 31);
    const back = await me(r2.body.data.access_token);
    expect(back.status).toBe(200);
    expect(back.body).toEqual({ userId: id, role: 'admin', name: 'Ana', orgId: null });
    expect((await refresh(r2.body.data.refresh_token)).status).toBe(200);
  });

  it('refuses and removes a refresh token left from Clerk mode', async () => {
    const token = 'clerk-era-refresh-token';
    const end = new Date(T0 + 24 * 60 * 60_000).toISOString();
    testDb.prepare(`INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at, session_expires_at)
      VALUES (?, 'user_abc', 'default', 'admin', ?, ?)`).run(crypto.createHash('sha256').update(token).digest('hex'), end, end);
    const res = await refresh(token);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: 'This account can no longer sign in' });
    expect(cliRows('user_abc')).toBe(0);
    expect(p.refreshRequests()).toBe(0);
  });

  it('refuses a CLI access token for a Clerk user id (the id-prefix rule itself is held by the middleware unit test)', async () => {
    const token = jwt.sign({ sub: 'user_abc', org_id: 'default', role: 'admin', type: 'cli' }, CLI_SECRET, {
      algorithm: 'HS256', issuer: 'projectachilles', audience: cliTokenAudience(), expiresIn: 3600,
    });
    const res = await me(token);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(NOT_SIGNED_IN);
  });

  it('achilles logout ends that sign-in', async () => {
    const tokens = await cliSignIn();
    const out = await request(app).post('/api/cli/auth/logout').send({ refresh_token: tokens.refresh_token });
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ success: true });
    expect(cliRows(userId())).toBe(0);
    const res = await refresh(tokens.refresh_token);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(REFRESH_REFUSED);
  });
});
