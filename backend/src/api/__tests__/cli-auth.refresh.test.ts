import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import type Database from 'better-sqlite3';

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});

const getUser = vi.fn();
const getOrganizationMembershipList = vi.fn();
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  clerkClient: {
    users: {
      getUser: (...args: unknown[]) => getUser(...args),
      getOrganizationMembershipList: (...args: unknown[]) => getOrganizationMembershipList(...args),
    },
  },
}));

// The route module is imported once, so its limiters count every request in
// this file. /refresh allows 10 per 15 minutes; more tests than that would get
// 429 instead of the status under test.
vi.mock('express-rate-limit', () => ({
  default: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const SECRET = 'test-cli-secret';
// The real signer, kept before any test spies on it.
const jwtSign = jwt.sign.bind(jwt) as typeof jwt.sign;
const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const callableAuth = <T extends Record<string, unknown>>(value: T): T & (() => T) =>
  Object.assign(() => value, value);

function storeRefreshToken(opts: {
  token?: string;
  userId?: string;
  orgId?: string;
  role?: string | null;
  expiresAt?: string;
} = {}): string {
  const token = opts.token ?? crypto.randomBytes(32).toString('hex');
  testDb.prepare(`
    INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    sha256(token),
    opts.userId ?? 'user_1',
    opts.orgId ?? 'default',
    opts.role === undefined ? 'admin' : opts.role,
    opts.expiresAt ?? new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  );
  return token;
}

const tokenCount = (userId = 'user_1') =>
  (testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n;

async function makeApp(auth?: unknown) {
  const router = (await import('../cli-auth.routes.js')).default;
  const app = express();
  app.use(express.json());
  if (auth !== undefined) {
    app.use((req, _res, next) => {
      (req as unknown as { auth: unknown }).auth = auth;
      next();
    });
  }
  app.use('/api/cli/auth', router);
  return app;
}

const refresh = async (refresh_token: string) =>
  request(await makeApp()).post('/api/cli/auth/refresh').send({ refresh_token });

beforeEach(() => {
  testDb = createTestDatabase();
  process.env.CLI_AUTH_SECRET = SECRET;
  process.env.CORS_ORIGIN = 'https://console.example.test';
  getUser.mockReset();
  getUser.mockResolvedValue({ id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } });
  getOrganizationMembershipList.mockReset();
  getOrganizationMembershipList.mockResolvedValue({
    data: [{ organization: { id: 'org_1' } }],
    totalCount: 1,
  });
});

describe('CLI device authorization approval', () => {
  it('returns a verification URL without embedding the user code', async () => {
    const res = await request(await makeApp()).post('/api/cli/auth/device-code').send();

    expect(res.status).toBe(200);
    expect(res.body.data.verification_url).toBe('https://console.example.test/cli-auth');
    expect(res.body.data.user_code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(res.body.data.verification_url).not.toContain(res.body.data.user_code);
  });

  it('in Clerk mode, with CORS_ORIGIN unset, the address is the local default as before', async () => {
    delete process.env.CORS_ORIGIN;
    const res = await request(await makeApp()).post('/api/cli/auth/device-code').send();
    expect(res.status).toBe(200);
    expect(res.body.data.verification_url).toBe('http://localhost:5173/cli-auth');
  });

  it.each([
    ['CLI token', callableAuth({ userId: 'user_1' })],
    ['API key', callableAuth({ userId: 'apikey:key_1', apiKeyPermissions: new Set<string>() })],
    ['Clerk machine token', callableAuth({ tokenType: 'api_key', userId: 'user_1' })],
  ])('refuses verification by a %s principal', async (_name, auth) => {
    testDb.prepare(`
      INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at)
      VALUES (?, 'ABCD-2345', ?)
    `).run(sha256('device-code'), new Date(Date.now() + 5 * 60 * 1000).toISOString());

    const res = await request(await makeApp(auth))
      .post('/api/cli/auth/verify')
      .send({ user_code: 'ABCD-2345' });

    expect(res.status).toBe(403);
    const row = testDb.prepare('SELECT verified_at, user_id FROM cli_auth_codes WHERE user_code = ?')
      .get('ABCD-2345') as { verified_at: string | null; user_id: string | null };
    expect(row).toEqual({ verified_at: null, user_id: null });
  });

  it('allows a browser session to approve a manually entered code', async () => {
    testDb.prepare(`
      INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at)
      VALUES (?, 'ABCD-2345', ?)
    `).run(sha256('device-code'), new Date(Date.now() + 5 * 60 * 1000).toISOString());

    const auth = callableAuth({
      tokenType: 'session_token',
      userId: 'user_1',
      orgId: 'org_1',
      sessionClaims: { metadata: { role: 'operator' } },
    });
    const res = await request(await makeApp(auth))
      .post('/api/cli/auth/verify')
      .send({ user_code: 'ABCD-2345' });

    expect(res.status).toBe(200);
    expect(testDb.prepare('SELECT user_id, org_id, role FROM cli_auth_codes WHERE user_code = ?').get('ABCD-2345'))
      .toEqual({ user_id: 'user_1', org_id: 'org_1', role: 'operator' });
  });
});

describe('POST /api/cli/auth/refresh', () => {
  it('issues a new token pair for an active user', async () => {
    const res = await refresh(storeRefreshToken());
    expect(res.status).toBe(200);
    const payload = jwt.verify(res.body.data.access_token, SECRET) as { sub: string; role: string };
    expect(payload.sub).toBe('user_1');
    expect(payload.role).toBe('admin');
    expect(getUser).toHaveBeenCalledWith('user_1');
    expect(getOrganizationMembershipList).not.toHaveBeenCalled();
  });

  it('issues a new token pair when the stored organization membership is still active', async () => {
    const res = await refresh(storeRefreshToken({ orgId: 'org_1' }));
    expect(res.status).toBe(200);
    const payload = jwt.verify(res.body.data.access_token, SECRET) as { org_id: string };
    expect(payload.org_id).toBe('org_1');
    expect(getOrganizationMembershipList).toHaveBeenCalledWith({ userId: 'user_1', limit: 100, offset: 0 });
  });

  it('finds the stored organization membership on a later page', async () => {
    getOrganizationMembershipList
      .mockResolvedValueOnce({ data: [{ organization: { id: 'org_other' } }], totalCount: 2 })
      .mockResolvedValueOnce({ data: [{ organization: { id: 'org_1' } }], totalCount: 2 });
    const res = await refresh(storeRefreshToken({ orgId: 'org_1' }));
    expect(res.status).toBe(200);
    expect(getOrganizationMembershipList).toHaveBeenNthCalledWith(2, { userId: 'user_1', limit: 100, offset: 1 });
  });

  it('refuses a user removed from the stored organization and ends their CLI sessions', async () => {
    getOrganizationMembershipList.mockResolvedValue({
      data: [{ organization: { id: 'org_other' } }],
      totalCount: 1,
    });
    const res = await refresh(storeRefreshToken({ orgId: 'org_1' }));
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(tokenCount()).toBe(0);
  });

  it('fails closed when organization membership cannot be checked and keeps the session', async () => {
    getOrganizationMembershipList.mockRejectedValue(new Error('upstream'));
    const token = storeRefreshToken({ orgId: 'org_1' });
    const res = await refresh(token);
    expect(res.status).toBe(503);
    expect(res.body.data).toBeUndefined();
    expect(tokenCount()).toBe(1);
  });

  it('refuses a user who no longer exists, and drops their refresh tokens', async () => {
    getUser.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    const res = await refresh(storeRefreshToken());
    expect(res.status).toBe(401);
    expect(tokenCount()).toBe(0);
  });

  it('refuses a banned user, and drops their refresh tokens', async () => {
    getUser.mockResolvedValue({ id: 'user_1', banned: true, locked: false, publicMetadata: { role: 'admin' } });
    const res = await refresh(storeRefreshToken());
    expect(res.status).toBe(401);
    expect(tokenCount()).toBe(0);
  });

  it('refuses a locked user but keeps the session for when the lock ends', async () => {
    getUser.mockResolvedValue({ id: 'user_1', banned: false, locked: true, publicMetadata: { role: 'admin' } });
    const res = await refresh(storeRefreshToken());
    expect(res.status).toBe(401);
    expect(tokenCount()).toBe(1);
  });

  it('issues the role the user has now, not the one stored at sign-in', async () => {
    getUser.mockResolvedValue({ id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'analyst' } });
    const res = await refresh(storeRefreshToken({ role: 'admin' }));
    expect(res.status).toBe(200);
    expect((jwt.verify(res.body.data.access_token, SECRET) as { role: string }).role).toBe('analyst');
    // The rotated refresh token carries the current role too.
    const row = testDb.prepare('SELECT role FROM cli_refresh_tokens WHERE user_id = ?').get('user_1') as { role: string };
    expect(row.role).toBe('analyst');
  });

  it('issues no role when the user has none (or an unknown one)', async () => {
    getUser.mockResolvedValue({ id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'superuser' } });
    const res = await refresh(storeRefreshToken({ role: 'admin' }));
    expect(res.status).toBe(200);
    expect((jwt.verify(res.body.data.access_token, SECRET) as { role: string | null }).role).toBeNull();
  });

  it('fails closed with 503 when the user cannot be checked, keeping the session', async () => {
    getUser.mockRejectedValue(Object.assign(new Error('upstream'), { status: 500 }));
    const token = storeRefreshToken();
    const res = await refresh(token);
    expect(res.status).toBe(503);
    expect(res.body.data).toBeUndefined();
    expect(tokenCount()).toBe(1);

    // Once the check works again the same refresh token is still good.
    getUser.mockResolvedValue({ id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } });
    expect((await refresh(token)).status).toBe(200);
  });

  it('refuses a refresh token that expired a minute ago', async () => {
    const res = await refresh(storeRefreshToken({ expiresAt: new Date(Date.now() - 60 * 1000).toISOString() }));
    expect(res.status).toBe(401);
    expect(getUser).not.toHaveBeenCalled();
  });
});

describe('POST /api/cli/auth/logout', () => {
  const logout = async (body: unknown) =>
    request(await makeApp()).post('/api/cli/auth/logout').send(body as object);

  it('deletes the sign-in, after which a refresh with that token answers 401', async () => {
    const token = storeRefreshToken();
    const res = await logout({ refresh_token: token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(tokenCount()).toBe(0);

    const later = await refresh(token);
    expect(later.status).toBe(401);
    expect(later.body.data).toBeUndefined();
  });

  it('answers the same 200 for an unknown token and changes nothing', async () => {
    storeRefreshToken();
    const before = testDb.prepare('SELECT * FROM cli_refresh_tokens').all();
    const res = await logout({ refresh_token: 'not-a-stored-token' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(testDb.prepare('SELECT * FROM cli_refresh_tokens').all()).toEqual(before);
  });

  it('leaves another sign-in of the same user untouched', async () => {
    const here = storeRefreshToken();
    const elsewhere = storeRefreshToken();
    expect((await logout({ refresh_token: here })).status).toBe(200);
    expect(tokenCount()).toBe(1);
    expect(testDb.prepare('SELECT token_hash FROM cli_refresh_tokens').get())
      .toEqual({ token_hash: sha256(elsewhere) });
    expect((await refresh(elsewhere)).status).toBe(200);
  });

  it('does not end every CLI sign-in of the user', async () => {
    await logout({ refresh_token: storeRefreshToken() });
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM cli_session_revocations').get()).toEqual({ n: 0 });
  });

  it('answers 400 to a body without the field, as /refresh does', async () => {
    const token = storeRefreshToken();
    const res = await logout({});
    const ref = await request(await makeApp()).post('/api/cli/auth/refresh').send({});
    expect(res.status).toBe(400);
    expect(res.body).toEqual(ref.body);
    expect(tokenCount()).toBe(1);
    expect(token).toBeTruthy();
  });

  it('needs no Authorization header and asks no identity directory', async () => {
    const token = storeRefreshToken();
    const router = (await import('../cli-auth.routes.js')).default;
    const app = express();
    app.use(express.json());
    let authorization: string | undefined = 'not seen';
    app.use((req, _res, next) => { authorization = req.headers.authorization; next(); });
    app.use('/api/cli/auth', router);
    const res = await request(app).post('/api/cli/auth/logout').send({ refresh_token: token });
    expect(res.status).toBe(200);
    expect(authorization).toBeUndefined();
    expect(getUser).not.toHaveBeenCalled();
    expect(tokenCount()).toBe(0);
  });
});

function storeVerifiedCode(opts: {
  deviceCode?: string;
  userId?: string;
  orgId?: string;
  role?: string | null;
} = {}): string {
  const deviceCode = opts.deviceCode ?? crypto.randomBytes(32).toString('hex');
  testDb.prepare(`
    INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at, verified_at, user_id, org_id, role)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    sha256(deviceCode),
    `CODE-${crypto.randomBytes(3).toString('hex')}`,
    new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    new Date().toISOString(),
    opts.userId ?? 'user_1',
    opts.orgId ?? 'default',
    opts.role === undefined ? 'admin' : opts.role,
  );
  return deviceCode;
}

