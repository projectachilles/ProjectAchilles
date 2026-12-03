import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import request from 'supertest';
import type { Response as TestResponse } from 'supertest';
import { inspect } from 'node:util';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { storedRefreshToken } from '../../__tests__/helpers/storedRefreshToken.js';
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

const {
  createAuthRouter, logSafeUrl, txCookiesToEvict, TX_COOKIE_BYTE_BUDGET, MAX_OTHER_TX_COOKIES, resetSignInNoticesForTests,
} = await import('../auth.routes.js');
const { buildSessionAuth } = await import('../../middleware/authChain.js');
const { requireClerkAuth, requirePermission } = await import('../../middleware/clerk.middleware.js');
const { acceptApiKey } = await import('../../middleware/apiKeyAuth.middleware.js');
const { createOidcClient, setSharedOidcClientForTests } = await import('../../services/auth/oidcClient.js');
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
const { listAuthUsers } = await import('../../services/auth/authUsers.js');
const { isCliTokenRevoked } = await import('../../services/cliSessions.js');
const { localDirectory } = await import('../../services/identity/localDirectory.js');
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
  a.get('/api/admin-only', requireClerkAuth(), requirePermission('settings:users:manage'), ok);
  a.get('/echo-cookie', (req: Request, res: Response) => { res.json({ cookie: req.headers.cookie ?? '' }); });
  return a;
}

