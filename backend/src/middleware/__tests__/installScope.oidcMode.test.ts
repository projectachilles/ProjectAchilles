import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { loadAuthConfig, setAuthConfigForTests, type OidcConfig } from '../../services/auth/authConfig.js';

// The middleware module reads the mode while it loads; OIDC mode loads no Clerk.
vi.hoisted(() => { process.env.AUTH_MODE = 'oidc'; });
vi.mock('@clerk/express', () => { throw new Error('Clerk was loaded in OIDC mode'); });
afterAll(() => { delete process.env.AUTH_MODE; });
afterEach(() => { setAuthConfigForTests(null); });

const { requireInstallOperator } = await import('../installScope.js');
const { errorHandler } = await import('../error.middleware.js');

function oidcConfig(orgId: string | undefined): OidcConfig {
  return loadAuthConfig({
    AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
    OIDC_CLIENT_SECRET: 'sec', PUBLIC_APP_URL: 'https://achilles.example.org',
    ENCRYPTION_SECRET: 'x'.repeat(32), ...(orgId ? { OIDC_ORG_ID: orgId } : {}),
  }) as OidcConfig;
}

// A principal as the session middleware (or an API key) sets it, then the guard.
function appFor(callerOrg: string | undefined) {
  const authData = { userId: 'ou_1', orgId: callerOrg, sessionClaims: { org_id: callerOrg, metadata: { role: 'admin' } } };
  return express()
    .use((req, _res, next) => {
      (req as unknown as { auth: unknown }).auth = Object.assign(() => authData, authData);
      next();
    })
    .put('/install-setting', requireInstallOperator, (_req, res) => { res.json({ ok: true }); })
    .use(errorHandler);
}

describe('requireInstallOperator in OIDC mode', () => {
  it.each([
    [undefined, undefined, true], ['org_A', 'org_A', true], ['org_A', 'org_B', false], [undefined, 'org_B', false],
  ])('OIDC_ORG_ID %j, caller org %j: allowed %s', async (configured, caller, allowed) => {
    setAuthConfigForTests(oidcConfig(configured));
    const res = await request(appFor(caller)).put('/install-setting');
    expect(res.status).toBe(allowed ? 200 : 403);
    if (!allowed) expect(res.body.success).toBe(false);
  });

  it('is unchanged in Clerk mode: a caller with an organization is refused', async () => {
    setAuthConfigForTests({ mode: 'clerk' });
    expect((await request(appFor('org_A')).put('/install-setting')).status).toBe(403);
    expect((await request(appFor(undefined)).put('/install-setting')).status).toBe(200);
  });
});
