// The other suites mock @clerk/express, so they cannot see the SDK change the
// shape of req.auth. This one runs the real SDK: a session token signed here
// and verified with CLERK_JWT_KEY, so nothing goes over the network.
import { createSign, generateKeyPairSync } from 'node:crypto';
import express, { type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ISSUER = 'https://contract-test.clerk.accounts.dev';

vi.stubEnv('AUTH_MODE', 'clerk');
vi.stubEnv('CLERK_PUBLISHABLE_KEY', `pk_test_${Buffer.from('contract-test.clerk.accounts.dev$').toString('base64')}`);
vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_contract');
vi.stubEnv('CLERK_JWT_KEY', publicKey.export({ type: 'spki', format: 'pem' }).toString());
vi.mock('../../services/agent/database.js', () => ({ getDatabase: () => { throw new Error('no database here'); } }));

const mw = await import('../clerk.middleware.js');
const { hydrateClaimsFromClerk, resetClaimsFallbackCache } = await import('../clerkClaimsFallback.middleware.js');
const { safeClerkAuth, isUserSession } = await import('../clerkAuthHelpers.js');

function sessionToken(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  // `cat` is how Clerk marks a session token; Core 3 refuses a JWT without it.
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${part({ alg: 'RS256', typ: 'JWT', kid: 'ins_contract', cat: 'cl_B7d4PD111AAA' })}.${part({
    iss: ISSUER, sub: 'user_1', sid: 'sess_1', iat: now - 5, nbf: now - 5, exp: now + 60, ...claims,
  })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey, 'base64url')}`;
}

const loadMetadata = vi.fn(async () => ({ role: 'admin' }));

function app(...between: RequestHandler[]) {
  const a = express();
  // As in the server; far above what these tests send.
  a.use(rateLimit({ windowMs: 60_000, max: 1000 }));
  a.use(mw.clerkAuth, hydrateClaimsFromClerk(loadMetadata), ...between);
  a.get('/who', mw.requireClerkAuth(), (req, res) => {
    res.json({
      userId: mw.getUserId(req.auth),
      orgId: mw.getUserOrgId(req.auth),
      role: mw.getUserRole(req.auth),
      called: safeClerkAuth(req)?.userId,
      userSession: isUserSession(safeClerkAuth(req)!),
    });
  });
  a.get('/org', mw.requireClerkAuth(), mw.requireOrgAccess, (_req, res) => { res.json({ ok: true }); });
  a.delete('/admin', mw.requireClerkAuth(), mw.requirePermission('endpoints:agents:delete'), (_req, res) => { res.json({ ok: true }); });
  return a;
}

const bearer = (t: string) => `Bearer ${t}`;

beforeEach(() => { loadMetadata.mockClear(); resetClaimsFallbackCache(); });

describe('the real Clerk SDK behind our middleware', () => {
  it('gives the guards user, organization and role as fields of req.auth', async () => {
    const t = sessionToken({ org_id: 'org_a', metadata: { role: 'operator' } });
    const res = await request(app()).get('/who').set('Authorization', bearer(t));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: 'user_1', orgId: 'org_a', role: 'operator', called: 'user_1', userSession: true });
    expect(loadMetadata).not.toHaveBeenCalled();
  });

  it('refuses another organization, and admits the caller\'s own', async () => {
    const t = bearer(sessionToken({ org_id: 'org_a', metadata: { role: 'admin' } }));
    expect((await request(app()).get('/org?org_id=org_b').set('Authorization', t)).status).toBe(403);
    expect((await request(app()).get('/org?org_id=org_a').set('Authorization', t)).status).toBe(200);
  });

  it('keeps the role loaded from Clerk when the token has no metadata claim', async () => {
    const t = bearer(sessionToken());
    const res = await request(app()).get('/who').set('Authorization', t);
    expect(res.body.role).toBe('admin');
    expect((await request(app()).delete('/admin').set('Authorization', t)).status).toBe(200);
  });

  it('refuses a write to a user with no role', async () => {
    const t = bearer(sessionToken({ metadata: {} }));
    expect((await request(app()).delete('/admin').set('Authorization', t)).status).toBe(403);
  });

  it('keeps a principal a later middleware set (CLI token, API key)', async () => {
    const principal = { userId: 'apikey:7', orgId: 'org_k', sessionClaims: { metadata: {} } };
    const setPrincipal: RequestHandler = (req, _res, next) => {
      (req as unknown as { auth: unknown }).auth = Object.assign(() => principal, principal);
      next();
    };
    const res = await request(app(setPrincipal)).get('/who').set('Authorization', 'Bearer pa_something');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userId: 'apikey:7', orgId: 'org_k', userSession: false });
  });

  it.each([
    ['no credentials', undefined],
    ['a token signed by someone else', () => `${sessionToken().split('.').slice(0, 2).join('.')}.${Buffer.from('forged').toString('base64url')}`],
    ['an expired token', () => sessionToken({ iat: 1000, nbf: 1000, exp: 2000 })],
    ['a malformed token', () => 'a.b.c'],
  ])('answers 401 JSON to %s', async (_name, make) => {
    const req = request(app()).get('/who');
    if (make) req.set('Authorization', bearer(make()));
    const res = await req;
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: 'Authentication required' });
  });
});
