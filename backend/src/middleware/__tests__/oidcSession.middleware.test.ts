import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { loadAuthConfig, type OidcConfig } from '../../services/auth/authConfig.js';
import type { AppRole } from '../../types/roles.js';

// The middleware modules read the mode while they load: OIDC mode, and a
// stray load of the Clerk SDK fails the test.
vi.hoisted(() => { process.env.AUTH_MODE = 'oidc'; });
vi.mock('@clerk/express', () => { throw new Error('Clerk was loaded in OIDC mode'); });
vi.mock('@clerk/backend', () => { throw new Error('Clerk was loaded in OIDC mode'); });
afterAll(() => { delete process.env.AUTH_MODE; });

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

// The check with the provider is driven by each test: by default it vouches
// for the user as the row stands (see beforeEach).
const ensureValidated = vi.hoisted(() => vi.fn());
vi.mock('../../services/auth/revalidation.js', () => ({ ensureValidated }));

// Every id the middleware looks up in auth_users, in order.
const userLookups = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('../../services/auth/authUsers.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/auth/authUsers.js')>();
  return {
    ...real,
    getAuthUser: (id: string) => {
      userLookups.ids.push(id);
      return real.getAuthUser(id);
    },
  };
});

const { oidcSessionAuth, sessionCookieName, readCookie, cookieNamesWithPrefix } = await import('../oidcSession.middleware.js');
const {
  requireClerkAuth, requirePermission, getUserId, getUserRole, getUserOrgId, getUserDisplayName,
} = await import('../clerk.middleware.js');
const { requireUserSession } = await import('../userSession.middleware.js');
const { callerOrg, scopeResultsToCallerOrg } = await import('../orgScope.js');
const { errorHandler } = await import('../error.middleware.js');
const { createSession, revokeSession, csrfTokenFor } = await import('../../services/auth/sessions.js');
const { upsertSignedInUser, getAuthUser } = await import('../../services/auth/authUsers.js');
const { default: campaignsRoutes } = await import('../../api/campaigns.routes.js');
const { ADMIN_API_KEY_PERMISSIONS } = await import('../apiKeyAuth.middleware.js');
const { BREAK_GLASS_SESSION_MINUTES } = await import('../../services/auth/breakGlass.js');

function configFor(env: Record<string, string>): OidcConfig {
  return loadAuthConfig({
    AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
    OIDC_CLIENT_SECRET: 'sec', ENCRYPTION_SECRET: 'x'.repeat(32), PUBLIC_APP_URL: 'http://localhost:5173',
    ...env,
  }) as OidcConfig;
}
const config = configFor({});
const httpsConfig = configFor({ PUBLIC_APP_URL: 'https://achilles.example.org' });
const life = { idleMinutes: config.sessionIdleMinutes, maxHours: config.sessionMaxHours };

