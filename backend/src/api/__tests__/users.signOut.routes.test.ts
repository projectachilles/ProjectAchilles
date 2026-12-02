// POST /api/users/:userId/sign-out in OIDC mode, end to end: the real session
// chain, the CLI token check, the sign-in and CLI routers and the users router,
// against the test provider.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

const saved = vi.hoisted(() => {
  const s = { secret: process.env.ENCRYPTION_SECRET, cli: process.env.CLI_AUTH_SECRET };
  process.env.AUTH_MODE = 'oidc';
  process.env.ENCRYPTION_SECRET = 'e'.repeat(40);
  process.env.CLI_AUTH_SECRET = 'c'.repeat(40);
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
const usersRouter = (await import('../users.routes.js')).default;
const { buildSessionAuth, buildCliAuth, buildCliRoutes } = await import('../../middleware/authChain.js');
const { acceptApiKey } = await import('../../middleware/apiKeyAuth.middleware.js');
const { generateApiKey } = await import('../../services/apiKeys/apiKeys.service.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { createOidcClient, setSharedOidcClientForTests } = await import('../../services/auth/oidcClient.js');
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
const { listAuthUsers, getAuthUser } = await import('../../services/auth/authUsers.js');
const { resetRevalidationNoticesForTests } = await import('../../services/auth/revalidation.js');
const { getIdentityDirectory, setIdentityDirectoryForTests } = await import('../../services/identity/directory.js');

let p: FakeProvider;
let app: express.Express;

beforeEach(async () => {
  testDb = createTestDatabase();
  resetRevalidationNoticesForTests();
  p = await startFakeProvider();
  p.setUser({ sub: 'admin', name: 'Ada', email: 'ada@example.org', roles: ['admin'] });
  const config: OidcConfig = configFor(p, { revalidateMinutes: 60 });
  setAuthConfigForTests(config);
  const client = createOidcClient(config);
  setSharedOidcClientForTests(client);
  app = express();
  app.use(express.json());
  app.use(await buildSessionAuth(config));
  app.use(buildCliAuth(config));
  app.use(acceptApiKey());
  app.use('/api/auth', createAuthRouter(config, { client }));
  app.use('/api/cli/auth', buildCliRoutes(config));
  app.use('/api/users', usersRouter);
  app.use(errorHandler);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  setIdentityDirectoryForTests(null);
  vi.restoreAllMocks();
  setSharedOidcClientForTests(null);
  setAuthConfigForTests(null);
  await p.close();
});

const ADMIN = { sub: 'admin', name: 'Ada', email: 'ada@example.org', roles: ['admin'] };
const ANALYST = { sub: 'analyst', name: 'Ana', email: 'ana@example.org', roles: ['analyst'] };

// Signs in as the provider's current user; returns the session cookie and its CSRF token.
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

interface CliTokens { access_token: string; refresh_token: string }

// The device flow, approved with the session of whoever is signed in.
async function cliSignIn(): Promise<CliTokens & { cookie: string; csrf: string }> {
  const { cookie, csrf } = await signIn();
  const code = await request(app).post('/api/cli/auth/device-code');
  const verify = await request(app).post('/api/cli/auth/verify')
    .set('Cookie', cookie).set('X-CSRF-Token', csrf).send({ user_code: code.body.data.user_code });
  expect(verify.status).toBe(200);
  const poll = await request(app).post('/api/cli/auth/poll').send({ device_code: code.body.data.device_code });
  expect(poll.status).toBe(200);
  return { ...(poll.body.data as CliTokens), cookie, csrf };
}

const idOf = (email: string) => listAuthUsers().find((u) => u.email === email)!.id;
const signOut = (id: string, s: { cookie: string; csrf: string }) =>
  request(app).post(`/api/users/${id}/sign-out`).set('Cookie', s.cookie).set('X-CSRF-Token', s.csrf);
const session = (cookie: string) => request(app).get('/api/auth/session').set('Cookie', cookie);

describe('POST /api/users/:userId/sign-out', () => {
  it('an admin signs a user out everywhere', async () => {
    const admin = await signIn();
    p.setUser(ANALYST);
    const analyst = await cliSignIn();
    const id = idOf('ana@example.org');

    const res = await signOut(id, admin);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { sessions: 1 } });
    expect((await session(analyst.cookie)).status).toBe(401);
    const api = await request(app).get('/api/users').set('Authorization', `Bearer ${analyst.access_token}`);
    expect(api.status).toBe(401);
    const refreshed = await request(app).post('/api/cli/auth/refresh').send({ refresh_token: analyst.refresh_token });
    expect(refreshed.status).toBeGreaterThanOrEqual(400);
    expect(refreshed.body).toEqual({ success: false, error: 'Invalid or expired refresh token' });
    expect((await session(admin.cookie)).status).toBe(200);
  });

  it('the user can sign in again', async () => {
    const admin = await signIn();
    p.setUser(ANALYST);
    const first = await signIn();
    expect((await signOut(idOf('ana@example.org'), admin)).status).toBe(200);
    expect((await session(first.cookie)).status).toBe(401);
    // Before the second sign-in, which would restore both.
    const stored = getAuthUser(idOf('ana@example.org'));
    expect(stored?.active).toBe(true);
    expect(stored?.hasRefreshToken).toBe(true);
    const again = await signIn();
    expect((await session(again.cookie)).status).toBe(200);
  });

  it('an admin may sign themselves out', async () => {
    const admin = await signIn();
    const res = await signOut(idOf('ada@example.org'), admin);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { sessions: 1 } });
    expect((await session(admin.cookie)).status).toBe(401);
  });

  it('logs the admin and the user by id, and nothing else of the request', async () => {
    const admin = await signIn();
    const id = idOf('ada@example.org');
    await signOut(id, admin);
    const lines = vi.mocked(console.info).mock.calls.map((c) => c.join(' '));
    expect(lines).toContain(`[auth] ${id} signed "${id}" out everywhere (console sessions ended: 1; CLI sign-ins ended)`);
    expect(lines.join('\n')).not.toContain(admin.csrf);
    expect(lines.join('\n')).not.toContain(admin.cookie.split('=')[1]);
  });

  it('refuses an unknown id', async () => {
    const admin = await signIn();
    const res = await signOut('ou_nobody', admin);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'User not found' });
  });

  it('refuses without the CSRF token', async () => {
    const admin = await signIn();
    const res = await request(app).post(`/api/users/${idOf('ada@example.org')}/sign-out`).set('Cookie', admin.cookie);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'csrf_token' });
    expect((await session(admin.cookie)).status).toBe(200);
  });

  it('refuses an operator', async () => {
    const admin = await signIn();
    p.setUser({ sub: 'op', name: 'Oscar', email: 'oscar@example.org', roles: ['operator'] });
    const op = await signIn();
    const res = await signOut(idOf('ada@example.org'), op);
    expect(res.status).toBe(403);
    expect((await session(admin.cookie)).status).toBe(200);
  });

  it('refuses an admin CLI token (not a user session) and an admin API key (the permission guard)', async () => {
    p.setUser(ADMIN);
    const adminCli = await cliSignIn();
    const id = idOf('ada@example.org');
    const viaCli = await request(app).post(`/api/users/${id}/sign-out`).set('Authorization', `Bearer ${adminCli.access_token}`);
    expect(viaCli.status).toBe(403);
    expect(viaCli.body).toEqual({ success: false, error: 'This action requires a signed-in user session' });
    const key = generateApiKey({ name: 'automation', scope: 'admin', createdBy: 'u', orgId: 'org_x' }).key;
    const viaKey = await request(app).post(`/api/users/${id}/sign-out`).set('Authorization', `Bearer ${key}`);
    expect(viaKey.status).toBe(403);
    expect(viaKey.body).toEqual({ success: false, error: 'Insufficient permissions' });
    expect((await session(adminCli.cookie)).status).toBe(200);
  });

  it('Clerk mode answers 409', async () => {
    const admin = await signIn();
    setIdentityDirectoryForTests({ ...getIdentityDirectory(), sessionAdmin: null });
    const res = await signOut(idOf('ada@example.org'), admin);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ success: false, error: 'Sessions are managed in Clerk' });
    expect((await session(admin.cookie)).status).toBe(200);
  });
});
