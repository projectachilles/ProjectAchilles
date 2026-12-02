import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});

// In OIDC mode the token's user is checked with the provider; each test says what that check answers.
const ensureValidated = vi.hoisted(() => vi.fn());
vi.mock('../../services/auth/revalidation.js', () => ({ ensureValidated }));

const { acceptCliAuth } = await import('../cliAuth.middleware.js');
const { getUserOrgId, getUserDisplayName } = await import('../clerk.middleware.js');
const { revokeCliSessions } = await import('../../services/cliSessions.js');
const { loadAuthConfig } = await import('../../services/auth/authConfig.js');

const CLERK = { mode: 'clerk' } as const;
const OIDC = loadAuthConfig({
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', CORS_ORIGIN: 'https://achilles.example.org',
  ENCRYPTION_SECRET: 'x'.repeat(32),
}) as OidcConfig;

beforeEach(() => {
  testDb = createTestDatabase();
  ensureValidated.mockReset();
});

const SECRET = 'test-cli-secret';
// With AGENT_SERVER_URL unset, the deployment's audience is the local default.
const AUDIENCE = 'http://localhost:3000';
const cliToken = (org_id: string | null) =>
  jwt.sign({ sub: 'user_1', org_id, role: 'admin', type: 'cli' }, SECRET, { algorithm: 'HS256', issuer: 'projectachilles', audience: AUDIENCE });
const authOf = (req: Request) => (req.auth as unknown as () => Record<string, unknown>)();

function run(req: Partial<Request>): { next: ReturnType<typeof vi.fn>; req: Request } {
  const reqAny = req as Request;
  const next = vi.fn();
  acceptCliAuth(CLERK)(reqAny, {} as Response, next as unknown as NextFunction);
  return { next, req: reqAny };
}