function withRoutes(app: express.Express): express.Express {
  app.get('/whoami', requireClerkAuth(), (req, res) => {
    res.json({
      userId: getUserId(req.auth), role: getUserRole(req.auth),
      orgId: getUserOrgId(req.auth), name: getUserDisplayName(req.auth),
    });
  });
  app.get('/locals', (_req, res) => {
    res.json({
      session: res.locals.oidcSession ?? null,
      unavailable: res.locals.authUnavailable ?? null,
      unverified: res.locals.oidcUnverified ?? null,
    });
  });
  // The principal as a call returns it, and the same fields read off the function.
  app.get('/auth', (req, res) => {
    const raw = (req as unknown as { auth?: (() => unknown) & Record<string, unknown> }).auth;
    res.json({ called: raw ? raw() : null, fields: raw ? { ...raw } : null });
  });
  // The sign-in routes and the session route, as paths only: what the middleware left for them.
  app.all(['/api/auth/config', '/api/auth/oidc/login', '/api/auth/oidc/callback', '/api/auth/session', '/api/auth/break-glass', '/api/auth/oidc/loginx'], (req, res) => {
    const raw = (req as unknown as { auth?: unknown }).auth;
    res.json({
      principal: raw !== undefined,
      session: res.locals.oidcSession ?? null,
      unavailable: res.locals.authUnavailable ?? null,
      unverified: res.locals.oidcUnverified ?? null,
    });
  });
  // What JSON cannot carry: whether the permission Set is the admin API key's own, and whether a `session` field exists.
  app.get('/principal', (req, res) => {
    const raw = (req as unknown as { auth?: (() => Record<string, unknown>) & Record<string, unknown> }).auth;
    if (!raw) { res.json(null); return; }
    const called = raw();
    res.json({
      sameSetCalled: called.apiKeyPermissions === ADMIN_API_KEY_PERMISSIONS,
      sameSetFields: raw.apiKeyPermissions === ADMIN_API_KEY_PERMISSIONS,
      sessionCalled: 'session' in called,
      sessionFields: 'session' in raw,
    });
  });
  app.post('/session-only', requireClerkAuth(), requireUserSession(), (_req, res) => { res.json({ ok: true }); });
  app.post('/command', requireClerkAuth(), requirePermission('endpoints:tasks:command'), (_req, res) => { res.json({ ok: true }); });
  app.get('/admin-only', requireClerkAuth(), requirePermission('settings:users:manage'), (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/caller-org', requireClerkAuth(), (req, res) => { res.json({ org: callerOrg(req) }); });
  app.get('/results', requireClerkAuth(), scopeResultsToCallerOrg(), (req, res) => { res.json({ org: req.query.org }); });
  app.use('/api/campaigns', campaignsRoutes);
  app.use(errorHandler);
  return app;
}

const appFor = (c: OidcConfig) => withRoutes(express().use(express.json()).use(oidcSessionAuth(c)));
const appWithOrg = (orgId: string) => appFor(configFor({ OIDC_ORG_ID: orgId }));
// A principal another middleware already set (a CLI token or an API key), no cookie.
const appWithAuth = (auth: Record<string, unknown>) => withRoutes(express()
  .use((req, _res, next) => {
    (req as unknown as { auth: unknown }).auth = Object.assign(() => auth, auth);
    next();
  })
  .use(oidcSessionAuth(config)));

const ana = { issuer: 'https://login.example.org/t/v2.0', subject: 's-ana', name: 'Ana', email: 'ana@example.org', oid: null, tid: null };
const bo = { ...ana, subject: 's-bo', name: 'Bo', email: 'bo@example.org' };

function signIn(who: typeof ana, role: AppRole, at: Date = new Date()) {
  const user = upsertSignedInUser(who, role, at);
  const s = createSession({ userId: user.id, role, kind: 'oidc' }, life, at);
  return { user, s, cookie: `achilles_session=${s.cookieValue}` };
}

let user: ReturnType<typeof upsertSignedInUser>;
let s: ReturnType<typeof createSession>;
let cookie: string;
let analystCookie: string;

beforeEach(() => {
  testDb = createTestDatabase();
  ensureValidated.mockReset();
  userLookups.ids = [];
  ensureValidated.mockImplementation(async (id: string) => {
    const row = getAuthUser(id);
    return row ? { ok: true, user: row } : { ok: false, reason: 'unknown' };
  });
  ({ user, s, cookie } = signIn(ana, 'admin'));
  analystCookie = signIn(bo, 'analyst').cookie;
});
afterEach(() => { vi.restoreAllMocks(); });

const app = () => appFor(config);

function headersFor(kind: string): Record<string, string> {
  const HOUR = 3_600_000;
  switch (kind) {
    case 'none':
      return {};
    case 'unknown':
      return { Cookie: `achilles_session=${'A'.repeat(43)}` };
    case 'revoked':
      revokeSession(s.cookieValue);
      return { Cookie: cookie };
    case 'idle': {
      // Last seen three hours ago, past the two-hour idle limit, inside the 12-hour lifetime.
      const old = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, life, new Date(Date.now() - 3 * HOUR));
      return { Cookie: `achilles_session=${old.cookieValue}` };
    }
    case 'expired': {
      const old = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, life, new Date(Date.now() - 13 * HOUR));
      testDb.prepare('UPDATE auth_sessions SET last_seen_at = ?').run(new Date().toISOString());
      return { Cookie: `achilles_session=${old.cookieValue}` };
    }
    case 'twice':
      return { Cookie: `${cookie}; ${cookie}` };
    case 'inactive user':
      testDb.prepare('UPDATE auth_users SET active = 0 WHERE id = ?').run(user.id);
      return { Cookie: cookie };
    case 'user row gone':
      testDb.prepare('DELETE FROM auth_users WHERE id = ?').run(user.id);
      return { Cookie: cookie };
    default:
      throw new Error(`unknown kind ${kind}`);
  }
}

