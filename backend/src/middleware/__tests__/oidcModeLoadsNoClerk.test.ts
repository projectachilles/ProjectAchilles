import { describe, it, expect, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { loadAuthConfig, type OidcConfig } from '../../services/auth/authConfig.js';

// The mode is set before any module under test loads: they read it while
// they load. Each Clerk package counts and refuses its own load.
const loads = vi.hoisted(() => { process.env.AUTH_MODE = 'oidc'; return { n: 0 }; });
vi.mock('@clerk/express', () => { loads.n++; throw new Error('Clerk was loaded in OIDC mode'); });
vi.mock('@clerk/backend', () => { loads.n++; throw new Error('Clerk was loaded in OIDC mode'); });
afterAll(() => { delete process.env.AUTH_MODE; });

// The directory reads the users table: an in-memory database stands in for it.
let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

const oidcConfig = loadAuthConfig({
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', CORS_ORIGIN: 'https://achilles.example.org',
  ENCRYPTION_SECRET: 'x'.repeat(32), OIDC_PROVIDER_NAME: 'Contoso',
}) as OidcConfig;

describe('OIDC mode', () => {
  it('loads the middleware, the directory and the auth chain without Clerk', async () => {
    testDb = createTestDatabase();
    const mw = await import('../clerk.middleware.js');
    const dir = await import('../../services/identity/directory.js');
    const { buildSessionAuth } = await import('../authChain.js');
    const chain = await buildSessionAuth(oidcConfig);
    expect(chain).toHaveLength(2);
    // The session middleware: a request with no cookie goes on with no principal.
    expect(typeof chain[0]).toBe('function');
    const req = { headers: {} } as express.Request;
    const res = { locals: {} } as express.Response;
    const next = vi.fn();
    chain[0](req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
    expect((req as unknown as { auth?: unknown }).auth).toBeUndefined();
    expect(res.locals.oidcSession).toBeUndefined();
    // The CSRF guard: a request with no session goes on and gets no answer from it.
    const status = vi.fn();
    const json = vi.fn();
    const guardRes = { locals: {}, status, json } as unknown as express.Response;
    const guardReq = { method: 'POST', originalUrl: '/x', headers: {} } as express.Request;
    const guardNext = vi.fn();
    chain[1](guardReq, guardRes, guardNext);
    expect(guardNext).toHaveBeenCalledOnce();
    expect(guardNext).toHaveBeenCalledWith();
    expect(status).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    expect(dir.getIdentityDirectory().userAdmin).toBeNull();
    await expect(dir.getIdentityDirectory().listUsers()).resolves.toEqual([]);
    await expect(dir.getIdentityDirectory().getUser('user_1')).rejects.toThrow(Error);
    // The CLI user is checked with the provider: an id with no row is no user, 401.
    const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
    setAuthConfigForTests(oidcConfig);
    try {
      await expect(dir.getIdentityDirectory().loadActiveCliUser('user_1', null)).rejects.toMatchObject({
        statusCode: 401,
        message: 'This account can no longer sign in',
      });
    } finally {
      setAuthConfigForTests(null);
    }
    // The CLI token check and the device-flow routes are there too, still without Clerk.
    const { buildCliAuth, buildCliRoutes } = await import('../authChain.js');
    expect(buildCliAuth(oidcConfig)).toHaveLength(2);
    expect(typeof buildCliRoutes(oidcConfig)).toBe('function');
    expect(typeof mw.getUserRole).toBe('function');
    expect(loads.n).toBe(0);
  });

  it('answers 401 JSON to a request with no principal', async () => {
    const { requireClerkAuth } = await import('../clerk.middleware.js');
    const app = express().get('/x', requireClerkAuth(), (_q, s) => s.json({ ok: true }));
    const res = await request(app).get('/x');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: 'Authentication required' });
  });

  it('lets a synthesised principal through', async () => {
    const { requireClerkAuth } = await import('../clerk.middleware.js');
    const app = express()
      .use((req, _s, next) => {
        (req as unknown as { auth: unknown }).auth = Object.assign(() => ({ userId: 'apikey:1' }), { userId: 'apikey:1' });
        next();
      })
      .get('/x', requireClerkAuth(), (_q, s) => s.json({ ok: true }));
    expect((await request(app).get('/x')).status).toBe(200);
  });

  it('clerkAuth passes the request on untouched', async () => {
    const { clerkAuth } = await import('../clerk.middleware.js');
    const app = express()
      .use(clerkAuth)
      .get('/x', (req, s) => s.json({
        auth: (req as unknown as { auth?: unknown }).auth ?? null,
        authorization: req.headers.authorization ?? null,
      }));
    const res = await request(app).get('/x').set('Authorization', 'Bearer a.b.c');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ auth: null, authorization: 'Bearer a.b.c' });
  });
});
