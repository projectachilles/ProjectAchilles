// A break-glass session, end to end: the real session chain, the CLI token
// check, the API key check, the sign-in router and the routes it may or may
// not use, against the test provider, with the clock moved by hand.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Response as TestResponse } from 'supertest';
import jwt from 'jsonwebtoken';
import type Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent } from '../../__tests__/helpers/db.js';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

// The modules under test read the mode while they load: OIDC mode, and a
// stray load of the Clerk SDK fails the test. The refresh token is sealed with
// ENCRYPTION_SECRET, and CLI tokens are signed with CLI_AUTH_SECRET.
const CLI_SECRET = 'c'.repeat(40);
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

// A home folder that does not exist, so nothing here can reach the real data
// folder. The os module is replaced, never the HOME variable.
const fakeHome = vi.hoisted(() => `${process.env.TMPDIR ?? '/tmp'}/pa-break-glass-e2e-home-${process.pid}`);
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => fakeHome;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { createAuthRouter } = await import('../auth.routes.js');
const { buildSessionAuth, buildCliAuth, buildCliRoutes } = await import('../../middleware/authChain.js');
const { acceptApiKey } = await import('../../middleware/apiKeyAuth.middleware.js');
const { requireClerkAuth, requireOrgAccess } = await import('../../middleware/clerk.middleware.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { cliTokenAudience } = await import('../../middleware/cliAuth.middleware.js');
const { adminTasksRouter } = await import('../agent/tasks.routes.js');
const { adminSchedulesRouter } = await import('../agent/schedules.routes.js');
const { default: apiKeysRoutes } = await import('../api-keys.routes.js');
const { default: usersRoutes } = await import('../users.routes.js');
const { default: consoleIdentityRoutes } = await import('../consoleIdentity.routes.js');
const { createOidcClient, setSharedOidcClientForTests } = await import('../../services/auth/oidcClient.js');
type OidcClient = ReturnType<typeof createOidcClient>;
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
const { listAuthUsers } = await import('../../services/auth/authUsers.js');
const { revokeUserSessions } = await import('../../services/auth/sessions.js');
const { createBreakGlassToken, endBreakGlassSessions } = await import('../../services/auth/breakGlass.js');
const { resetRevalidationNoticesForTests } = await import('../../services/auth/revalidation.js');
const { createSchedule } = await import('../../services/agent/schedules.service.js');
const { resolveRequesterLabel } = await import('../../services/agent/requesterLabel.js');
const { resetUserLabelCache } = await import('../../services/notices/userLabel.js');

const UNREACHABLE = {
  success: false,
  error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
  code: 'provider_unreachable',
};
const USER_SESSION_ONLY = { success: false, error: 'This action requires a signed-in user session' };
const NO_PERMISSION = { success: false, error: 'Insufficient permissions' };
const CSRF_REFUSED = { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' };
const ORG = 'org-001';

let p: FakeProvider;
let config: OidcConfig;
let app: express.Express;
let client: OidcClient;
let T0: number;
let warn: MockInstance<typeof console.warn>;
let info: MockInstance<typeof console.info>;
let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;

// The CLI routes keep their rate limiters across tests (one router per
// process, keyed by address). Each test starts two days after the last one
// began, so their windows have passed.
const START = Date.now();
let testIndex = 0;

// T0 plus minutes, as the process's clock.
const at = (minutes: number) => vi.setSystemTime(T0 + minutes * 60_000);

beforeEach(async () => {
  testDb = createTestDatabase();
  insertTestAgent(testDb, { id: 'agent-001', org_id: ORG });
  resetRevalidationNoticesForTests();
  resetUserLabelCache();
  p = await startFakeProvider();
  p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
  await useConfig(configFor(p, { revalidateMinutes: 10 }));

  // Only the clock is moved: sockets and the client's own time limits run on real timers.
  testIndex += 1;
  T0 = START + testIndex * 2 * 24 * 60 * 60_000;
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  info = vi.spyOn(console, 'info').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setSharedOidcClientForTests(null);
  setAuthConfigForTests(null);
  await p.close();
});

// The settings the process runs with, its one client and the app, mounted in
// server.ts's order: the session chain, the CLI token check, the API key
// check, then the routes.
async function useConfig(next: OidcConfig): Promise<void> {
  config = next;
  setAuthConfigForTests(config);
  client = createOidcClient(config);
  setSharedOidcClientForTests(client);
  app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(await buildSessionAuth(config));
  app.use(buildCliAuth(config));
  app.use(acceptApiKey());
  app.use('/api/agent/admin', requireClerkAuth(), requireOrgAccess, adminTasksRouter);
  app.use('/api/agent/admin', requireClerkAuth(), requireOrgAccess, adminSchedulesRouter);
  app.use('/api/users', usersRoutes);
  app.use('/api/cli/auth', buildCliRoutes(config));
  app.use('/api/api-keys', apiKeysRoutes);
  app.use('/api/settings/identity', consoleIdentityRoutes);
  app.use('/api/auth', createAuthRouter(config, { client }));
  app.use(errorHandler);
}

function setCookies(res: TestResponse): string[] {
  return ([] as string[]).concat(res.headers['set-cookie'] ?? []);
}

interface Signed { cookie: string; csrf: string; value: string }

// Signs in through the provider as the provider's current user.
async function signIn(): Promise<Signed> {
  const agent = request.agent(app);
  const start = await agent.get('/api/auth/oidc/login').query({ returnTo: '/' });
  const cb = new URL(await p.authorize(start.headers.location));
  const done = await agent.get(cb.pathname + cb.search);
  expect(done.status).toBe(302);
  const line = setCookies(done).find((l) => l.startsWith('achilles_session='));
  if (!line) throw new Error('no session cookie');
  const cookie = line.split(';')[0];
  const me = await request(app).get('/api/auth/session').set('Cookie', cookie);
  expect(me.status).toBe(200);
  return { cookie, csrf: me.body.csrfToken, value: cookie.slice('achilles_session='.length) };
}

// Opens a break-glass session through a one-time link, as a person on the
// server host would: the link's page, then its button (a POST from the console's origin).
async function breakGlass(): Promise<Signed> {
  const { token } = createBreakGlassToken(testDb);
  const page = await request(app).get(`/api/auth/break-glass?t=${token}`);
  expect(page.status).toBe(200);
  const res = await request(app).post('/api/auth/break-glass').type('form')
    .set('Origin', config.publicUrl).send(`t=${token}`);
  expect(res.status).toBe(303);
  expect(res.headers.location).toBe('/dashboard');
  const line = setCookies(res).find((l) => l.startsWith('achilles_session='));
  if (!line) throw new Error('no session cookie');
  const cookie = line.split(';')[0];
  const me = await request(app).get('/api/auth/session').set('Cookie', cookie);
  expect(me.status).toBe(200);
  return { cookie, csrf: me.body.csrfToken, value: cookie.slice('achilles_session='.length) };
}

const asSession = (s: Signed) => ({
  get: (path: string) => request(app).get(path).set('Cookie', s.cookie),
  write: (method: 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
    request(app)[method](path).set('Cookie', s.cookie).set('X-CSRF-Token', s.csrf).send(body),
});

function scheduleId(): string {
  return createSchedule({
    agent_ids: ['agent-001'],
    org_id: ORG,
    test_uuid: 'test-uuid-001',
    test_name: 'Test Schedule',
    binary_name: 'test.exe',
    schedule_type: 'daily',
    schedule_config: { time: '10:00' },
    timezone: 'UTC',
  }, 'ou_someone').id;
}

const sessionRow = (userId: string) => testDb
  .prepare('SELECT revoked_at FROM auth_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1')
  .get(userId) as { revoked_at: string | null } | undefined;
const allLogs = (): string => [warn, info, log, error].flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))).join('\n');