describe('readCookie', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['achilles_session=abc', 'abc'],
    ['a=1;achilles_session=abc;b=2', 'abc'],
    ['a=1 ;  achilles_session=abc  ; b=2', 'abc'],
    ['achilles_session=ab=c==', 'ab=c=='],
    ['xachilles_session=abc', undefined],
    ['achilles_session2=abc', undefined],
    ['__Host-achilles_session=abc', undefined],
    ['achilles_session=abc; achilles_session=abc', undefined],
    ['achilles_session=abc; achilles_session=def', undefined],
    ['achilles_session; other=1', undefined],
    ['achilles_session=a%2Fb', 'a%2Fb'],
  ])('readCookie(%j) is %j', (header, expected) => expect(readCookie(header, 'achilles_session')).toBe(expected));
});

describe('cookieNamesWithPrefix', () => {
  it.each([
    [undefined, []],
    ['', []],
    ['   ', []],
    ['tx_a=1', ['tx_a']],
    ['a=1; tx_a=2;tx_b=3', ['tx_a', 'tx_b']],
    ['  tx_a = 1 ;   tx_b=2  ', ['tx_a', 'tx_b']],
    // A name sent twice is listed once.
    ['tx_a=1; tx_a=2; tx_b=3', ['tx_a', 'tx_b']],
    // The prefix is matched exactly, from the start of the name.
    ['xtx_a=1; TX_a=2; tx=3; tx_=4', ['tx_']],
    // A part with no "=" names no cookie.
    ['tx_a; tx_b=1', ['tx_b']],
  ])('cookieNamesWithPrefix(%j, "tx_") is %j', (header, expected) =>
    expect(cookieNamesWithPrefix(header, 'tx_')).toEqual(expected));
});