describe('acceptCliAuth()', () => {
  it('short-circuits (calls next) when Clerk already populated req.auth with a userId', () => {
    const { next, req } = run({
      headers: {},
      // legacy property form — same data shape Clerk synthesises
      auth: { userId: 'user_clerk' },
    } as unknown as Partial<Request>);
    expect(next).toHaveBeenCalledOnce();
    // Must NOT have replaced the existing auth with a synthetic CLI function.
    expect(req.auth).toEqual({ userId: 'user_clerk' });
  });

  it('regression: does NOT propagate when req.auth() throws (Clerk parse error on malformed JWT)', () => {
    // Pre-refactor this 500'd: the unguarded `(req as any).auth()` call
    // surfaced Clerk's `Unexpected end of data` parse error to the client.
    const throwingAuth = () => {
      throw new Error('Unexpected end of data');
    };
    const { next } = run({
      headers: { authorization: 'Bearer abc.def.ghi' },
      auth: throwingAuth,
    } as unknown as Partial<Request>);
    expect(next).toHaveBeenCalledOnce();
    // No error passed to next — downstream Clerk requireAuth() will 401 cleanly.
    expect(next.mock.calls[0]).toEqual([]);
  });

  it('falls through (calls next) with no auth attached when there is no Bearer token', () => {
    const { next, req } = run({ headers: {} } as Partial<Request>);
    expect(next).toHaveBeenCalledOnce();
    expect(req.auth).toBeUndefined();
  });

  describe('the organization of a CLI token', () => {
    beforeAll(() => {
      process.env.CLI_AUTH_SECRET = SECRET;
    });

    // The device flow stores 'default' for a user without an organization. That
    // caller must look exactly like the same user's browser session (no org),
    // or #708 scopes it to an organization literally named "default".
    it.each(['default', null])('a token for a user without an organization (org_id %s) carries no org', (orgId) => {
      const { req } = run({ headers: { authorization: `Bearer ${cliToken(orgId)}` } } as Partial<Request>);
      expect(authOf(req).userId).toBe('user_1');
      expect(getUserOrgId(authOf(req))).toBeUndefined();
      expect(getUserOrgId(req.auth)).toBeUndefined();
    });

    it("a token for a user in an organization carries that organization", () => {
      const { req } = run({ headers: { authorization: `Bearer ${cliToken('org_abc')}` } } as Partial<Request>);
      expect(getUserOrgId(authOf(req))).toBe('org_abc');
    });
  });

  describe('a revoked CLI session', () => {
    beforeAll(() => {
      process.env.CLI_AUTH_SECRET = SECRET;
    });
    const tokenIssuedAt = (iat: number) =>
      jwt.sign({ sub: 'user_1', org_id: 'default', role: 'admin', type: 'cli', iat }, SECRET, { algorithm: 'HS256', issuer: 'projectachilles', audience: AUDIENCE });
    const nowSeconds = () => Math.floor(Date.now() / 1000);

    it('a token issued before the user\'s sessions were revoked attaches no auth', () => {
      const token = tokenIssuedAt(nowSeconds() - 60);
      revokeCliSessions('user_1');
      const { next, req } = run({ headers: { authorization: `Bearer ${token}` } } as Partial<Request>);
      expect(next).toHaveBeenCalledOnce();
      expect(req.auth).toBeUndefined();
    });

    it('a token issued after the revocation works', () => {
      revokeCliSessions('user_1');
      const { req } = run({ headers: { authorization: `Bearer ${tokenIssuedAt(nowSeconds() + 5)}` } } as Partial<Request>);
      expect(authOf(req).userId).toBe('user_1');
    });

    it('another user\'s revocation does not affect the token', () => {
      revokeCliSessions('user_2');
      const { req } = run({ headers: { authorization: `Bearer ${tokenIssuedAt(nowSeconds() - 60)}` } } as Partial<Request>);
      expect(authOf(req).userId).toBe('user_1');
    });

    it('attaches no auth when the revocation list cannot be read', () => {
      const token = tokenIssuedAt(nowSeconds() - 60);
      testDb.close();
      const { next, req } = run({ headers: { authorization: `Bearer ${token}` } } as Partial<Request>);
      expect(next).toHaveBeenCalledOnce();
      expect(req.auth).toBeUndefined();
    });
  });

  describe('the deployment a CLI token is for', () => {
    const saved = process.env.AGENT_SERVER_URL;
    beforeAll(() => {
      process.env.CLI_AUTH_SECRET = SECRET;
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.AGENT_SERVER_URL;
      else process.env.AGENT_SERVER_URL = saved;
    });
    const tokenFor = (audience?: string) =>
      jwt.sign({ sub: 'user_1', org_id: 'org_abc', role: 'admin', type: 'cli' }, SECRET, {
        algorithm: 'HS256', issuer: 'projectachilles', ...(audience ? { audience } : {}),
      });
    const attempt = (token: string) => run({ headers: { authorization: `Bearer ${token}` } } as Partial<Request>);

    it("accepts a token issued for this deployment's URL", () => {
      process.env.AGENT_SERVER_URL = 'https://one.example.test';
      const { req } = attempt(tokenFor('https://one.example.test'));
      expect(authOf(req).userId).toBe('user_1');
    });

    it('refuses a token another deployment issued with the same secret', () => {
      process.env.AGENT_SERVER_URL = 'https://one.example.test';
      const { next, req } = attempt(tokenFor('https://two.example.test'));
      expect(next).toHaveBeenCalledOnce();
      expect(req.auth).toBeUndefined();
    });

    it('refuses a token that names no deployment at all', () => {
      const { next, req } = attempt(tokenFor());
      expect(next).toHaveBeenCalledOnce();
      expect(req.auth).toBeUndefined();
    });
  });
});