beforeEach(async () => {
  testDb = createTestDatabase();
  p = await startFakeProvider();
  p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
  config = configFor(p);
  // The session middleware re-checks each user under the process's settings: these.
  setAuthConfigForTests(config);
  app = await buildApp(config);
  agent = request.agent(app);
  // The client logs one [oidc] line per failure; tests that read logs use the spy.
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  setAuthConfigForTests(null);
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

// Transaction cookies are named per sign-in: the base name, "_", and the
// first 16 hex characters of the SHA-256 of the transaction's state.
const TX = 'achilles_oidc_tx';
const txName = (state: string, base = TX) => `${base}_${createHash('sha256').update(state).digest('hex').slice(0, 16)}`;
const stateOf = (location: string) => new URL(location).searchParams.get('state')!;
// The Set-Cookie lines for transaction cookies of any suffix.
const txSetCookies = (res: TestResponse, base = TX) => setCookies(res).filter((c) => c.startsWith(`${base}_`));
// The transaction cookie a login set (the one with a value), as name and value.
function txCookieOf(res: TestResponse, base = TX): { name: string; value: string; line: string } | undefined {
  for (const line of txSetCookies(res, base)) {
    const m = /^([^=]+)=([^;]+)/.exec(line);
    if (m) return { name: m[1], value: m[2], line };
  }
  return undefined;
}
// The names of the cookies a jar sends, from a route that echoes the Cookie header.
async function jarNames(a: Agent): Promise<string[]> {
  const res = await a.get('/echo-cookie');
  const header = String(res.body.cookie ?? '');
  return header === '' ? [] : header.split(';').map((p) => p.slice(0, p.indexOf('=')).trim());
}
// The transaction cookies a jar sends, as name and value.
async function jarTxCookies(a: Agent): Promise<Array<{ name: string; value: string }>> {
  const res = await a.get('/echo-cookie');
  const header = String(res.body.cookie ?? '');
  if (header === '') return [];
  return header.split(';').map((p) => ({ name: p.slice(0, p.indexOf('=')).trim(), value: p.slice(p.indexOf('=') + 1).trim() }))
    .filter((c) => c.name.startsWith(`${TX}_`));
}
// A sealed transaction, as the login route makes one.
const sealTx = (tx: { state: string; expiresAt: number; returnTo?: string }) =>
  seal('oidc-tx-v1', JSON.stringify({ nonce: 'n', verifier: 'v', returnTo: '/', ...tx }));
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
      role: 'admin', csrfToken: expect.any(String), expiresAt: expect.any(String), kind: 'oidc',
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

  it('a new sign-in\'s role applies to the person\'s other sessions, and no mapped role ends them all', async () => {
    const jar1 = request.agent(app);
    const jar2 = request.agent(app);
    const jar3 = request.agent(app);
    const jar4 = request.agent(app);
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
    expect((await signIn(jar1)).headers.location).toBe('/tests');
    expect((await jar1.get('/api/admin-only')).status).toBe(200);

    // The provider now says analyst.
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['analyst'] });
    expect((await signIn(jar2)).headers.location).toBe('/tests');
    expect((await jar1.get('/api/admin-only')).status).toBe(403);
    expect((await jar1.get('/api/x')).status).toBe(200);
    expect((await jar1.get('/api/auth/session')).body.role).toBe('analyst');
    expect((await jar2.get('/api/admin-only')).status).toBe(403);
    expect((await localDirectory.listUsers()).map((u) => [u.email, u.role])).toEqual([['ana@example.org', 'analyst']]);

    // The provider now gives no mapped role.
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['Everyone'] });
    const refused = await signIn(jar3);
    expect(refused.headers.location).toBe('/no-access');
    expect(sessionCookieOf(refused)).toBeUndefined();
    expect((await jar1.get('/api/x')).status).toBe(401);
    expect((await jar2.get('/api/x')).status).toBe(401);
    expect(testDb.prepare('SELECT active FROM auth_users').all()).toEqual([{ active: 0 }]);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL').get()).toEqual({ n: 0 });

    // A later sign-in with a mapped role makes the row active again.
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['operator'] });
    expect((await signIn(jar4)).headers.location).toBe('/tests');
    expect(testDb.prepare('SELECT active, role FROM auth_users').all()).toEqual([{ active: 1, role: 'operator' }]);
    expect((await jar4.get('/api/x')).status).toBe(200);
    expect((await jar1.get('/api/x')).status).toBe(401);
  });

  it('no mapped role ends the session the browser carried, whoever it belongs to', async () => {
    // Bo is signed in in this browser; Ana then signs in here with no mapped role.
    p.setUser({ sub: 'bo', roles: ['admin'] });
    const bo = sessionCookieOf(await signIn(agent));
    expect((await agent.get('/api/x')).status).toBe(200);
    p.setUser({ sub: 'ana', roles: ['Everyone'] });
    expect((await signIn(agent)).headers.location).toBe('/no-access');
    expect((await request(app).get('/api/x').set('Cookie', `achilles_session=${bo}`)).status).toBe(401);
    // Bo's row stays active and only Bo's row exists: no row is made for Ana.
    expect(testDb.prepare('SELECT subject, active FROM auth_users').all()).toEqual([{ subject: 'bo', active: 1 }]);
  });

  it('a failure while storing the sign-in changes nothing and ends at the signed-out page', async () => {
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
    const carried = sessionCookieOf(await signIn(agent));
    expect((await agent.get('/api/admin-only')).status).toBe(200);
    const rowsBefore = testDb.prepare('SELECT * FROM auth_sessions ORDER BY id_hash').all();
    const userBefore = testDb.prepare('SELECT * FROM auth_users').all();

    // The provider now says analyst under another name; creating the new session fails once.
    p.setUser({ sub: 's1', name: 'Ana R.', email: 'ana@example.org', roles: ['analyst'] });
    testDb.exec(`CREATE TRIGGER fail_session BEFORE INSERT ON auth_sessions
      BEGIN SELECT RAISE(ABORT, 'insert refused'); END`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await signIn(agent);
    testDb.exec('DROP TRIGGER fail_session');
    expect(failed.status).toBe(302);
    expect(failed.headers.location).toBe('/signed-out?reason=sign_in_failed');
    expect(sessionCookieOf(failed)).toBeUndefined();
    expect(errors.mock.calls.map((c) => c.join(' ')).some((l) => l.startsWith('[auth]'))).toBe(true);

    // Rolled back: the carried session is not revoked and keeps its role, no new row, the user is as it was.
    expect(testDb.prepare('SELECT * FROM auth_sessions ORDER BY id_hash').all()).toEqual(rowsBefore);
    expect(testDb.prepare('SELECT * FROM auth_users').all()).toEqual(userBefore);
    expect((await request(app).get('/api/admin-only').set('Cookie', `achilles_session=${carried}`)).status).toBe(200);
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

    // Wrong state: a second browser's transaction with the first browser's
    // callback. The callback's state selects a cookie the second browser does
    // not have, so the provider is never asked.
    const startA = await agent.get('/api/auth/oidc/login');
    const cbA = new URL(await p.authorize(startA.headers.location));
    const other = request.agent(app);
    await other.get('/api/auth/oidc/login');
    const wrong = await other.get(cbA.pathname + cbA.search);
    expect(wrong.status).toBe(302);
    expect(wrong.headers.location).toBe('/signed-out?reason=expired');
    expect(sessionCookieOf(wrong)).toBeUndefined();
    expect(p.tokenRequests()).toBe(0);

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
    const tx = txCookieOf(start);
    expect(tx?.value).toEqual(expect.any(String));
    const { name, value } = tx!;
    expect(name).toBe(txName(stateOf(start.headers.location)));
    const cb = new URL(await p.authorize(start.headers.location));
    const callback = (cookie: string) => request(app).get(cb.pathname + cb.search).set('Cookie', cookie);
    const good = { state: cb.searchParams.get('state'), nonce: 'n', verifier: 'v', returnTo: '/', expiresAt: Date.now() + 60_000 };
    const cases = [
      `${name}=${value}; ${name}=${value}`, // sent twice
      `${name}=${value}x`, // tampered
      `${TX}=${value}`, // the old, unsuffixed name
      `${txName('another state')}=${value}`, // another sign-in's name
      `${name}=${seal('another-purpose', JSON.stringify(good))}`,
      `${name}=${seal('oidc-tx-v1', 'not json')}`,
      `${name}=${seal('oidc-tx-v1', JSON.stringify({ ...good, verifier: 7 }))}`,
      `${name}=${seal('oidc-tx-v1', JSON.stringify({ ...good, expiresAt: String(good.expiresAt) }))}`,
      `${name}=${seal('oidc-tx-v1', JSON.stringify([good]))}`,
      `${name}=${seal('oidc-tx-v1', JSON.stringify({ ...good, expiresAt: Date.now() - 1 }))}`,
    ];
    for (const cookie of cases) {
      const res = await callback(cookie);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/signed-out?reason=expired');
    }
    // None of them reached the provider's token endpoint; the real transaction still works.
    expect(p.tokenRequests()).toBe(0);
    const done = await callback(`${name}=${value}`);
    expect(done.headers.location).toBe('/');
    expect(p.tokenRequests()).toBe(1);
  });

  it('reads a callback state that is not one string of at most 512 characters as expired, without asking the provider', async () => {
    const start = await agent.get('/api/auth/oidc/login');
    const cb = new URL(await p.authorize(start.headers.location));
    const code = cb.searchParams.get('code')!;
    const state = cb.searchParams.get('state')!;
    const queries = [
      `code=${code}`, // no state
      `code=${code}&state=${state}&state=${state}`, // twice
      `code=${code}&state[a]=${state}`, // an object
      `code=${code}&state=${'s'.repeat(513)}`, // too long
      `code=${code}&state=`, // empty
    ];
    for (const q of queries) {
      const res = await agent.get(`/api/auth/oidc/callback?${q}`);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/signed-out?reason=expired');
      expect(sessionCookieOf(res)).toBeUndefined();
      // Nothing is cleared, so the sign-in in progress is untouched.
      expect(txSetCookies(res)).toEqual([]);
    }
    expect(p.tokenRequests()).toBe(0);
    expect((await agent.get(cb.pathname + cb.search)).headers.location).toBe('/');
  });

  it('still has the client check the state: a cookie named for the callback\'s state that holds another fails', async () => {
    const start = await request(app).get('/api/auth/oidc/login');
    const { value } = txCookieOf(start)!;
    const cb = new URL(await p.authorize(start.headers.location));
    // The real transaction (state A) under the name of another state B, and a callback that says B.
    cb.searchParams.set('state', 'state-B');
    const res = await request(app).get(cb.pathname + cb.search).set('Cookie', `${txName('state-B')}=${value}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/signed-out?reason=sign_in_failed');
    expect(sessionCookieOf(res)).toBeUndefined();
    expect(p.tokenRequests()).toBe(0);
  });

  it.each([['A then B', ['A', 'B']], ['B then A', ['B', 'A']]])(
    'two sign-ins started together in one browser both complete (%s)',
    async (_name, order) => {
      const begin = async (returnTo: string) => {
        const start = await agent.get('/api/auth/oidc/login').query({ returnTo });
        expect(start.status).toBe(302);
        return new URL(await p.authorize(start.headers.location));
      };
      const tabs: Record<string, { cb: URL; returnTo: string }> = {
        A: { cb: await begin('/tests'), returnTo: '/tests' },
        B: { cb: await begin('/analytics'), returnTo: '/analytics' },
      };
      expect((await jarNames(agent)).filter((n) => n.startsWith(`${TX}_`))).toHaveLength(2);

      const sessions: string[] = [];
      for (const tab of order) {
        const { cb, returnTo } = tabs[tab];
        const done = await agent.get(cb.pathname + cb.search);
        expect(done.status).toBe(302);
        expect(done.headers.location).toBe(returnTo);
        sessions.push(sessionCookieOf(done)!);
        expect((await agent.get('/api/auth/session')).status).toBe(200);
      }
      expect(p.tokenRequests()).toBe(2);
      // One session cookie and no transaction cookie are left, and the session works.
      const names = await jarNames(agent);
      expect(names).toEqual(['achilles_session']);
      expect((await agent.get('/api/x')).status).toBe(200);
      // The browser's first session ended when the second sign-in completed.
      expect((await request(app).get('/api/x').set('Cookie', `achilles_session=${sessions[0]}`)).status).toBe(401);
      expect((await request(app).get('/api/x').set('Cookie', `achilles_session=${sessions[1]}`)).status).toBe(200);
    },
  );

  it('six logins with a returnTo at the cap leave at most 4 transaction cookies of at most 4096 bytes, and the newest completes', async () => {
    const returnTo = '/' + 'a'.repeat(511);
    const names: string[] = [];
    let last: TestResponse | undefined;
    const bytes = (cs: Array<{ name: string; value: string }>) => cs.reduce((n, c) => n + c.name.length + c.value.length, 0);
    for (let i = 0; i < 6; i++) {
      last = await agent.get('/api/auth/oidc/login').query({ returnTo });
      expect(last.status).toBe(302);
      names.push(txCookieOf(last)!.name);
      const held = await jarTxCookies(agent);
      expect(held.length).toBeLessThanOrEqual(4);
      expect(bytes(held)).toBeLessThanOrEqual(4096);
    }
    const held = await jarTxCookies(agent);
    // The newest is kept, every one held was set by these logins, and the earlier ones went.
    expect(new Set(names).size).toBe(6);
    expect(held.map((c) => c.name)).toContain(names[5]);
    for (const c of held) expect(names).toContain(c.name);
    expect(held.length).toBeLessThan(6);
    // The newest sign-in still completes, back at the long returnTo.
    const cb = new URL(await p.authorize(last!.headers.location));
    const done = await agent.get(cb.pathname + cb.search);
    expect(done.headers.location).toBe(returnTo);
    expect((await agent.get('/api/x')).status).toBe(200);
  });

  it('ignores a cookie whose name only starts like a transaction cookie, and still signs in', async () => {
    const odd = ['achilles_oidc_tx_a(b', `${TX}_0123456789ABCDEF`, `${TX}_0123456789abcdef0`, `${TX}_x`];
    const start = await request(app).get('/api/auth/oidc/login').set('Cookie', odd.map((n) => `${n}=1`).join('; '));
    expect(start.status).toBe(302);
    expect(start.headers.location.startsWith(`${p.issuer}/authorize?`)).toBe(true);
    // None of them is cleared: only the new transaction cookie is set.
    expect(setCookies(start)).toHaveLength(1);
    expect(txCookieOf(start)!.name).toBe(txName(stateOf(start.headers.location)));
  });

  it('at login, clears unreadable, expired and old-shape transaction cookies, and keeps the three latest readable ones', async () => {
    const now = Date.now();
    const readable = [1, 2, 3, 4, 5].map((i) => ({ name: txName(`ok-${i}`), value: sealTx({ state: `ok-${i}`, expiresAt: now + i * 60_000 }) }));
    const expired = { name: txName('old'), value: sealTx({ state: 'old', expiresAt: now - 1 }) };
    const garbage = { name: `${TX}_0123456789abcdef`, value: 'garbage' };
    const header = [
      `${TX}=old-shape`, `other=1`,
      ...[...readable].reverse().map((c) => `${c.name}=${c.value}`),
      `${expired.name}=${expired.value}`, `${garbage.name}=${garbage.value}`,
    ].join('; ');
    const start = await request(app).get('/api/auth/oidc/login').set('Cookie', header);
    expect(start.status).toBe(302);
    const clearedNames = setCookies(start)
      .filter((l) => /^[^=]+=;/.test(l) && l.includes('Expires=Thu, 01 Jan 1970 00:00:00 GMT'))
      .map((l) => l.slice(0, l.indexOf('=')));
    // The two earliest readable ones (ok-1, ok-2) go, so three remain beside the new one.
    expect(clearedNames.sort()).toEqual([TX, garbage.name, expired.name, readable[0].name, readable[1].name].sort());
    const fresh = txCookieOf(start)!;
    expect(fresh.name).toBe(txName(stateOf(start.headers.location)));
    expect(setCookies(start).filter((l) => !/^[^=]+=;/.test(l))).toHaveLength(1);
    for (const part of ['Path=/', 'HttpOnly', 'SameSite=Lax']) {
      for (const line of setCookies(start)) expect(line.split('; ')).toContain(part);
    }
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
    expect(txSetCookies(login)).toEqual([]);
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
    expect(setCookies(start)).toHaveLength(1);
    const tx = txCookieOf(start, '__Host-achilles_oidc_tx')!;
    expect(tx.name).toBe(txName(stateOf(start.headers.location), '__Host-achilles_oidc_tx'));
    for (const part of ['Max-Age=600', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) expect(tx.line.split('; ')).toContain(part);
    expect(tx.line).not.toMatch(/Domain=/i);

    const cb = new URL(await p.authorize(start.headers.location));
    const done = await request(httpsApp).get(cb.pathname + cb.search).set('Cookie', `${tx.name}=${tx.value}`);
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
    const tx = txCookieOf(start)?.line;
    expect(tx).toEqual(expect.any(String));
    for (const part of ['Max-Age=600', 'Path=/', 'HttpOnly', 'SameSite=Lax']) expect(tx!.split('; ')).toContain(part);
    expect(tx!.split('; ')).not.toContain('Secure');
    const done = await signIn(agent);
    const session = setCookieFor(done, 'achilles_session');
    for (const part of ['Max-Age=43200', 'Path=/', 'HttpOnly', 'SameSite=Lax']) expect(session!.split('; ')).toContain(part);
    expect(session!.split('; ')).not.toContain('Secure');
  });

  it('clears the transaction cookie on every way out of the callback', async () => {
    // Only the cookie the callback's state names is cleared, with the flags it was set with.
    const cleared = (res: TestResponse, state: string) => {
      const lines = txSetCookies(res);
      expect(lines).toHaveLength(1);
      const parts = lines[0].split('; ');
      expect(parts[0]).toBe(`${txName(state)}=`);
      for (const part of ['Path=/', 'HttpOnly', 'SameSite=Lax', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT']) expect(parts).toContain(part);
      expect(lines[0]).not.toMatch(/Domain=/i);
    };
    const begin = async (a: Agent) => {
      const start = await a.get('/api/auth/oidc/login').query({ returnTo: '/tests' });
      const cb = new URL(await p.authorize(start.headers.location));
      return { state: stateOf(start.headers.location), finish: () => a.get(cb.pathname + cb.search) };
    };

    // Signed in.
    const okRun = await begin(request.agent(app));
    const ok = await okRun.finish();
    expect(ok.headers.location).toBe('/tests');
    cleared(ok, okRun.state);
    // No role.
    p.setUser({ sub: 'n1' });
    const noRoleRun = await begin(request.agent(app));
    const noRole = await noRoleRun.finish();
    expect(noRole.headers.location).toBe('/no-access');
    cleared(noRole, noRoleRun.state);
    p.setUser({ sub: 's1', roles: ['admin'] });
    // Refused by the provider.
    p.tamper({ authorizeError: { error: 'access_denied', description: 'no' } });
    const failedRun = await begin(request.agent(app));
    const failed = await failedRun.finish();
    expect(failed.headers.location).toBe('/signed-out?reason=sign_in_failed');
    cleared(failed, failedRun.state);
    // No transaction, and an unreadable one.
    const none = await request(app).get('/api/auth/oidc/callback?code=a&state=b');
    expect(none.headers.location).toBe('/signed-out?reason=expired');
    cleared(none, 'b');
    const bad = await request(app).get('/api/auth/oidc/callback?code=a&state=b').set('Cookie', `${txName('b')}=zzz`);
    expect(bad.headers.location).toBe('/signed-out?reason=expired');
    cleared(bad, 'b');
    // The provider is down at the callback.
    const unreachable = await begin(request.agent(app));
    p.down(true);
    const down = await unreachable.finish();
    expect(down.headers.location).toBe('/signed-out?reason=provider_unreachable');
    cleared(down, unreachable.state);
    p.down(false);
    // An unexpected failure after the provider answered (the database is gone).
    const broken = await begin(request.agent(app));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    testDb.close();
    const crashed = await broken.finish();
    expect(crashed.status).toBe(302);
    expect(crashed.headers.location).toBe('/signed-out?reason=sign_in_failed');
    cleared(crashed, broken.state);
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

  it('answers only GET on login and callback: HEAD gets 405 with Allow: GET and changes nothing', async () => {
    const head = await request(app).head('/api/auth/oidc/login').query({ returnTo: '/tests' });
    expect(head.status).toBe(405);
    expect(head.headers.allow).toBe('GET');
    expect(setCookies(head)).toEqual([]);
    expect(p.discoveryRequests()).toBe(0);

    const start = await agent.get('/api/auth/oidc/login');
    const cb = new URL(await p.authorize(start.headers.location));
    const headCb = await agent.head(cb.pathname + cb.search);
    expect(headCb.status).toBe(405);
    expect(headCb.headers.allow).toBe('GET');
    expect(setCookies(headCb)).toEqual([]);
    expect(p.tokenRequests()).toBe(0);
    for (const method of ['post', 'put', 'delete'] as const) {
      const res = await request(app)[method]('/api/auth/oidc/callback');
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('GET');
    }
    // The sign-in in progress is untouched.
    const done = await agent.get(cb.pathname + cb.search);
    expect(done.headers.location).toBe('/');
    expect(p.tokenRequests()).toBe(1);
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

  it('keeps the provider\'s refresh token sealed on the user row, and a sign-in without one clears it', async () => {
    await signIn(agent);
    const [user] = listAuthUsers();
    expect(user.hasRefreshToken).toBe(true);
    const token = storedRefreshToken(testDb, user.id);
    expect(token).toEqual(expect.any(String));
    const stored = (testDb.prepare('SELECT refresh_token_enc FROM auth_users WHERE id = ?').get(user.id) as { refresh_token_enc: string }).refresh_token_enc;
    expect(stored).not.toContain(token!);

    p.tamper({ noRefreshToken: true });
    expect((await signIn(agent)).headers.location).toBe('/tests');
    expect(listAuthUsers().map((u) => [u.id, u.hasRefreshToken])).toEqual([[user.id, false]]);
    expect(storedRefreshToken(testDb, user.id)).toBeNull();
  });

  it('a sign-in refused for no mapped role leaves no refresh token on the row', async () => {
    await signIn(agent);
    const [user] = listAuthUsers();
    expect(storedRefreshToken(testDb, user.id)).toEqual(expect.any(String));
    p.setUser({ sub: 's1', roles: ['Everyone'] });
    expect((await signIn(request.agent(app))).headers.location).toBe('/no-access');
    expect(listAuthUsers().map((u) => [u.id, u.active, u.hasRefreshToken])).toEqual([[user.id, false, false]]);
    expect(storedRefreshToken(testDb, user.id)).toBeNull();
  });

  it('logs once that the provider issued no refresh token, for two such sign-ins', async () => {
    resetSignInNoticesForTests();
    const line = 'The provider issued no refresh token: users are checked only when they sign in';
    const count = () => warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes(line)).length;
    await signIn(agent);
    expect(count()).toBe(0);
    p.tamper({ noRefreshToken: true });
    expect((await signIn(agent)).headers.location).toBe('/tests');
    p.tamper({ noRefreshToken: true });
    expect((await signIn(request.agent(app))).headers.location).toBe('/tests');
    expect(count()).toBe(1);
  });

  describe('the person\'s CLI sessions', () => {
    const earlier = Math.floor(Date.now() / 1000) - 60;
    const addCliSession = (userId: string) => testDb.prepare(`
      INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at)
      VALUES (?, ?, 'default', 'admin', ?)
    `).run(`h-${Math.random()}`, userId, new Date(Date.now() + 3_600_000).toISOString());
    const cliSessions = (userId: string) =>
      (testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n;

    it('end when the provider gives no mapped role', async () => {
      await signIn(agent);
      const [user] = listAuthUsers();
      addCliSession(user.id);
      p.setUser({ sub: 's1', roles: ['Everyone'] });
      expect((await signIn(request.agent(app))).headers.location).toBe('/no-access');
      expect(cliSessions(user.id)).toBe(0);
      expect(isCliTokenRevoked(user.id, earlier)).toBe(true);
    });

    it('end when a sign-in brings another role', async () => {
      await signIn(agent);
      const [user] = listAuthUsers();
      addCliSession(user.id);
      p.setUser({ sub: 's1', roles: ['analyst'] });
      expect((await signIn(request.agent(app))).headers.location).toBe('/tests');
      expect(cliSessions(user.id)).toBe(0);
      expect(isCliTokenRevoked(user.id, earlier)).toBe(true);
    });

    it('stay when a sign-in brings the same role, and on a first sign-in', async () => {
      await signIn(agent);
      const [user] = listAuthUsers();
      expect(isCliTokenRevoked(user.id, earlier)).toBe(false);
      addCliSession(user.id);
      expect((await signIn(request.agent(app))).headers.location).toBe('/tests');
      expect(cliSessions(user.id)).toBe(1);
      expect(isCliTokenRevoked(user.id, earlier)).toBe(false);
    });

    it('end when the stored role is not one of the four, whatever the new one', async () => {
      await signIn(agent);
      const [user] = listAuthUsers();
      testDb.prepare("UPDATE auth_users SET role = 'superuser' WHERE id = ?").run(user.id);
      addCliSession(user.id);
      expect((await signIn(request.agent(app))).headers.location).toBe('/tests');
      expect(cliSessions(user.id)).toBe(0);
      expect(isCliTokenRevoked(user.id, earlier)).toBe(true);
    });

    it('are not ended again when an inactive person signs in with the role they had', async () => {
      await signIn(agent);
      const [user] = listAuthUsers();
      testDb.prepare('UPDATE auth_users SET active = 0 WHERE id = ?').run(user.id);
      addCliSession(user.id);
      expect((await signIn(request.agent(app))).headers.location).toBe('/tests');
      expect(cliSessions(user.id)).toBe(1);
      expect(isCliTokenRevoked(user.id, earlier)).toBe(false);
    });
  });

  it('logs no token, code or cookie value', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const start = await agent.get('/api/auth/oidc/login').query({ returnTo: '/tests' });
    const tx = txCookieOf(start)!.value;
    const cb = new URL(await p.authorize(start.headers.location));
    const done = await agent.get(cb.pathname + cb.search);
    const session = sessionCookieOf(done)!;
    const userId = listAuthUsers()[0].id;
    const refresh = storedRefreshToken(testDb, userId)!;
    const sealedRefresh = (testDb.prepare('SELECT refresh_token_enc FROM auth_users WHERE id = ?').get(userId) as { refresh_token_enc: string }).refresh_token_enc;
    const me = await agent.get('/api/auth/session');
    await agent.post('/api/auth/logout').set('X-CSRF-Token', me.body.csrfToken);
    // A failed callback too: the client logs a line there.
    p.tamper({ authorizeError: { error: 'access_denied', description: 'no' } });
    await signIn(agent);

    const secrets = [
      tx, session, me.body.csrfToken as string, cb.searchParams.get('code')!, cb.searchParams.get('state')!,
      p.lastIdToken()!, p.clientSecret, refresh, sealedRefresh,
    ];
    for (const s of secrets) expect(s.length).toBeGreaterThan(8);
    const logged = spies.flatMap((s) => s.mock.calls).map((args) => args.map((a) => inspect(a, { depth: 5 })).join(' ')).join('\n');
    for (const s of secrets) expect(logged).not.toContain(s);
  });
});

describe('txCookiesToEvict (which earlier transaction cookies a login clears)', () => {
  const c = (name: string, size: number, expiresAt: number) => ({ name, size, expiresAt });

  it('names the budget and the count', () => {
    expect(TX_COOKIE_BYTE_BUDGET).toBe(4096);
    expect(MAX_OTHER_TX_COOKIES).toBe(3);
  });

  it('keeps everything under both limits', () => {
    expect(txCookiesToEvict([], 1000)).toEqual([]);
    expect(txCookiesToEvict([c('a', 1000, 1), c('b', 1000, 2), c('c', 1000, 3)], 1000)).toEqual([]);
  });

  it('keeps at most three besides the new one, clearing the earliest to expire first, whatever the input order', () => {
    const five = [c('e', 10, 5), c('a', 10, 1), c('d', 10, 4), c('b', 10, 2), c('c', 10, 3)];
    expect(txCookiesToEvict(five, 10)).toEqual(['a', 'b']);
  });

  it('clears the earliest to expire until the total with the new one is within 4096 bytes', () => {
    // 1500 + 1500 + 1000 + new 1000 = 5000: the earliest (b, 1500) goes, leaving 3500.
    expect(txCookiesToEvict([c('a', 1500, 3), c('b', 1500, 1), c('c', 1000, 2)], 1000)).toEqual(['b']);
    // Exactly at the budget is kept.
    expect(txCookiesToEvict([c('a', 2048, 1)], 2048)).toEqual([]);
    expect(txCookiesToEvict([c('a', 2049, 1)], 2048)).toEqual(['a']);
  });

  it('clears a single old cookie when it and the new one already exceed the budget', () => {
    expect(txCookiesToEvict([c('old', 3500, 1)], 1000)).toEqual(['old']);
  });

  it('clears every earlier one when the new one alone is over the budget (the new one is still set)', () => {
    expect(txCookiesToEvict([c('a', 10, 2), c('b', 10, 1)], 5000)).toEqual(['b', 'a']);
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

describe('the router\'s client when none is given', () => {
  afterEach(() => {
    setSharedOidcClientForTests(null);
    setAuthConfigForTests(null);
  });

  const stub = (url: string) => ({
    beginSignIn: vi.fn(async () => ({
      url,
      tx: { state: 'st', nonce: 'n', verifier: 'v', returnTo: '/', expiresAt: Date.now() + 60_000 },
    })),
    completeSignIn: vi.fn(),
    endSessionUrl: vi.fn(async () => null),
    refresh: vi.fn(),
  });

  it('is the process\'s shared client when the router has the process\'s settings', async () => {
    setAuthConfigForTests(config);
    const shared = stub('https://shared.example/authorize');
    setSharedOidcClientForTests(shared);
    const a = express().use('/api/auth', createAuthRouter(config));
    const res = await request(a).get('/api/auth/oidc/login');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://shared.example/authorize');
    expect(shared.beginSignIn).toHaveBeenCalledTimes(1);
  });

  it('is a client of its own when the router has other settings', async () => {
    setAuthConfigForTests(configFor(p, { providerName: 'Another' }));
    const shared = stub('https://shared.example/authorize');
    setSharedOidcClientForTests(shared);
    const a = express().use('/api/auth', createAuthRouter(config));
    const res = await request(a).get('/api/auth/oidc/login');
    expect(res.status).toBe(302);
    expect(res.headers.location.startsWith(`${p.issuer}/authorize`)).toBe(true);
    expect(shared.beginSignIn).not.toHaveBeenCalled();
  });
});
