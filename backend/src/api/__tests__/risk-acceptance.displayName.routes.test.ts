import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const getUser = vi.hoisted(() => vi.fn());
// The session claims the stand-in Clerk session carries (none unless a test sets them).
const claims = vi.hoisted(() => ({ value: {} as Record<string, string> }));

vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  clerkClient: { users: { getUser: (...args: unknown[]) => getUser(...args) } },
}));

vi.mock('../../middleware/clerk.middleware.js', () => ({
  clerkAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireClerkAuth: () => (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = { userId: 'user_42', sessionClaims: { ...claims.value } };
    next();
  },
  getUserId: (auth: { userId?: string }) => auth?.userId,
  getUserOrgId: () => 'org-001',
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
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

const { default: riskRoutes } = await import('../risk-acceptance.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/risk-acceptances', riskRoutes);
  app.use(errorHandler);
  return app;
}

const acceptBody = { test_name: 'T1059-powershell', justification: 'Compensating control is deployed and verified.' };

beforeEach(() => {
  vi.clearAllMocks();
  claims.value = {};
  mockAcceptRisk.mockResolvedValue({ acceptance_id: 'acc-1' });
  mockRevokeRisk.mockResolvedValue({ acceptance_id: 'acc-1' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('risk acceptance display name (name, else email, else user id)', () => {
  it('uses the username when the user has only a username', async () => {
    getUser.mockResolvedValue({ username: 'jdoe', emailAddresses: [] });
    const res = await request(createApp()).post('/api/risk-acceptances').send(acceptBody);
    expect(res.status).toBe(201);
    expect(mockAcceptRisk).toHaveBeenCalledWith(expect.objectContaining({ accepted_by: 'user_42', accepted_by_name: 'jdoe' }));
  });

  it('uses the primary address, not the first listed, when there is no name', async () => {
    getUser.mockResolvedValue({
      primaryEmailAddressId: 'e2',
      emailAddresses: [
        { id: 'e1', emailAddress: 'old@x.io' },
        { id: 'e2', emailAddress: 'primary@x.io' },
      ],
    });
    await request(createApp()).post('/api/risk-acceptances').send(acceptBody);
    expect(mockAcceptRisk).toHaveBeenCalledWith(expect.objectContaining({ accepted_by_name: 'primary@x.io' }));
  });

  it('uses the user id, never an empty string, when there is no name and no email', async () => {
    getUser.mockResolvedValue({ emailAddresses: [] });
    await request(createApp()).post('/api/risk-acceptances').send(acceptBody);
    expect(mockAcceptRisk).toHaveBeenCalledWith(expect.objectContaining({ accepted_by_name: 'user_42' }));
  });

  it('answers an error and records nothing when the lookup rejects', async () => {
    getUser.mockRejectedValue(new Error('clerk down'));
    const res = await request(createApp()).post('/api/risk-acceptances').send(acceptBody);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.success).toBe(false);
    expect(mockAcceptRisk).not.toHaveBeenCalled();
  });

  it('a user id is looked up in the directory, even when the session carries a name', async () => {
    claims.value = { name: 'Name From The Session' };
    getUser.mockResolvedValue({ firstName: 'Jane', lastName: 'Doe', emailAddresses: [] });
    const res = await request(createApp()).post('/api/risk-acceptances').send(acceptBody);
    expect(res.status).toBe(201);
    expect(getUser).toHaveBeenCalledWith('user_42');
    expect(mockAcceptRisk).toHaveBeenCalledWith(expect.objectContaining({ accepted_by: 'user_42', accepted_by_name: 'Jane Doe' }));
  });

  it('revoke uses the username when the user has only a username', async () => {
    getUser.mockResolvedValue({ username: 'jdoe', emailAddresses: [] });
    const res = await request(createApp()).post('/api/risk-acceptances/acc-1/revoke').send({ reason: 'No longer needed' });
    expect(res.status).toBe(200);
    expect(mockRevokeRisk).toHaveBeenCalledWith('acc-1', expect.objectContaining({ revoked_by: 'user_42', revoked_by_name: 'jdoe' }), 'org-001');
  });
});