describe('the user id of a CLI token must be of the sign-in mode', () => {
  beforeAll(() => {
    process.env.CLI_AUTH_SECRET = SECRET;
  });
  const tokenFor = (sub: string) =>
    jwt.sign({ sub, org_id: 'default', role: 'admin', type: 'cli' }, SECRET, { algorithm: 'HS256', issuer: 'projectachilles', audience: AUDIENCE });

  it('in Clerk mode, a token for an ou_ user is no principal', () => {
    const { next, req } = run({ headers: { authorization: `Bearer ${tokenFor('ou_1')}` } } as Partial<Request>);
    expect(next).toHaveBeenCalledOnce();
    expect(req.auth).toBeUndefined();
  });

  it('in OIDC mode, a token for a user_ user is no principal, and the provider is not asked', async () => {
    const { next, req, res } = await runOidc(`Bearer ${tokenFor('user_1')}`);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
    expect(req.auth).toBeUndefined();
    expect(res.locals).toEqual({});
    expect(ensureValidated).not.toHaveBeenCalled();
  });

  it('in OIDC mode, a token whose user id only contains ou_ is no principal', async () => {
    const { req } = await runOidc(`Bearer ${tokenFor('user_ou_1')}`);
    expect(req.auth).toBeUndefined();
    expect(ensureValidated).not.toHaveBeenCalled();
  });
});

// The OIDC mode runner: an async handler, a response with locals.
async function runOidc(authorization: string | undefined, auth?: unknown, config = OIDC) {
  const req = { headers: authorization ? { authorization } : {}, ...(auth ? { auth } : {}) } as unknown as Request;
  const res = { locals: {} } as unknown as Response;
  const next = vi.fn();
  await acceptCliAuth(config)(req, res, next as unknown as NextFunction);
  return { next, req, res };
}

const userRow = (over: Record<string, unknown> = {}) => ({
  id: 'ou_1', issuer: 'https://login.example.org/t/v2.0', subject: 's1', name: 'Ana', email: 'ana@example.org',
  role: 'analyst', active: true, validatedAt: '2026-12-01T10:00:00.000Z', firstSeenAt: '2026-12-01T10:00:00.000Z',
  lastSeenAt: '2026-12-01T10:00:00.000Z', hasRefreshToken: true, refreshClaimAt: null, refreshFailedAt: null, ...over,
});