describe('a break-glass session, end to end', () => {
  it('it can read and write what an admin API key can', async () => {
    const glass = asSession(await breakGlass());
    const tasks = await glass.get('/api/agent/admin/tasks');
    expect(tasks.status).toBe(200);
    expect(tasks.body.success).toBe(true);

    // An operator's write: pausing a schedule.
    const id = scheduleId();
    const paused = await glass.write('patch', `/api/agent/admin/schedules/${id}`, { status: 'paused' });
    expect(paused.status).toBe(200);
    expect(paused.body.data.status).toBe('paused');

    // Admin-only writes an operator cannot make: a command task and deleting a schedule.
    const command = await glass.write('post', '/api/agent/admin/tasks/command', { org_id: ORG, agent_ids: ['agent-001'], command: 'whoami' });
    expect(command.status).toBe(201);
    expect(command.body.data.task_ids).toHaveLength(1);
    const deleted = await glass.write('delete', `/api/agent/admin/schedules/${id}`);
    expect(deleted.status).toBe(200);

    // The same two writes from an operator's session are refused.
    p.setUser({ sub: 's2', name: 'Bo', email: 'bo@example.org', roles: ['operator'] });
    const operator = asSession(await signIn());
    const other = scheduleId();
    expect((await operator.write('delete', `/api/agent/admin/schedules/${other}`)).body).toEqual(NO_PERMISSION);
    expect((await operator.write('post', '/api/agent/admin/tasks/command', { org_id: ORG, agent_ids: ['agent-001'], command: 'whoami' })).body)
      .toEqual(NO_PERMISSION);
  });

  it('a write without the CSRF token is refused', async () => {
    const s = await breakGlass();
    const id = scheduleId();
    for (const res of [
      await request(app).patch(`/api/agent/admin/schedules/${id}`).set('Cookie', s.cookie).send({ status: 'paused' }),
      await request(app).patch(`/api/agent/admin/schedules/${id}`).set('Cookie', s.cookie).set('X-CSRF-Token', 'x'.repeat(43)).send({ status: 'paused' }),
      await request(app).post('/api/auth/logout').set('Cookie', s.cookie),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body).toEqual(CSRF_REFUSED);
    }
    // From another site, with the token.
    const crossSite = await request(app).patch(`/api/agent/admin/schedules/${id}`)
      .set('Cookie', s.cookie).set('X-CSRF-Token', s.csrf).set('Origin', 'https://evil.example').send({ status: 'paused' });
    expect(crossSite.status).toBe(403);
    expect(crossSite.body.code).toBe('cross_site');
    expect((testDb.prepare('SELECT status FROM schedules WHERE id = ?').get(id) as { status: string }).status).toBe('active');
    // The session is still live.
    expect((await request(app).get('/api/auth/session').set('Cookie', s.cookie)).status).toBe(200);
  });

  // Every route requireUserSession() guards (searched for `requireUserSession(` in the tree), plus
  // the user listing. The users routes check settings:users:manage first, so the permission guard
  // answers there; everywhere else the user-session guard does.
  it.each([
    ['get', '/api/api-keys', USER_SESSION_ONLY],
    ['post', '/api/api-keys', USER_SESSION_ONLY, { name: 'k', scope: 'admin' }],
    ['delete', '/api/api-keys/key-1', USER_SESSION_ONLY],
    ['get', '/api/users', NO_PERMISSION],
    ['get', '/api/users/invitations', NO_PERMISSION],
    ['post', '/api/users/invite', NO_PERMISSION, { email: 'x@example.org', role: 'admin' }],
    ['post', '/api/users/invitations/inv-1/revoke', NO_PERMISSION],
    ['put', '/api/users/ou_x/role', NO_PERMISSION, { role: 'admin' }],
    ['delete', '/api/users/ou_x/role', NO_PERMISSION],
    ['delete', '/api/users/ou_x', NO_PERMISSION],
    ['post', '/api/users/ou_x/sign-out', NO_PERMISSION],
    ['post', '/api/cli/auth/verify', USER_SESSION_ONLY, { user_code: 'ABCD-EFGH' }],
    ['put', '/api/settings/identity', USER_SESSION_ONLY, { code: 'PA', name: 'Achilles', color: '#336699' }],
    ['delete', '/api/settings/identity', USER_SESSION_ONLY],
    ['get', '/api/auth/settings', USER_SESSION_ONLY],
  ] as const)('every user-only route refuses it: %s %s', async (method, path, answer, body?: object) => {
    const s = await breakGlass();
    const res = method === 'get'
      ? await request(app).get(path).set('Cookie', s.cookie)
      : await request(app)[method](path).set('Cookie', s.cookie).set('X-CSRF-Token', s.csrf).send(body);
    expect(res.status).toBe(403);
    expect(res.body).toEqual(answer);
    // Nothing was made: no API key, no approved CLI code.
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM api_keys').get()).toEqual({ n: 0 });
  });

  it('it keeps working while the provider is down', async () => {
    const user = await signIn();
    const glass = await breakGlass();
    p.down(true);
    // Past the user's re-check (10 minutes) and its grace (twice that), inside the break-glass hour.
    at(21);
    const userSession = await request(app).get('/api/auth/session').set('Cookie', user.cookie);
    expect(userSession.status).toBe(503);
    expect(userSession.body).toEqual(UNREACHABLE);
    expect((await request(app).get('/api/agent/admin/tasks').set('Cookie', user.cookie)).status).toBe(503);

    const before = p.requestUrls().length;
    const session = await request(app).get('/api/auth/session').set('Cookie', glass.cookie);
    expect(session.status).toBe(200);
    expect(session.body.kind).toBe('break_glass');
    expect((await request(app).get('/api/agent/admin/tasks').set('Cookie', glass.cookie)).status).toBe(200);
    const id = scheduleId();
    expect((await asSession(glass).write('patch', `/api/agent/admin/schedules/${id}`, { status: 'paused' })).status).toBe(200);
    // The break-glass requests asked the provider nothing.
    expect(p.requestUrls().length).toBe(before);
  });

  it('signing a user out everywhere does not end it, and ending it touches no user', async () => {
    const ana = await signIn();
    const glass = await breakGlass();
    const anaId = listAuthUsers()[0].id;
    // What ends all of a user's sessions (the re-check's sign-out, and sign-out everywhere).
    expect(revokeUserSessions(anaId)).toBe(1);
    expect((await request(app).get('/api/auth/session').set('Cookie', ana.cookie)).status).toBe(401);
    expect((await request(app).get('/api/auth/session').set('Cookie', glass.cookie)).status).toBe(200);

    // Ana signs in again; ending the break-glass session leaves her, her row and her CLI sign-ins alone.
    const again = await signIn();
    const usersBefore = listAuthUsers();
    const out = await asSession(glass).write('post', '/api/auth/logout');
    expect(out.status).toBe(200);
    expect((await request(app).get('/api/auth/session').set('Cookie', again.cookie)).status).toBe(200);
    expect(listAuthUsers()).toEqual(usersBefore);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM cli_session_revocations').get()).toEqual({ n: 0 });
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL').get(anaId)).toEqual({ n: 1 });
  });

  it('ended from the server (--end), it is no principal, and a user\'s session goes on', async () => {
    const user = await signIn();
    const glass = await breakGlass();
    expect((await request(app).get('/api/agent/admin/tasks').set('Cookie', glass.cookie)).status).toBe(200);
    expect(endBreakGlassSessions(testDb)).toEqual({ ended: 1, linksCancelled: 0 });
    const session = await request(app).get('/api/auth/session').set('Cookie', glass.cookie);
    expect(session.status).toBe(401);
    expect((await request(app).get('/api/agent/admin/tasks').set('Cookie', glass.cookie)).status).toBe(401);
    const id = scheduleId();
    expect((await asSession(glass).write('patch', `/api/agent/admin/schedules/${id}`, { status: 'paused' })).status).toBe(401);
    expect((await request(app).get('/api/auth/session').set('Cookie', user.cookie)).status).toBe(200);
  });

  it('the session answer names the kind', async () => {
    const glass = await breakGlass();
    const expiresAt = (testDb.prepare("SELECT expires_at FROM auth_sessions WHERE kind = 'break_glass'").get() as { expires_at: string }).expires_at;
    const g = await request(app).get('/api/auth/session').set('Cookie', glass.cookie);
    expect(g.body).toEqual({
      user: { id: 'break-glass', name: 'Break-glass (host)', email: '' },
      role: 'admin',
      csrfToken: glass.csrf,
      expiresAt,
      kind: 'break_glass',
    });
    expect(expiresAt).toBe(new Date(T0 + 60 * 60_000).toISOString());
    const user = await signIn();
    const u = await request(app).get('/api/auth/session').set('Cookie', user.cookie);
    expect(u.body).toEqual({
      user: { id: listAuthUsers()[0].id, name: 'Ana', email: 'ana@example.org' },
      role: 'admin',
      csrfToken: user.csrf,
      expiresAt: expect.any(String),
      kind: 'oidc',
    });
  });

  it.each(['local', 'provider'] as const)(
    'sign-out ends it and returns no provider logout address (OIDC_LOGOUT=%s)', async (logout) => {
      await useConfig(configFor(p, { revalidateMinutes: 10, logout }));
      const glass = await breakGlass();
      const before = p.requestUrls().length;
      const out = await asSession(glass).write('post', '/api/auth/logout');
      expect(out.status).toBe(200);
      expect(out.body).toEqual({ success: true, logoutUrl: null });
      expect(out.headers['cache-control']).toBe('no-store');
      expect(setCookies(out).some((l) => l.startsWith('achilles_session=;'))).toBe(true);
      // The provider was not asked for its sign-out page.
      expect(p.requestUrls().length).toBe(before);
      expect(sessionRow('break-glass')?.revoked_at).not.toBeNull();
      const after = await request(app).get('/api/auth/session').set('Cookie', glass.cookie);
      expect(after.status).toBe(401);
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain('[auth] Break-glass session ended by sign-out');
      expect(allLogs()).not.toContain(glass.value);
      expect(allLogs()).not.toContain(glass.csrf);
      // A user's sign-out under the same settings: with OIDC_LOGOUT=provider it does name the provider's page.
      const user = await signIn();
      const userOut = await asSession(user).write('post', '/api/auth/logout');
      expect(userOut.status).toBe(200);
      if (logout === 'provider') expect(typeof userOut.body.logoutUrl).toBe('string');
      else expect(userOut.body.logoutUrl).toBeNull();
      expect(warn.mock.calls.filter((c) => String(c[0]) === '[auth] Break-glass session ended by sign-out')).toHaveLength(1);
    });

  it('what it creates is labelled', async () => {
    const glass = asSession(await breakGlass());
    const command = await glass.write('post', '/api/agent/admin/tasks/command', { org_id: ORG, agent_ids: ['agent-001'], command: 'whoami' });
    expect(command.status).toBe(201);
    const [taskId] = command.body.data.task_ids as string[];
    const row = testDb.prepare('SELECT created_by FROM tasks WHERE id = ?').get(taskId) as { created_by: string };
    expect(row.created_by).toBe('break-glass');
    expect(await resolveRequesterLabel(row.created_by)).toBe('Break-glass (host)');
    const grouped = await glass.get('/api/agent/admin/tasks/grouped');
    expect(grouped.status).toBe(200);
    const listed = (grouped.body.data.groups as Array<{ tasks: Array<{ id: string; created_by_label: string | null }> }>)
      .flatMap((g) => g.tasks).find((t) => t.id === taskId);
    expect(listed?.created_by_label).toBe('Break-glass (host)');
  });

  it('a CLI token with the subject break-glass is no principal', async () => {
    const sign = (sub: string) => jwt.sign(
      { sub, org_id: 'default', role: 'admin', type: 'cli' },
      CLI_SECRET,
      { algorithm: 'HS256', issuer: 'projectachilles', audience: cliTokenAudience() },
    );
    const glassToken = await request(app).get('/api/agent/admin/tasks').set('Authorization', `Bearer ${sign('break-glass')}`);
    expect(glassToken.status).toBe(401);
    // The same token for a signed-in user is one, so the refusal is the subject's.
    await signIn();
    const userToken = await request(app).get('/api/agent/admin/tasks').set('Authorization', `Bearer ${sign(listAuthUsers()[0].id)}`);
    expect(userToken.status).toBe(200);
  });
});
