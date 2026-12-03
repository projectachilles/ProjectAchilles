import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import type { Request, Response } from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { loadAuthConfig, type OidcConfig } from '../../services/auth/authConfig.js';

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

const { buildSessionAuth } = await import('../authChain.js');
const { csrfGuard } = await import('../csrf.middleware.js');
const { acceptApiKey } = await import('../apiKeyAuth.middleware.js');
const { safeClerkAuth } = await import('../clerkAuthHelpers.js');
const { createSession } = await import('../../services/auth/sessions.js');
const { upsertSignedInUser } = await import('../../services/auth/authUsers.js');
const { generateApiKey } = await import('../../services/apiKeys/apiKeys.service.js');
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');

const config = loadAuthConfig({
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', ENCRYPTION_SECRET: 'x'.repeat(32), PUBLIC_APP_URL: 'http://localhost:5173',
}) as OidcConfig;
const life = { idleMinutes: config.sessionIdleMinutes, maxHours: config.sessionMaxHours };
const chain = await buildSessionAuth(config);

// Each route answers 200 with the principal it saw, so a refusal is the guard's.
function withRoutes(app: express.Express): express.Express {
  const who = (req: Request, res: Response) => { res.json({ userId: safeClerkAuth(req)?.userId ?? null }); };
  app.get('/r', who);
  app.post('/w', who);
  app.put('/w', who);
  app.patch('/w', who);
  app.delete('/w', who);
  app.get('/api/auth/oidc/login', who);
  app.get('/api/auth/oidc/callback', who);
  app.post('/api/auth/oidc/callback', who);
  return app;
}

const app = withRoutes(express().use(chain));
// A principal another middleware already set (an API key), no cookie.
const appWithAuth = (auth: Record<string, unknown>) => withRoutes(express()
  .use((req, _res, next) => {
    (req as unknown as { auth: unknown }).auth = Object.assign(() => auth, auth);
    next();
  })
  .use(chain));
// The real order of server.ts: the session chain, then the API key.
const appWithApiKey = withRoutes(express().use(chain).use(acceptApiKey()));

const ana = { issuer: 'https://login.example.org/t/v2.0', subject: 's-ana', name: 'Ana', email: 'ana@example.org', oid: null, tid: null };
const bo = { ...ana, subject: 's-bo', name: 'Bo', email: 'bo@example.org' };

let userId: string;
let s: ReturnType<typeof createSession>;
let other: ReturnType<typeof createSession>;
let cookie: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  testDb = createTestDatabase();
  // The session middleware re-checks each user under the process's settings: these.
  setAuthConfigForTests(config);
  const user = upsertSignedInUser(ana, 'admin');
  userId = user.id;
  s = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, life);
  cookie = `achilles_session=${s.cookieValue}`;
  const boUser = upsertSignedInUser(bo, 'admin');
  other = createSession({ userId: boUser.id, role: 'admin', kind: 'oidc' }, life);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  setAuthConfigForTests(null);
});

const post = (h: Record<string, string> = {}) => request(app).post('/w').set('Cookie', cookie).set(h);