describe('acceptCliAuth() in OIDC mode', () => {
  beforeAll(() => {
    process.env.CLI_AUTH_SECRET = SECRET;
  });
  const oidcToken = (org_id: string | null = 'default', role = 'admin') =>
    jwt.sign({ sub: 'ou_1', org_id, role, type: 'cli' }, SECRET, { algorithm: 'HS256', issuer: 'projectachilles', audience: AUDIENCE });

  it("checks the token's user with the provider and acts with the role, name and email of their row", async () => {
    ensureValidated.mockResolvedValue({ ok: true, user: userRow() });
    const { next, req, res } = await runOidc(`Bearer ${oidcToken()}`);
    expect(ensureValidated).toHaveBeenCalledExactlyOnceWith('ou_1');
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
    // The row's role, not the token's; no session flag: a CLI token is not a browser session.
    expect(authOf(req)).toEqual({
      userId: 'ou_1',
      orgId: undefined,
      sessionClaims: { org_id: undefined, metadata: { role: 'analyst' }, name: 'Ana', email: 'ana@example.org' },
    });
    expect((req.auth as unknown as Record<string, unknown>).userId).toBe('ou_1');
    expect(getUserDisplayName(authOf(req))).toBe('Ana');
    expect(res.locals).toEqual({});
  });

  it("takes the install's configured organization, never the token's, as a cookie session does", async () => {
    ensureValidated.mockResolvedValue({ ok: true, user: userRow() });
    const { req } = await runOidc(`Bearer ${oidcToken('org_abc')}`, undefined, { ...OIDC, orgId: 'org_install' });
    expect(getUserOrgId(authOf(req))).toBe('org_install');
    expect(authOf(req)).toMatchObject({ orgId: 'org_install', sessionClaims: { org_id: 'org_install' } });
    expect(getUserOrgId(req.auth)).toBe('org_install');
  });

  it('carries no organization when the install has none configured, whatever the token says', async () => {
    ensureValidated.mockResolvedValue({ ok: true, user: userRow() });
    const { req } = await runOidc(`Bearer ${oidcToken('org_abc')}`);
    expect(getUserOrgId(authOf(req))).toBeUndefined();
    expect(authOf(req)).toMatchObject({ orgId: undefined, sessionClaims: { org_id: undefined } });
  });

  it('leaves out a name or email the row does not have', async () => {
    ensureValidated.mockResolvedValue({ ok: true, user: userRow({ name: '', email: 'ana@example.org' }) });
    const first = await runOidc(`Bearer ${oidcToken()}`);
    expect(authOf(first.req).sessionClaims).toEqual({ org_id: undefined, metadata: { role: 'analyst' }, email: 'ana@example.org' });
    expect(getUserDisplayName(authOf(first.req))).toBe('ana@example.org');
    ensureValidated.mockResolvedValue({ ok: true, user: userRow({ name: '', email: '' }) });
    const second = await runOidc(`Bearer ${oidcToken()}`);
    expect(authOf(second.req).sessionClaims).toEqual({ org_id: undefined, metadata: { role: 'analyst' } });
  });

  it.each(['unknown', 'inactive', 'expired'])('a user the provider no longer vouches for (%s) is no principal, with no flag', async (reason) => {
    ensureValidated.mockResolvedValue({ ok: false, reason });
    const { next, req, res } = await runOidc(`Bearer ${oidcToken()}`);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
    expect(req.auth).toBeUndefined();
    expect(res.locals).toEqual({});
  });

  it('a provider that cannot be asked past the grace period: no principal, the 503 flag and the user for the rate limiter', async () => {
    ensureValidated.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const { next, req, res } = await runOidc(`Bearer ${oidcToken()}`);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
    expect(req.auth).toBeUndefined();
    // Never oidcUnverified: that one makes the CSRF guard apply, and a CLI request is a bearer request.
    expect(res.locals).toEqual({ authUnavailable: true, cliUnverified: { userId: 'ou_1' } });
  });

  it('a check that throws is answered as an unreachable provider, and the log has no token', async () => {
    const token = oidcToken();
    ensureValidated.mockRejectedValue(new Error(`database is locked near ${token}`));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { next, req, res } = await runOidc(`Bearer ${token}`);
      expect(next).toHaveBeenCalledOnce();
      expect(next).toHaveBeenCalledWith();
      expect(req.auth).toBeUndefined();
      expect(res.locals).toEqual({ authUnavailable: true, cliUnverified: { userId: 'ou_1' } });
      const logged = error.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toContain('ou_1');
      expect(logged).not.toContain(token);
      expect(logged).not.toContain(token.split('.')[2]);
    } finally {
      error.mockRestore();
    }
  });

  it('skips the check when a cookie session already set the principal', async () => {
    const session = Object.assign(() => ({ userId: 'ou_2' }), { userId: 'ou_2' });
    const { next, req, res } = await runOidc(`Bearer ${oidcToken()}`, session);
    expect(next).toHaveBeenCalledOnce();
    expect(req.auth).toBe(session);
    expect(res.locals).toEqual({});
    expect(ensureValidated).not.toHaveBeenCalled();
  });

  it('does not ask the provider about a token that does not verify', async () => {
    const forged = jwt.sign({ sub: 'ou_1', org_id: 'default', role: 'admin', type: 'cli' }, 'another-secret', {
      algorithm: 'HS256', issuer: 'projectachilles', audience: AUDIENCE,
    });
    const { req, res } = await runOidc(`Bearer ${forged}`);
    expect(req.auth).toBeUndefined();
    expect(res.locals).toEqual({});
    expect(ensureValidated).not.toHaveBeenCalled();
  });

  it('a revoked token is no principal, and the provider is not asked', async () => {
    const token = jwt.sign({ sub: 'ou_1', org_id: 'default', role: 'admin', type: 'cli', iat: Math.floor(Date.now() / 1000) - 60 },
      SECRET, { algorithm: 'HS256', issuer: 'projectachilles', audience: AUDIENCE });
    revokeCliSessions('ou_1');
    const { req } = await runOidc(`Bearer ${token}`);
    expect(req.auth).toBeUndefined();
    expect(ensureValidated).not.toHaveBeenCalled();
  });
});