describe('oidcSessionAuth', () => {
  it('turns a valid cookie into a principal every existing guard accepts', async () => {
    const res = await request(app()).get('/whoami').set('Cookie', `achilles_session=${s.cookieValue}`);
    expect(res.body).toEqual({ userId: user.id, role: 'admin', orgId: undefined, name: 'Ana' });
    expect((await request(app()).post('/session-only').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app()).get('/admin-only').set('Cookie', cookie)).status).toBe(200);
  });

  it('gives an analyst no admin permission', async () =>
    expect((await request(app()).get('/admin-only').set('Cookie', analystCookie)).status).toBe(403));

  it('takes the role, name and email from the user row as the check leaves it, not from the session', async () => {
    // The session says analyst; the provider's answer made the row an operator with a new name.
    ensureValidated.mockImplementation(async (id: string) => ({
      ok: true, user: { ...getAuthUser(id)!, role: 'operator', name: 'Bo Brown', email: 'bo.brown@example.org' },
    }));
    const res = await request(app()).get('/whoami').set('Cookie', analystCookie);
    expect(res.body.role).toBe('operator');
    expect(res.body.name).toBe('Bo Brown');
    const auth = (await request(app()).get('/auth').set('Cookie', analystCookie)).body.called;
    expect(auth.sessionClaims).toEqual({ org_id: undefined, metadata: { role: 'operator' }, name: 'Bo Brown', email: 'bo.brown@example.org' });
    const locals = (await request(app()).get('/locals').set('Cookie', analystCookie)).body;
    expect(locals.session.role).toBe('operator');
    expect(locals.session.user).toEqual({ id: expect.stringMatching(/^ou_/), name: 'Bo Brown', email: 'bo.brown@example.org' });
    // The row (via the default check) is what decides, whatever the session row holds.
    ensureValidated.mockImplementation(async (id: string) => ({ ok: true, user: getAuthUser(id)! }));
    testDb.prepare("UPDATE auth_users SET role = 'admin'").run();
    expect((await request(app()).get('/admin-only').set('Cookie', analystCookie)).status).toBe(200);
  });

  it('checks the user with the provider, once per request, by the user id', async () => {
    await request(app()).get('/whoami').set('Cookie', cookie);
    expect(ensureValidated).toHaveBeenCalledTimes(1);
    expect(ensureValidated).toHaveBeenCalledWith(user.id);
  });

  it('does not check a session it does not accept', async () => {
    for (const kind of ['unknown', 'revoked', 'inactive user', 'user row gone']) {
      expect((await request(app()).get('/whoami').set(headersFor(kind))).status).toBe(401);
    }
    expect(ensureValidated).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'inactive', 'expired'])(
    'gives no principal and no flag when the check answers %s', async (reason) => {
      ensureValidated.mockResolvedValue({ ok: false, reason });
      const res = await request(app()).get('/whoami').set('Cookie', cookie);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ success: false, error: 'Authentication required' });
      expect((await request(app()).get('/locals').set('Cookie', cookie)).body)
        .toEqual({ session: null, unavailable: null, unverified: null });
      // The session row is left as it is.
      expect(testDb.prepare('SELECT revoked_at FROM auth_sessions WHERE user_id = ?').get(user.id)).toEqual({ revoked_at: null });
    });

  it('answers 503 and keeps what sign-out needs when the provider could not be reached past the grace period', async () => {
    ensureValidated.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const res = await request(app()).get('/whoami').set('Cookie', cookie);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false,
      error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
      code: 'provider_unreachable',
    });
    expect((await request(app()).get('/locals').set('Cookie', cookie)).body).toEqual({
      session: null,
      unavailable: true,
      unverified: { cookieValue: s.cookieValue, csrfToken: csrfTokenFor(s.cookieValue), userId: user.id },
    });
    expect((await request(app()).get('/auth').set('Cookie', cookie)).body).toEqual({ called: null, fields: null });
    expect((await request(app()).get('/admin-only').set('Cookie', cookie)).status).toBe(503);
  });

  it('lets a principal another middleware set after the session pass while the provider cannot be reached', async () => {
    ensureValidated.mockResolvedValue({ ok: false, reason: 'unavailable' });
    // As the API key middleware, mounted after the session chain, would.
    const keyApp = withRoutes(express()
      .use(oidcSessionAuth(config))
      .use((req, _res, next) => {
        const auth = { userId: 'apikey:1' };
        (req as unknown as { auth: unknown }).auth = Object.assign(() => auth, auth);
        next();
      }));
    const res = await request(keyApp).get('/whoami').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe('apikey:1');
  });

  it('is 503 with what sign-out needs, and never logs the cookie, when the check throws for a live session', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const value = s.cookieValue;
    ensureValidated.mockRejectedValue(new Error(`database unreadable near ${value}`));
    const res = await request(app()).get('/whoami').set('Cookie', cookie);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('provider_unreachable');
    expect(errors).toHaveBeenCalledTimes(1);
    const logged = errors.mock.calls[0].map(String).join(' ');
    expect(logged.startsWith('[sessions]')).toBe(true);
    expect(logged).not.toContain(value);
    expect((await request(app()).get('/locals').set('Cookie', cookie)).body).toEqual({
      session: null,
      unavailable: true,
      unverified: { cookieValue: s.cookieValue, csrfToken: csrfTokenFor(s.cookieValue), userId: user.id },
    });
    expect((await request(app()).get('/auth').set('Cookie', cookie)).body).toEqual({ called: null, fields: null });
    // The session route says the same: never "signed out".
    expect((await request(app()).get('/api/auth/session').set('Cookie', cookie)).body)
      .toMatchObject({ principal: false, session: null, unavailable: true });
  });

  it.each(['/api/auth/config', '/api/auth/oidc/login', '/api/auth/oidc/callback', '/api/auth/oidc/callback?code=c&state=s',
    // Every spelling Express routes there, as the CSRF guard matches its exempt paths.
    '/api/auth/oidc/login/', '/API/auth/config'])(
    'does not check the session, and sets no principal and no flag, for GET %s', async (path) => {
      ensureValidated.mockResolvedValue({ ok: false, reason: 'unavailable' });
      const res = await request(app()).get(path).set('Cookie', cookie);
      expect(res.body).toEqual({ principal: false, session: null, unavailable: null, unverified: null });
      expect(ensureValidated).not.toHaveBeenCalled();
    });

  it.each(['GET', 'POST'])('does not check the session, and sets no principal and no flag, for %s /api/auth/break-glass', async (method) => {
    ensureValidated.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const req = method === 'POST' ? request(app()).post('/api/auth/break-glass') : request(app()).get('/api/auth/break-glass');
    const res = await req.set('Cookie', cookie);
    expect(res.body).toEqual({ principal: false, session: null, unavailable: null, unverified: null });
    expect(ensureValidated).not.toHaveBeenCalled();
  });

  it.each([
    ['PUT', '/api/auth/break-glass'],
    ['POST', '/api/auth/config'],
    ['POST', '/api/auth/oidc/login'],
    ['POST', '/api/auth/oidc/callback'],
    ['GET', '/api/auth/session'],
    ['GET', '/api/auth/oidc/loginx'],
  ])('still checks the session for %s %s', async (method, path) => {
    const req = method === 'POST' ? request(app()).post(path) : method === 'PUT' ? request(app()).put(path) : request(app()).get(path);
    const res = await req.set('Cookie', cookie);
    expect(ensureValidated).toHaveBeenCalledTimes(1);
    expect(res.body).toMatchObject({ principal: true, session: { user: { id: user.id } } });
  });

  it('carries OIDC_ORG_ID as the organization', async () => {
    const res = await request(appWithOrg('org_A')).get('/whoami').set('Cookie', cookie);
    expect(res.body.orgId).toBe('org_A');
    const principal = {
      userId: user.id,
      orgId: 'org_A',
      sessionClaims: { org_id: 'org_A', metadata: { role: 'admin' }, name: 'Ana', email: 'ana@example.org' },
      session: true,
    };
    expect((await request(appWithOrg('org_A')).get('/auth').set('Cookie', cookie)).body)
      .toEqual({ called: principal, fields: principal });
  });

  it.each(['none', 'unknown', 'revoked', 'idle', 'expired', 'twice', 'inactive user', 'user row gone'])(
    'is 401 for %s', async (kind) => expect((await request(app()).get('/whoami').set(headersFor(kind))).status).toBe(401));

  it('gives no principal for a break-glass session of any user but break-glass, even one with a user row', async () => {
    const glass = createSession({ userId: user.id, role: 'admin', kind: 'break_glass' }, life);
    const glassCookie = `achilles_session=${glass.cookieValue}`;
    expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(401);
    expect((await request(app()).get('/locals').set('Cookie', glassCookie)).body)
      .toEqual({ session: null, unavailable: null, unverified: null });
    expect(ensureValidated).not.toHaveBeenCalled();
    // The OIDC session of the same user still works.
    expect((await request(app()).get('/whoami').set('Cookie', cookie)).status).toBe(200);
  });

  it.each(['operator', 'analyst', 'explorer'] as const)(
    'gives no principal for a break-glass row whose role is %s, not admin', async (role) => {
      const glass = createSession({ userId: 'break-glass', role, kind: 'break_glass' }, life);
      const glassCookie = `achilles_session=${glass.cookieValue}`;
      expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(401);
      expect((await request(app()).get('/locals').set('Cookie', glassCookie)).body)
        .toEqual({ session: null, unavailable: null, unverified: null });
      expect(ensureValidated).not.toHaveBeenCalled();
      // The row the link writes (role admin) is one.
      const admin = createSession({ userId: 'break-glass', role: 'admin', kind: 'break_glass' }, life);
      expect((await request(app()).get('/whoami').set('Cookie', `achilles_session=${admin.cookieValue}`)).status).toBe(200);
    });

  it('gives no principal when the user row is from another issuer than OIDC_ISSUER', async () => {
    // The same sessions, with the issuer changed in the settings.
    const moved = appFor(configFor({ OIDC_ISSUER: 'https://login.example.org/other/v2.0' }));
    expect((await request(moved).get('/whoami').set('Cookie', cookie)).status).toBe(401);
    expect((await request(moved).get('/locals').set('Cookie', cookie)).body.session).toBeNull();
    // And a row whose issuer differs from the configured one by a trailing slash.
    testDb.prepare('UPDATE auth_users SET issuer = ? WHERE id = ?').run(`${ana.issuer}/`, user.id);
    expect((await request(app()).get('/whoami').set('Cookie', cookie)).status).toBe(401);
    expect((await request(app()).get('/whoami').set('Cookie', analystCookie)).status).toBe(200);
  });

  it('sets res.locals.oidcSession only with a principal', async () => {
    const res = await request(app()).get('/locals').set('Cookie', cookie);
    expect(res.body.session).toEqual({
      cookieValue: s.cookieValue,
      csrfToken: csrfTokenFor(s.cookieValue),
      expiresAt: s.expiresAt,
      user: { id: user.id, name: 'Ana', email: 'ana@example.org' },
      role: 'admin',
      kind: 'oidc',
    });
    expect((await request(app()).get('/locals')).body.session).toBeNull();
    revokeSession(s.cookieValue);
    expect((await request(app()).get('/locals').set('Cookie', cookie)).body.session).toBeNull();
  });

  it('refuses a CLI token and an API key on a session-only route', async () => {
    for (const auth of [{ userId: 'ou_1' }, { userId: 'apikey:1', apiKeyPermissions: new Set() }]) {
      expect((await request(appWithAuth(auth)).post('/session-only')).status).toBe(403);
    }
  });

  it('uses the __Host- name and ignores the plain one when cookies are Secure', async () => {
    expect(sessionCookieName(httpsConfig)).toBe('__Host-achilles_session');
    expect(sessionCookieName(config)).toBe('achilles_session');
    const httpsApp = appFor(httpsConfig);
    expect((await request(httpsApp).get('/whoami').set('Cookie', `achilles_session=${s.cookieValue}`)).status).toBe(401);
    expect((await request(httpsApp).get('/whoami').set('Cookie', `__Host-achilles_session=${s.cookieValue}`)).status)
      .toBe(200);
    expect((await request(app()).get('/whoami').set('Cookie', `__Host-achilles_session=${s.cookieValue}`)).status)
      .toBe(401);
  });

  it('is 401, logs once and never logs the cookie when the lookup throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const value = s.cookieValue;
    testDb = { prepare: () => { throw new Error(`database unreadable near ${value}`); } } as unknown as Database.Database;
    expect((await request(app()).get('/whoami').set('Cookie', cookie)).status).toBe(401);
    expect(errors).toHaveBeenCalledTimes(1);
    const logged = errors.mock.calls[0].map(String).join(' ');
    expect(logged.startsWith('[sessions]')).toBe(true);
    expect(logged).not.toContain(value);
    // No flag either: the session was never found live, so nothing says the provider is at fault.
    expect((await request(app()).get('/locals').set('Cookie', cookie)).body)
      .toEqual({ session: null, unavailable: null, unverified: null });
    expect(ensureValidated).not.toHaveBeenCalled();
  });

  it('calls next once and sets nothing for a request without a cookie', () => {
    const req = { headers: {} } as Request;
    const res = { locals: {} } as Response;
    const next = vi.fn();
    oidcSessionAuth(config)(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
    expect((req as unknown as { auth?: unknown }).auth).toBeUndefined();
    expect(res.locals.oidcSession).toBeUndefined();
  });

  it('scopes lists and result queries to OIDC_ORG_ID, as for a Clerk member of that organization', async () => {
    const now = new Date().toISOString();
    const insert = testDb.prepare(
      `INSERT INTO campaigns (id, org_id, name, description, framework_label, test_uuids, agent_ids, created_by, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, '[]', '[]', 'u1', ?, ?)`,
    );
    insert.run('c-a', 'org_A', 'Plan A', now, now);
    insert.run('c-b', 'org_B', 'Plan B', now, now);
    const orgApp = appWithOrg('org_A');
    const get = (path: string) => request(orgApp).get(path).set('Cookie', cookie);
    expect((await get('/caller-org')).body).toEqual({ org: 'org_A' });
    expect((await get('/results')).body).toEqual({ org: 'org_A' });
    expect((await get('/results?org=org_B')).status).toBe(403);
    const campaigns = await get('/api/campaigns');
    expect(campaigns.status).toBe(200);
    expect(campaigns.body.data.map((c: { org_id: string }) => c.org_id)).toEqual(['org_A']);
    // Without OIDC_ORG_ID the same user has no organization and sees both, as a single-organization install.
    const all = await request(app()).get('/api/campaigns').set('Cookie', cookie);
    expect(all.body.data.map((c: { org_id: string }) => c.org_id).sort()).toEqual(['org_A', 'org_B']);
  });
});