describe('csrfGuard', () => {
  it('refuses a write without the token, with a wrong one, and with another session\'s', async () => {
    for (const h of [{}, { 'X-CSRF-Token': 'nope' }, { 'X-CSRF-Token': other.csrfToken }] as Record<string, string>[]) {
      const res = await post(h);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });
    }
  });

  it('allows a write with the session\'s token', async () => {
    const res = await post({ 'X-CSRF-Token': s.csrfToken });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId });
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('covers %s', async (method) => {
    const send = (h: Record<string, string>) => {
      const r = method === 'PUT' ? request(app).put('/w') : method === 'PATCH' ? request(app).patch('/w') : request(app).delete('/w');
      return r.set('Cookie', cookie).set(h);
    };
    const refused = await send({});
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({ success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });
    const wrong = await send({ 'X-CSRF-Token': other.csrfToken });
    expect(wrong.status).toBe(403);
    const allowed = await send({ 'X-CSRF-Token': s.csrfToken });
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ userId });
  });

  it('needs no token to read', async () => {
    const res = await request(app).get('/r').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId });
    expect((await request(app).head('/r').set('Cookie', cookie)).status).toBe(200);
  });

  it.each([
    [{ Origin: 'https://evil.example' }], [{ Origin: 'null' }], [{ 'Sec-Fetch-Site': 'cross-site' }], [{ 'Sec-Fetch-Site': 'same-site' }],
  ])('refuses %j even for a read and even with the token', async (h) => {
    for (const r of [request(app).get('/r'), request(app).post('/w').set('X-CSRF-Token', s.csrfToken)]) {
      const res = await r.set('Cookie', cookie).set(h);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ success: false, error: 'Cross-site request refused', code: 'cross_site' });
    }
  });

  it.each([
    [{ Origin: 'http://localhost:5173/' }], [{ Origin: 'HTTP://LOCALHOST:5173' }], [{ Origin: '' }],
    [{ Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses %j: the Origin must be the console\'s exactly and Sec-Fetch-Site is still read', async (h) => {
    const res = await request(app).get('/r').set('Cookie', cookie).set(h);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, error: 'Cross-site request refused', code: 'cross_site' });
  });

  it.each([[{ Origin: config.publicUrl }], [{ 'Sec-Fetch-Site': 'same-origin' }], [{ 'Sec-Fetch-Site': 'none' }]])(
    'allows %j', async (h) => expect((await post({ 'X-CSRF-Token': s.csrfToken, ...h })).status).toBe(200));

  it('counts a header sent twice as not matching', async () => {
    // superagent sends an array as one header line per value; its types allow that for Cookie only.
    const twice = (value: string) => [value, value] as unknown as string;
    const twiceToken = await request(app).post('/w').set('Cookie', cookie)
      .set('X-CSRF-Token', twice(s.csrfToken));
    expect(twiceToken.status).toBe(403);
    expect(twiceToken.body).toEqual({ success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });
    const twiceOrigin = await request(app).get('/r').set('Cookie', cookie)
      .set('Origin', twice(config.publicUrl));
    expect(twiceOrigin.status).toBe(403);
    expect(twiceOrigin.body).toEqual({ success: false, error: 'Cross-site request refused', code: 'cross_site' });

    // Node joins most repeated headers into one string; an array is refused all the same.
    const guard = csrfGuard(config);
    const session = { cookieValue: s.cookieValue, csrfToken: s.csrfToken, expiresAt: s.expiresAt, user: { id: userId, name: 'Ana', email: 'ana@example.org' }, role: 'admin' };
    for (const headers of [
      { 'x-csrf-token': [s.csrfToken, s.csrfToken] },
      { origin: [config.publicUrl], 'x-csrf-token': s.csrfToken },
      { 'sec-fetch-site': ['same-origin'], 'x-csrf-token': s.csrfToken },
    ]) {
      const req = { method: 'POST', originalUrl: '/w', headers } as unknown as Request;
      const status = vi.fn();
      const json = vi.fn();
      const res = { locals: { oidcSession: session }, status: status.mockReturnValue({ json }) } as unknown as Response;
      const next = vi.fn();
      guard(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledOnce();
    }
  });

  it('refuses a cross-site request on a session the provider could not confirm, as on a confirmed one', () => {
    const guard = csrfGuard(config);
    const unverified = { cookieValue: s.cookieValue, csrfToken: s.csrfToken, userId };
    for (const method of ['GET', 'POST']) {
      const req = {
        method, originalUrl: method === 'GET' ? '/r' : '/api/auth/logout',
        headers: { 'sec-fetch-site': 'cross-site', 'x-csrf-token': s.csrfToken },
      } as unknown as Request;
      const status = vi.fn();
      const json = vi.fn();
      const res = { locals: { authUnavailable: true, oidcUnverified: unverified }, status: status.mockReturnValue({ json }) } as unknown as Response;
      const next = vi.fn();
      guard(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(403);
      expect(json).toHaveBeenCalledWith({ success: false, error: 'Cross-site request refused', code: 'cross_site' });
    }
  });

  it('does not apply to a request with no cookie session', async () => {
    // API key shape set by a middleware before the guard; POST with no token, cross-site headers
    const res = await request(appWithAuth({ userId: 'apikey:1' })).post('/w')
      .set('Sec-Fetch-Site', 'cross-site').set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: 'apikey:1' });
    // An unknown cookie is no session either.
    const unknown = await request(app).post('/w').set('Cookie', `achilles_session=${'A'.repeat(43)}`)
      .set('Sec-Fetch-Site', 'cross-site');
    expect(unknown.status).toBe(200);
    expect(unknown.body).toEqual({ userId: null });
  });

  it('lets the provider\'s redirect back in while a session exists', async () => {
    const res = await request(app).get('/api/auth/oidc/callback?code=x&state=y').set('Cookie', cookie).set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(200);
    expect((await request(app).post('/api/auth/oidc/callback').set('Cookie', cookie)).status).toBe(403);   // GET only
    const login = await request(app).get('/api/auth/oidc/login?returnTo=%2F').set('Cookie', cookie)
      .set('Sec-Fetch-Site', 'cross-site').set('Origin', 'https://login.example.org');
    expect(login.status).toBe(200);
  });

  it.each([
    // The doubled-slash spellings reach these routes only through the router
    // mounted at /api/auth: auth.breakGlass.routes.test.ts covers them.
    '/api/auth/oidc/callback/', '/API/auth/oidc/callback', '/api/auth/oidc/Callback', '/api/auth/oidc/login/',
  ])('exempts every spelling Express routes to the sign-in paths: %s', async (path) => {
    const res = await request(app).get(`${path}?code=x`).set('Cookie', cookie).set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(200);
  });

  it.each(['/api/auth/oidc/callbackx', '/api/auth/oidc', '/api/auth/oidc/callback/x'])(
    'exempts no other path: %s', async (path) => {
      const res = await request(app).get(`${path}?code=x`).set('Cookie', cookie).set('Sec-Fetch-Site', 'cross-site');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ success: false, error: 'Cross-site request refused', code: 'cross_site' });
    });

  it('exempts the callback for GET only, not HEAD', async () => {
    const res = await request(app).head('/api/auth/oidc/callback').set('Cookie', cookie).set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(403);
  });

  it('logs one line per refusal with the method, the path and the reason, never the token, cookie or query', async () => {
    await request(app).post('/w?code=secret-code').set('Cookie', cookie).set('X-CSRF-Token', other.csrfToken);
    await request(app).get('/r?state=secret-state').set('Cookie', cookie).set('Origin', 'https://evil.example');
    await request(app).get('/r').set('Cookie', cookie).set('Sec-Fetch-Site', 'same-site');
    expect(warn).toHaveBeenCalledTimes(3);
    const lines = warn.mock.calls.map((c: unknown[]) => c.map(String).join(' '));
    expect(lines[0]).toMatch(/^\[csrf\] .*POST \/w\b.*CSRF token/);
    expect(lines[1]).toMatch(/^\[csrf\] .*GET \/r\b.*Origin/);
    expect(lines[2]).toMatch(/^\[csrf\] .*GET \/r\b.*Sec-Fetch-Site/);
    for (const line of lines) {
      for (const secret of [s.cookieValue, s.csrfToken, other.csrfToken, 'secret-code', 'secret-state', '?']) {
        expect(line).not.toContain(secret);
      }
    }
  });

  it('logs nothing for an allowed request', async () => {
    await post({ 'X-CSRF-Token': s.csrfToken });
    await request(app).get('/r').set('Cookie', cookie);
    await request(app).post('/w').set('Sec-Fetch-Site', 'cross-site');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('cookie session and API key in one request', () => {
  it('a valid session cookie wins over a valid API key, so the guard applies', async () => {
    const key = generateApiKey({ name: 'k', scope: 'admin', createdBy: 'u', orgId: null });
    const res = await request(appWithApiKey).post('/w').set('Cookie', cookie).set('Authorization', `Bearer ${key.key}`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });
    const read = await request(appWithApiKey).get('/r').set('Cookie', cookie).set('Authorization', `Bearer ${key.key}`);
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ userId });
  });

  it('an invalid cookie leaves the API key as the principal, and the guard stays out', async () => {
    const key = generateApiKey({ name: 'k', scope: 'admin', createdBy: 'u', orgId: null });
    const res = await request(appWithApiKey).post('/w')
      .set('Cookie', `achilles_session=${'A'.repeat(43)}`)
      .set('Authorization', `Bearer ${key.key}`)
      .set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: `apikey:${key.id}` });
  });
});

describe('canonicalPath (how the sign-in paths are matched)', () => {
  it('collapses repeated slashes, drops one trailing slash and the origin, and lowers the case', async () => {
    const { canonicalPath } = await import('../csrf.middleware.js');
    expect(canonicalPath('/api/auth/break-glass')).toBe('/api/auth/break-glass');
    expect(canonicalPath('//api//auth///break-glass')).toBe('/api/auth/break-glass');
    expect(canonicalPath('/API/Auth/Break-Glass/')).toBe('/api/auth/break-glass');
    expect(canonicalPath('/api/auth/break-glass//')).toBe('/api/auth/break-glass');
    expect(canonicalPath('http://host.example:8080//api/auth/break-glass')).toBe('/api/auth/break-glass');
    expect(canonicalPath('/')).toBe('/');
    expect(canonicalPath('//')).toBe('/');
    expect(canonicalPath('/api/auth/break-glassx')).toBe('/api/auth/break-glassx');
  });
});
