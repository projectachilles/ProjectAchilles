import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { AppRole } from '../../types/roles.js';
import { ROLE_PERMISSIONS } from '../../types/roles.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

// OIDC mode while the modules load, and a stray load of the Clerk SDK fails.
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

const { createAuthRouter } = await import('../auth.routes.js');
const { buildSessionAuth } = await import('../../middleware/authChain.js');
const { createOidcClient } = await import('../../services/auth/oidcClient.js');
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');

let p: FakeProvider;
let config: OidcConfig;

// The session chain, the sign-in router, and an optional stand-in principal
// placed before the router (an API key that holds no permission).
async function buildApp(cfg: OidcConfig, principal?: (req: Request, res: Response, next: NextFunction) => void) {
  const a = express();
  a.use(express.json());
  a.use(await buildSessionAuth(cfg));
  if (principal) a.use(principal);
  a.use('/api/auth', createAuthRouter(cfg, { client: createOidcClient({ ...cfg, caCertFile: undefined }) }));
  return a;
}

// A stand-in API key principal holding exactly the given permissions.
const keyHolding = (perms: readonly string[]) => (req: Request, _res: Response, next: NextFunction) => {
  const data = { userId: 'apikey:test', sessionClaims: { metadata: {} }, apiKeyPermissions: new Set<string>(perms) };
  (req as unknown as Record<string, unknown>).auth = Object.assign(() => data, data);
  next();
};

// Signs in through the test provider and returns an agent holding the session
// and a function that adds its CSRF token.
async function signedIn(app: express.Express) {
  const agent = request.agent(app);
  const start = await agent.get('/api/auth/oidc/login');
  const cb = new URL(await p.authorize(start.headers.location));
  await agent.get(cb.pathname + cb.search);
  const me = await agent.get('/api/auth/session');
  return { agent, csrf: me.body.csrfToken as string };
}

beforeEach(async () => {
  testDb = createTestDatabase();
  p = await startFakeProvider();
  p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: ['admin'] });
  config = configFor(p, { providerName: 'Contoso', roleMap: new Map([['admin', 'admin' as const]]) });
  // The session middleware re-checks each user under the process's settings: these.
  setAuthConfigForTests(config);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  setAuthConfigForTests(null);
  await p.close();
});

