// Risk acceptance by a principal that is not a user: a break-glass session
// (OIDC mode) and an admin API key. Both hold analytics:risk:write; neither is
// in the user directory, so the name stored with the acceptance comes from the
// principal itself, never from a directory lookup.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';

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

vi.mock('../../services/analytics/settings.js', () => ({
  SettingsService: class {
    getSettings = vi.fn().mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200', indexPattern: 'f0rtika-*' });
  },
}));
vi.mock('../../services/analytics/client.js', () => ({ createEsClient: vi.fn().mockReturnValue({}) }));
const mockAcceptRisk = vi.fn();
const mockRevokeRisk = vi.fn();
vi.mock('../../services/risk-acceptance/risk-acceptance.service.js', () => ({
  RiskAcceptanceService: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.acceptRisk = mockAcceptRisk;
    this.revokeRisk = mockRevokeRisk;
    this.invalidateCache = vi.fn();
  }),
}));
vi.mock('../../services/risk-acceptance/index-management.js', () => ({
  RISK_ACCEPTANCE_INDEX: 'achilles-risk-acceptances',
  ensureRiskAcceptanceIndex: vi.fn().mockResolvedValue(undefined),
}));

// The user directory must never be asked about these principals.
const getUser = vi.hoisted(() => vi.fn());
vi.mock('../../services/identity/directory.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/identity/directory.js')>();
  return { ...real, getIdentityDirectory: () => ({ ...real.getIdentityDirectory(), getUser }) };
});

const { default: riskRoutes } = await import('../risk-acceptance.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { buildSessionAuth } = await import('../../middleware/authChain.js');
const { acceptApiKey } = await import('../../middleware/apiKeyAuth.middleware.js');
const { generateApiKey } = await import('../../services/apiKeys/apiKeys.service.js');
const { loadAuthConfig, setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
const { createSession, csrfTokenFor } = await import('../../services/auth/sessions.js');
type OidcConfig = Extract<ReturnType<typeof loadAuthConfig>, { mode: 'oidc' }>;

const config = loadAuthConfig({
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', ENCRYPTION_SECRET: 'x'.repeat(32), PUBLIC_APP_URL: 'http://localhost:5173',
}) as OidcConfig;

let app: express.Express;
beforeEach(async () => {
  testDb = createTestDatabase();
  setAuthConfigForTests(config);
  vi.clearAllMocks();
  mockAcceptRisk.mockResolvedValue({ acceptance_id: 'acc-1' });
  mockRevokeRisk.mockResolvedValue({ acceptance_id: 'acc-1' });
  getUser.mockRejectedValue(new Error('User not found'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  app = express();
  app.use(express.json());
  app.use(await buildSessionAuth(config));
  app.use(acceptApiKey());
  app.use('/api/risk-acceptances', riskRoutes);
  app.use(errorHandler);
});
afterEach(() => {
  vi.restoreAllMocks();
  setAuthConfigForTests(null);
});

const acceptBody = { test_name: 'T1059-powershell', justification: 'Compensating control is deployed and verified.' };

describe('risk acceptance by a principal that is not a user', () => {
  it('a break-glass session creates and revokes an acceptance under its own label', async () => {
    const s = createSession({ userId: 'break-glass', role: 'admin', kind: 'break_glass' }, { idleMinutes: 120, maxHours: 1 });
    const send = (path: string, body: object) => request(app).post(path)
      .set('Cookie', `achilles_session=${s.cookieValue}`).set('X-CSRF-Token', csrfTokenFor(s.cookieValue)).send(body);

    const created = await send('/api/risk-acceptances', acceptBody);
    expect(created.status).toBe(201);
    expect(mockAcceptRisk).toHaveBeenCalledWith(expect.objectContaining({ accepted_by: 'break-glass', accepted_by_name: 'Break-glass (host)' }));

    const revoked = await send('/api/risk-acceptances/acc-1/revoke', { reason: 'No longer needed' });
    expect(revoked.status).toBe(200);
    expect(mockRevokeRisk).toHaveBeenCalledWith('acc-1', expect.objectContaining({ revoked_by: 'break-glass', revoked_by_name: 'Break-glass (host)' }), undefined);
    expect(getUser).not.toHaveBeenCalled();
  });

  it('an admin API key creates and revokes an acceptance under its own label', async () => {
    const { key, id } = generateApiKey({ name: 'nightly automation', scope: 'admin', createdBy: 'ou_ana', orgId: 'org_x' });
    const send = (path: string, body: object) => request(app).post(path).set('Authorization', `Bearer ${key}`).send(body);

    const created = await send('/api/risk-acceptances', acceptBody);
    expect(created.status).toBe(201);
    expect(mockAcceptRisk).toHaveBeenCalledWith(expect.objectContaining({ accepted_by: `apikey:${id}`, accepted_by_name: 'API key · nightly automation' }));

    const revoked = await send('/api/risk-acceptances/acc-1/revoke', { reason: 'No longer needed' });
    expect(revoked.status).toBe(200);
    expect(mockRevokeRisk).toHaveBeenCalledWith('acc-1', expect.objectContaining({ revoked_by: `apikey:${id}`, revoked_by_name: 'API key · nightly automation' }), 'org_x');
    expect(getUser).not.toHaveBeenCalled();
  });
});