const codeCount = (userId = 'user_1') =>
  (testDb.prepare('SELECT COUNT(*) AS n FROM cli_auth_codes WHERE user_id = ?').get(userId) as { n: number }).n;

const poll = async (device_code: string) =>
  request(await makeApp()).post('/api/cli/auth/poll').send({ device_code });

describe('POST /api/cli/auth/poll (a verified device code)', () => {
  it('issues tokens for an active user', async () => {
    const res = await poll(storeVerifiedCode());
    expect(res.status).toBe(200);
    expect((jwt.verify(res.body.data.access_token, SECRET) as { role: string }).role).toBe('admin');
    expect(res.body.data.role).toBe('admin');
    expect(tokenCount()).toBe(1);
    expect(getOrganizationMembershipList).not.toHaveBeenCalled();
  });

  it('issues tokens when the approved organization membership is still active', async () => {
    const res = await poll(storeVerifiedCode({ orgId: 'org_1' }));
    expect(res.status).toBe(200);
    expect((jwt.verify(res.body.data.access_token, SECRET) as { org_id: string }).org_id).toBe('org_1');
    expect(getOrganizationMembershipList).toHaveBeenCalledWith({ userId: 'user_1', limit: 100, offset: 0 });
  });

  it('refuses a code after its user is removed from the approved organization', async () => {
    getOrganizationMembershipList.mockResolvedValue({ data: [], totalCount: 0 });
    const res = await poll(storeVerifiedCode({ orgId: 'org_1' }));
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(tokenCount()).toBe(0);
    expect(codeCount()).toBe(0);
  });

  it('fails closed when poll cannot check organization membership and keeps the code', async () => {
    getOrganizationMembershipList.mockRejectedValue(new Error('upstream'));
    const code = storeVerifiedCode({ orgId: 'org_1' });
    const res = await poll(code);
    expect(res.status).toBe(503);
    expect(res.body.data).toBeUndefined();
    expect(tokenCount()).toBe(0);
    expect(codeCount()).toBe(1);
  });

  it('issues the role the user has now, not the one stored when the code was approved', async () => {
    getUser.mockResolvedValue({ id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'analyst' } });
    const res = await poll(storeVerifiedCode({ role: 'admin' }));
    expect(res.status).toBe(200);
    expect((jwt.verify(res.body.data.access_token, SECRET) as { role: string }).role).toBe('analyst');
    expect(res.body.data.role).toBe('analyst');
    const row = testDb.prepare('SELECT role FROM cli_refresh_tokens WHERE user_id = ?').get('user_1') as { role: string };
    expect(row.role).toBe('analyst');
  });

  it('refuses a user who no longer exists: no tokens, code gone', async () => {
    getUser.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    const res = await poll(storeVerifiedCode());
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(tokenCount()).toBe(0);
    expect(codeCount()).toBe(0);
  });

  it('refuses a banned user: no tokens, code gone', async () => {
    getUser.mockResolvedValue({ id: 'user_1', banned: true, locked: false, publicMetadata: { role: 'admin' } });
    const res = await poll(storeVerifiedCode());
    expect(res.status).toBe(401);
    expect(tokenCount()).toBe(0);
    expect(codeCount()).toBe(0);
  });

  it('refuses a locked user', async () => {
    getUser.mockResolvedValue({ id: 'user_1', banned: false, locked: true, publicMetadata: { role: 'admin' } });
    const res = await poll(storeVerifiedCode());
    expect(res.status).toBe(401);
    expect(tokenCount()).toBe(0);
  });

  it('fails closed with 503 when the user cannot be checked, keeping the code', async () => {
    getUser.mockRejectedValue(Object.assign(new Error('upstream'), { status: 500 }));
    const code = storeVerifiedCode();
    const res = await poll(code);
    expect(res.status).toBe(503);
    expect(tokenCount()).toBe(0);
    expect(codeCount()).toBe(1);
  });

  it('still answers 202 for a code nobody approved yet, without asking Clerk', async () => {
    const deviceCode = crypto.randomBytes(32).toString('hex');
    testDb.prepare(`
      INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at) VALUES (?, 'PEND-CODE', ?)
    `).run(sha256(deviceCode), new Date(Date.now() + 5 * 60 * 1000).toISOString());
    const res = await poll(deviceCode);
    expect(res.status).toBe(202);
    expect(getUser).not.toHaveBeenCalled();
  });

  it('gives tokens to only one of two polls that arrive together', async () => {
    // Both polls read the code, then wait on Clerk at the same time.
    let release!: () => void;
    const bothWaiting = new Promise<void>((resolve) => { release = resolve; });
    let waiting = 0;
    getUser.mockImplementation(async () => {
      if (++waiting === 2) release();
      await bothWaiting;
      return { id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } };
    });

    const app = await makeApp();
    const deviceCode = storeVerifiedCode();
    const send = () => request(app).post('/api/cli/auth/poll').send({ device_code: deviceCode });
    const results = await Promise.all([send(), send()]);

    expect(getUser).toHaveBeenCalledTimes(2);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    const loser = results.find((r) => r.status !== 200)!;
    expect(loser.body.data).toBeUndefined();
    expect(tokenCount()).toBe(1);
    expect(codeCount()).toBe(0);
  });

  it('issues nothing when the code is withdrawn while the user is being checked', async () => {
    // What ending a user's CLI sessions does, landing mid-check.
    getUser.mockImplementation(async () => {
      testDb.prepare('DELETE FROM cli_auth_codes WHERE user_id = ?').run('user_1');
      return { id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } };
    });
    const res = await poll(storeVerifiedCode());
    expect(res.status).toBe(404);
    expect(res.body.data).toBeUndefined();
    expect(tokenCount()).toBe(0);
  });
});