describe('a break-glass session', () => {
  const MINUTE = 60_000;
  // As GET /api/auth/break-glass opens one: the row's own expiry is its opening plus 60 minutes.
  const openGlass = (at: Date = new Date()) => {
    const g = createSession(
      { userId: 'break-glass', role: 'admin', kind: 'break_glass' },
      { idleMinutes: config.sessionIdleMinutes, maxHours: BREAK_GLASS_SESSION_MINUTES / 60 },
      at,
    );
    return { g, glassCookie: `achilles_session=${g.cookieValue}` };
  };

  it("a break-glass session is a principal with the admin API key's permissions", async () => {
    const { g, glassCookie } = openGlass();
    const principal = {
      userId: 'break-glass',
      sessionClaims: { metadata: {}, name: 'Break-glass (host)' },
      apiKeyPermissions: {},
    };
    // JSON drops the undefined organization and shows the Set as {}: its identity is checked below.
    expect((await request(app()).get('/auth').set('Cookie', glassCookie)).body)
      .toEqual({ called: principal, fields: principal });
    expect((await request(app()).get('/principal').set('Cookie', glassCookie)).body).toEqual({
      sameSetCalled: true, sameSetFields: true, sessionCalled: false, sessionFields: false,
    });
    // The organization is OIDC_ORG_ID's, as for a user's session.
    const withOrg = (await request(appWithOrg('org_A')).get('/auth').set('Cookie', glassCookie)).body.called;
    expect(withOrg.orgId).toBe('org_A');
    expect(withOrg.sessionClaims).toEqual({ org_id: 'org_A', metadata: {}, name: 'Break-glass (host)' });
    // No role is read from it, and its name is what a campaign run stores (getUserDisplayName).
    expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).body)
      .toEqual({ userId: 'break-glass', name: 'Break-glass (host)' });
    expect((await request(app()).get('/locals').set('Cookie', glassCookie)).body).toEqual({
      session: {
        cookieValue: g.cookieValue,
        csrfToken: csrfTokenFor(g.cookieValue),
        expiresAt: g.expiresAt,
        user: { id: 'break-glass', name: 'Break-glass (host)', email: '' },
        role: 'admin',
        kind: 'break_glass',
      },
      unavailable: null,
      unverified: null,
    });
    // An admin API key's reach: an admin-only write passes; user administration and session-only routes do not.
    expect((await request(app()).post('/command').set('Cookie', glassCookie)).status).toBe(200);
    expect((await request(app()).get('/admin-only').set('Cookie', glassCookie)).body)
      .toEqual({ success: false, error: 'Insufficient permissions' });
    const sessionOnly = await request(app()).post('/session-only').set('Cookie', glassCookie);
    expect(sessionOnly.status).toBe(403);
    expect(sessionOnly.body).toEqual({ success: false, error: 'This action requires a signed-in user session' });
  });

  it('it is not looked up in auth_users and not re-checked', async () => {
    const { glassCookie } = openGlass();
    expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(200);
    expect(userLookups.ids).toEqual([]);
    expect(ensureValidated).not.toHaveBeenCalled();
    // While the provider cannot be reached it still works, and never carries the provider-unreachable marker.
    ensureValidated.mockResolvedValue({ ok: false, reason: 'unavailable' });
    expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(200);
    expect((await request(app()).get('/locals').set('Cookie', glassCookie)).body)
      .toMatchObject({ unavailable: null, unverified: null, session: { kind: 'break_glass' } });
    expect(ensureValidated).not.toHaveBeenCalled();
    expect(userLookups.ids).toEqual([]);
    // A user's session in the same state answers 503.
    expect((await request(app()).get('/whoami').set('Cookie', cookie)).status).toBe(503);
  });

  it('it ends 60 minutes after it was opened even when used every minute', async () => {
    const T0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
    try {
      const { glassCookie } = openGlass(new Date(T0));
      // A row whose stored expiry is later than 60 minutes (nothing writes one) ends at 60 minutes too.
      const { g: long, glassCookie: longCookie } = openGlass(new Date(T0));
      const longHash = createHash('sha256').update(long.cookieValue).digest('hex');
      expect(testDb.prepare('UPDATE auth_sessions SET expires_at = ? WHERE id_hash = ?')
        .run(new Date(T0 + 5 * 60 * MINUTE).toISOString(), longHash).changes).toBe(1);
      for (let minute = 1; minute < 60; minute++) {
        vi.setSystemTime(T0 + minute * MINUTE);
        expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(200);
        expect((await request(app()).get('/whoami').set('Cookie', longCookie)).status).toBe(200);
      }
      vi.setSystemTime(T0 + 59 * MINUTE + 59_999);
      expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(200);
      expect((await request(app()).get('/whoami').set('Cookie', longCookie)).status).toBe(200);
      vi.setSystemTime(T0 + 60 * MINUTE);
      expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(401);
      expect((await request(app()).get('/whoami').set('Cookie', longCookie)).status).toBe(401);
      expect((await request(app()).get('/locals').set('Cookie', longCookie)).body)
        .toEqual({ session: null, unavailable: null, unverified: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a revoked one is no principal', async () => {
    const { g, glassCookie } = openGlass();
    expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(200);
    revokeSession(g.cookieValue);
    expect((await request(app()).get('/whoami').set('Cookie', glassCookie)).status).toBe(401);
    expect((await request(app()).get('/auth').set('Cookie', glassCookie)).body).toEqual({ called: null, fields: null });
    expect((await request(app()).get('/locals').set('Cookie', glassCookie)).body)
      .toEqual({ session: null, unavailable: null, unverified: null });
  });
});