describe('GET /api/auth/settings', () => {
  it('answers the settings to an administrator\'s session', async () => {
    const { agent } = await signedIn(await buildApp(config));
    const res = await agent.get('/api/auth/settings');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      providerName: 'Contoso', issuer: config.issuer, clientId: config.clientId, tokenAuthMethod: 'basic',
      redirectUri: config.redirectUri, scopes: config.scopes, roleClaim: 'roles',
      roleMap: { admin: ['admin'], operator: [], analyst: [], explorer: [] },
      sessionIdleMinutes: 120, sessionMaxHours: 12, logout: 'local', privateCa: false, organizationId: null,
      revalidateMinutes: 60, refreshTokens: { users: 1, withToken: 1 },
    });
  });

  it('reports how the client authenticates to the token endpoint', async () => {
    const { agent } = await signedIn(await buildApp({ ...config, tokenAuthMethod: 'post' }));
    expect((await agent.get('/api/auth/settings')).body.data.tokenAuthMethod).toBe('post');
  });

  it('reports the re-check interval it runs with', async () => {
    const { agent } = await signedIn(await buildApp({ ...config, revalidateMinutes: 15 }));
    expect((await agent.get('/api/auth/settings')).body.data.revalidateMinutes).toBe(15);
  });

  it('counts the active users and those of them with a refresh token, as sign-ins and a deactivation change them', async () => {
    const app = await buildApp(config);
    const first = await signedIn(app);
    const counts = async (agent: ReturnType<typeof request.agent>) =>
      (await agent.get('/api/auth/settings')).body.data.refreshTokens;
    expect(await counts(first.agent)).toEqual({ users: 1, withToken: 1 });

    // A second administrator whose provider issues no refresh token.
    p.setUser({ sub: 's2', name: 'Bo', email: 'bo@example.org', roles: ['admin'] });
    p.tamper({ noRefreshToken: true });
    const second = await signedIn(app);
    expect(await counts(second.agent)).toEqual({ users: 2, withToken: 1 });

    // The first signs in again with no mapped role: deactivated, and its token is gone.
    p.setUser({ sub: 's1', name: 'Ana', email: 'ana@example.org', roles: [] });
    await signedIn(app);
    expect(await counts(second.agent)).toEqual({ users: 1, withToken: 0 });
  });

  it('lists the provider values under each role, in the map order, and reports a private CA and an organization', async () => {
    const roleMap = new Map<string, AppRole>([['ops', 'operator'], ['admin', 'admin'], ['ops2', 'operator']]);
    const cfg = { ...config, roleMap, caCertFile: '/etc/ssl/private-ca.pem', orgId: 'org_1' } as OidcConfig;
    const { agent } = await signedIn(await buildApp(cfg));
    const res = await agent.get('/api/auth/settings');
    expect(res.body.data.roleMap).toEqual({ admin: ['admin'], operator: ['ops', 'ops2'], analyst: [], explorer: [] });
    expect(res.body.data.privateCa).toBe(true);
    expect(res.body.data.organizationId).toBe('org_1');
  });

  it('never includes the client secret or the CA file path', async () => {
    const cfg = { ...config, caCertFile: '/etc/ssl/private-ca.pem' } as OidcConfig;
    const { agent } = await signedIn(await buildApp(cfg));
    const text = JSON.stringify((await agent.get('/api/auth/settings')).body);
    expect(text).not.toContain(config.clientSecret);
    expect(text).not.toMatch(/secret|caCertFile|\.pem|private-ca/i);
  });

  it('is 401 without a session', async () => {
    const res = await request(await buildApp(config)).get('/api/auth/settings');
    expect(res.status).toBe(401);
  });

  it('is 403 for a principal with no permission at all', async () => {
    const res = await request(await buildApp(config, keyHolding([]))).get('/api/auth/settings');
    expect(res.status).toBe(403);
  });

  it('is 403 for an API key that holds settings:platform:read', async () => {
    const res = await request(await buildApp(config, keyHolding(['settings:platform:read']))).get('/api/auth/settings');
    expect(res.status).toBe(403);
  });

  it('is 403 for an API key with every permission of the admin scope', async () => {
    const adminScope = [...ROLE_PERMISSIONS.admin].filter((perm) => perm !== 'settings:users:manage');
    const res = await request(await buildApp(config, keyHolding(adminScope))).get('/api/auth/settings');
    expect(res.status).toBe(403);
  });

  it.each(['operator', 'analyst', 'explorer'] as const)('is 403 for a signed-in %s', async (role) => {
    p.setUser({ sub: `s-${role}`, name: 'Bo', email: 'bo@example.org', roles: [role] });
    const cfg = {
      ...config,
      roleMap: new Map<string, AppRole>([['admin', 'admin'], ['operator', 'operator'], ['analyst', 'analyst'], ['explorer', 'explorer']]),
    } as OidcConfig;
    const { agent } = await signedIn(await buildApp(cfg));
    const me = await agent.get('/api/auth/session');
    expect(me.body.role).toBe(role);
    const res = await agent.get('/api/auth/settings');
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain(config.clientId);
  });

  it.each([
    ['an Origin of another site', { Origin: 'https://evil.example' }],
    ['Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses a signed-in read with %s: 403 cross_site', async (_name, headers) => {
    const { agent } = await signedIn(await buildApp(config));
    const res = await agent.get('/api/auth/settings').set(headers);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, error: 'Cross-site request refused', code: 'cross_site' });
    expect(JSON.stringify(res.body)).not.toContain(config.clientId);
  });

  it('does not exist in Clerk mode', async () => {
    const a = express();
    a.use('/api/auth', createAuthRouter({ mode: 'clerk' }));
    expect((await request(a).get('/api/auth/settings')).status).toBe(404);
  });

  it('has no write method', async () => {
    const { agent, csrf } = await signedIn(await buildApp(config));
    for (const m of ['post', 'put', 'patch', 'delete'] as const) {
      expect((await agent[m]('/api/auth/settings').set('X-CSRF-Token', csrf)).status).toBe(404);
    }
  });
});