// An app that keeps the request it is serving, so a test can drop the
// client's connection while the user is being checked.
async function appKeepingRequest(): Promise<{ app: express.Express; current: () => express.Request }> {
  const router = (await import('../cli-auth.routes.js')).default;
  let last: express.Request | undefined;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { last = req; next(); });
  app.use('/api/cli/auth', router);
  return { app, current: () => last! };
}

// Lets the server finish the request it was serving once the client is gone.
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 20); });

describe('a client that leaves while the user is being checked keeps its sign-in (both modes: the routes are shared)', () => {
  const activeUser = { id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } };

  it('/refresh (Clerk mode, same route in OIDC mode): the old refresh token is not spent and still works once', async () => {
    const { app, current } = await appKeepingRequest();
    getUser.mockImplementationOnce(async () => {
      current().socket.destroy();
      return activeUser;
    });
    const token = storeRefreshToken();
    await expect(request(app).post('/api/cli/auth/refresh').send({ refresh_token: token })).rejects.toThrow();
    await settle();
    expect(tokenCount()).toBe(1);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens WHERE token_hash = ?').get(sha256(token))).toEqual({ n: 1 });

    const again = await refresh(token);
    expect(again.status).toBe(200);
    expect(again.body.data.refresh_token).toEqual(expect.any(String));
    expect((await refresh(token)).status).toBe(401);
  });

  it('/poll (Clerk mode, same route in OIDC mode): the approved code is not taken and can still be collected', async () => {
    const { app, current } = await appKeepingRequest();
    getUser.mockImplementationOnce(async () => {
      current().socket.destroy();
      return activeUser;
    });
    const deviceCode = storeVerifiedCode();
    await expect(request(app).post('/api/cli/auth/poll').send({ device_code: deviceCode })).rejects.toThrow();
    await settle();
    expect(codeCount()).toBe(1);
    expect(tokenCount()).toBe(0);

    const res = await poll(deviceCode);
    expect(res.status).toBe(200);
    expect(res.body.data.access_token).toEqual(expect.any(String));
    expect(codeCount()).toBe(0);
    expect(tokenCount()).toBe(1);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T12:00:00.000Z');

const rowsFor = (userId = 'user_1') =>
  testDb.prepare('SELECT * FROM cli_refresh_tokens WHERE user_id = ?').all(userId) as {
    token_hash: string;
    expires_at: string;
    session_expires_at: string | null;
  }[];

describe('a CLI sign-in lasts 7 days, and each refresh token is used once', () => {
  beforeEach(() => {
    // Only Date: supertest and Express need real timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('two refreshes of one token at once: one succeeds, the other gets 401', async () => {
    // Both refreshes read the row, then wait on the user check at the same time.
    let release!: () => void;
    const bothWaiting = new Promise<void>((resolve) => { release = resolve; });
    let waiting = 0;
    getUser.mockImplementation(async () => {
      if (++waiting === 2) release();
      await bothWaiting;
      return { id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } };
    });

    const token = storeRefreshToken();
    const [a, b] = await Promise.all([refresh(token), refresh(token)]);

    expect(getUser).toHaveBeenCalledTimes(2);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
    const loser = [a, b].find((r) => r.status === 401)!;
    expect(loser.body.data).toBeUndefined();
    const winner = [a, b].find((r) => r.status === 200)!;
    expect(rowsFor('user_1')).toHaveLength(1);
    expect(rowsFor('user_1')[0].token_hash).toBe(sha256(winner.body.data.refresh_token));
  });

  it('issues nothing when the sessions are ended while the user is being checked', async () => {
    const { revokeCliSessions } = await import('../../services/cliSessions.js');
    getUser.mockImplementation(async () => {
      revokeCliSessions('user_1');
      return { id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } };
    });
    const res = await refresh(storeRefreshToken());
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(rowsFor('user_1')).toHaveLength(0);
  });

  it('a refresh keeps the end of the sign-in where the approval put it', async () => {
    const first = await poll(storeVerifiedCode()); // at T0
    expect(first.status).toBe(200);
    expect(first.body.data.session_expires_at).toBe(new Date(T0 + 7 * DAY).toISOString());
    // The access token still lives one hour.
    expect(first.body.data.expires_at).toBe(new Date(T0 + 60 * 60 * 1000).toISOString());
    expect(rowsFor('user_1')).toEqual([expect.objectContaining({
      expires_at: first.body.data.session_expires_at,
      session_expires_at: first.body.data.session_expires_at,
    })]);

    vi.setSystemTime(T0 + 3 * DAY);
    const second = await refresh(first.body.data.refresh_token);
    expect(second.status).toBe(200);
    expect(second.body.data.session_expires_at).toBe(first.body.data.session_expires_at);
    expect(second.body.data.expires_at).toBe(new Date(T0 + 3 * DAY + 60 * 60 * 1000).toISOString());
    expect(rowsFor('user_1')).toEqual([expect.objectContaining({
      token_hash: sha256(second.body.data.refresh_token),
      expires_at: first.body.data.session_expires_at,
      session_expires_at: first.body.data.session_expires_at,
    })]);
  });

  it('refuses a refresh after 7 days and removes the row', async () => {
    const first = await poll(storeVerifiedCode()); // at T0
    vi.setSystemTime(T0 + 6 * DAY);
    const second = await refresh(first.body.data.refresh_token);
    expect(second.status).toBe(200);
    getUser.mockClear();

    vi.setSystemTime(T0 + 7 * DAY + 1000);
    const third = await refresh(second.body.data.refresh_token);
    expect(third.status).toBe(401);
    expect(third.body.data).toBeUndefined();
    expect(getUser).not.toHaveBeenCalled();
    expect(rowsFor('user_1')).toHaveLength(0);
  });

  it('a row written before this change ends 7 days after it was created', async () => {
    // created_at has no zone and is UTC. Read as local time it would be off by
    // the machine's offset, which a UTC machine (CI) would not show: run this
    // test in a zone that is not UTC.
    const savedTz = process.env.TZ;
    process.env.TZ = 'America/Santo_Domingo';
    try {
      expect(new Date('2026-01-01 00:00:00').getTimezoneOffset()).not.toBe(0);
      await oldRowEndsSevenDaysAfterCreation();
    } finally {
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });

  async function oldRowEndsSevenDaysAfterCreation() {
    // Written by the previous release: no session_expires_at, a one-hour
    // expires_at, and created_at in SQLite's own form (UTC, no zone).
    const insertOld = (token: string, createdAt: string) => testDb.prepare(`
      INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at, created_at)
      VALUES (?, 'user_1', 'default', 'admin', ?, ?)
    `).run(sha256(token), new Date(T0 + 30 * 60 * 1000).toISOString(), createdAt);

    insertOld('old-token', '2026-12-01 11:30:00');
    const res = await refresh('old-token');
    expect(res.status).toBe(200);
    expect(res.body.data.session_expires_at).toBe('2026-12-08T11:30:00.000Z');
    expect(rowsFor('user_1')).toEqual([expect.objectContaining({
      expires_at: '2026-12-08T11:30:00.000Z',
      session_expires_at: '2026-12-08T11:30:00.000Z',
    })]);

    // One created more than 7 days ago has ended, whatever its expires_at says.
    testDb.prepare('DELETE FROM cli_refresh_tokens').run();
    insertOld('older-token', '2026-11-24 11:59:59');
    const late = await refresh('older-token');
    expect(late.status).toBe(401);
    expect(rowsFor('user_1')).toHaveLength(0);
  }

  it('the last access token of a sign-in ends with the sign-in', async () => {
    const first = await poll(storeVerifiedCode()); // at T0
    const end = T0 + 7 * DAY;
    vi.setSystemTime(end - 30 * 60 * 1000);
    const res = await refresh(first.body.data.refresh_token);
    expect(res.status).toBe(200);
    const payload = jwt.verify(res.body.data.access_token, SECRET) as { exp: number };
    expect(payload.exp * 1000).toBe(end);
    expect(res.body.data.expires_at).toBe(res.body.data.session_expires_at);
    expect(res.body.data.expires_at).toBe(new Date(end).toISOString());
  });

  it('a refresh two hours before the end still gets a full one-hour token', async () => {
    const first = await poll(storeVerifiedCode()); // at T0
    const now = T0 + 7 * DAY - 2 * 60 * 60 * 1000;
    vi.setSystemTime(now);
    const res = await refresh(first.body.data.refresh_token);
    expect(res.status).toBe(200);
    const payload = jwt.verify(res.body.data.access_token, SECRET) as { exp: number; iat: number };
    expect(payload.exp - payload.iat).toBe(60 * 60);
    expect(payload.exp * 1000).toBe(now + 60 * 60 * 1000);
    expect(res.body.data.expires_at).toBe(new Date(now + 60 * 60 * 1000).toISOString());
  });

  it('refuses a refresh whose sign-in ends while the user is being checked: row gone, nothing inserted', async () => {
    const first = await poll(storeVerifiedCode()); // at T0
    const end = T0 + 7 * DAY;
    vi.setSystemTime(end - 30 * 60 * 1000);
    getUser.mockImplementation(async () => {
      vi.setSystemTime(end + 1000);
      return { id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } };
    });
    const res = await refresh(first.body.data.refresh_token);
    expect(getUser).toHaveBeenCalled();
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(rowsFor('user_1')).toHaveLength(0);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens').get()).toEqual({ n: 0 });
  });

  it('signs the refreshed access token before the old row is swapped', async () => {
    const token = storeRefreshToken();
    const sign = vi.spyOn(jwt, 'sign');
    const oldRowAtSign: number[] = [];
    sign.mockImplementation(((...args: Parameters<typeof jwt.sign>) => {
      oldRowAtSign.push(rowsFor('user_1').filter((r) => r.token_hash === sha256(token)).length);
      return jwtSign(...args);
    }) as typeof jwt.sign);
    try {
      const res = await refresh(token);
      expect(res.status).toBe(200);
      expect(oldRowAtSign).toEqual([1]);
      expect(jwt.verify(res.body.data.access_token, SECRET)).toMatchObject({ sub: 'user_1' });
    } finally {
      sign.mockRestore();
    }
  });

  it('signs the access token of a poll before the code is taken', async () => {
    const code = storeVerifiedCode();
    const sign = vi.spyOn(jwt, 'sign');
    const codeAtSign: number[] = [];
    sign.mockImplementation(((...args: Parameters<typeof jwt.sign>) => {
      codeAtSign.push(codeCount());
      return jwtSign(...args);
    }) as typeof jwt.sign);
    try {
      const res = await poll(code);
      expect(res.status).toBe(200);
      expect(codeAtSign).toEqual([1]);
      expect(jwt.verify(res.body.data.access_token, SECRET)).toMatchObject({ sub: 'user_1' });
    } finally {
      sign.mockRestore();
    }
  });

  it('a swap that fails after signing returns no token', async () => {
    // Another refresh takes the row between the identity check and the swap.
    const token = storeRefreshToken();
    getUser.mockImplementation(async () => {
      testDb.prepare('DELETE FROM cli_refresh_tokens WHERE token_hash = ?').run(sha256(token));
      return { id: 'user_1', banned: false, locked: false, publicMetadata: { role: 'admin' } };
    });
    const res = await refresh(token);
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/eyJ/);
    expect(rowsFor('user_1')).toHaveLength(0);
  });

  it('refuses a refresh that would leave a token of less than a second, and removes the row', async () => {
    const first = await poll(storeVerifiedCode()); // at T0
    getUser.mockClear();
    vi.setSystemTime(T0 + 7 * DAY - 500);
    const res = await refresh(first.body.data.refresh_token);
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(getUser).not.toHaveBeenCalled();
    expect(rowsFor('user_1')).toHaveLength(0);
  });

  describe('a stored time that cannot be read ends the sign-in', () => {
    const insertRow = (token: string, cols: { expires_at: string; session_expires_at: string | null; created_at: string }) =>
      testDb.prepare(`
        INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at, session_expires_at, created_at)
        VALUES (?, 'user_1', 'default', 'admin', ?, ?, ?)
      `).run(sha256(token), cols.expires_at, cols.session_expires_at, cols.created_at);
    const later = () => new Date(T0 + DAY).toISOString();

    it('an unreadable session_expires_at', async () => {
      insertRow('t', { expires_at: later(), session_expires_at: 'not a time', created_at: '2026-12-01 11:00:00' });
      const res = await refresh('t');
      expect(res.status).toBe(401);
      expect(rowsFor('user_1')).toHaveLength(0);
    });

    it('no session_expires_at and an unreadable created_at', async () => {
      insertRow('t', { expires_at: later(), session_expires_at: null, created_at: 'not a time' });
      const res = await refresh('t');
      expect(res.status).toBe(401);
      expect(rowsFor('user_1')).toHaveLength(0);
    });

    it('an unreadable expires_at', async () => {
      insertRow('t', { expires_at: 'not a time', session_expires_at: later(), created_at: '2026-12-01 11:00:00' });
      const res = await refresh('t');
      expect(res.status).toBe(401);
      expect(rowsFor('user_1')).toHaveLength(0);
    });
  });
});
