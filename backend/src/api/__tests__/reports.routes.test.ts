import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mockGetUserOrgId = vi.fn();
const mockValidateOrg = vi.fn();
const mockHasPermission = vi.fn();
/** Every permission a route registered with requirePermission, in registration order. */
const registeredPermissions: string[] = [];
/** Permissions the requirePermission mock denies (403), as the real middleware would. */
const deniedPermissions = new Set<string>();
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, _res: any, next: any) => { req.auth = { userId: 'u1' }; next(); },
  requirePermission: (permission: string) => {
    registeredPermissions.push(permission);
    return (_req: any, res: any, next: any) => (deniedPermissions.has(permission)
      ? res.status(403).json({ success: false, error: 'Insufficient permissions' })
      : next());
  },
  getUserOrgId: (...a: unknown[]) => mockGetUserOrgId(...a),
  validateRequestOrgId: (...a: unknown[]) => mockValidateOrg(...a),
  hasRequestPermission: (...a: unknown[]) => mockHasPermission(...a),
}));

const mockGetSettings = vi.fn();
vi.mock('../../services/analytics/settings.js', () => ({
  SettingsService: class { getSettings = mockGetSettings; },
}));
vi.mock('../../services/integrations/settings.js', () => ({
  IntegrationsSettingsService: class { isDefenderConfigured = () => true; isCrowdStrikeConfigured = () => false; isSentinelOneConfigured = () => false; isSophosConfigured = () => false; isCortexConfigured = () => false; },
}));

const mockGenerate = vi.fn();
const constructed: unknown[][] = [];
vi.mock('../../services/reports/executionReport.service.js', () => ({
  ExecutionReportService: class {
    constructor(...args: unknown[]) { constructed.push(args); }
    generate = mockGenerate;
  },
}));
vi.mock('../../services/reports/sbReport.service.js', () => ({ SbReportService: class {}, parseSbReportWindow: vi.fn() }));

const { default: reportsRoutes } = await import('../reports.routes.js');
const { errorHandler, AppError } = await import('../../middleware/error.middleware.js');

function app() {
  const a = express();
  a.use('/api/reports', reportsRoutes);
  a.use(errorHandler);
  return a;
}

describe('GET /api/reports/executions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateOrg.mockReset(); // clearAllMocks keeps implementations: don't leak the 403 test's throw
    constructed.length = 0;
    deniedPermissions.clear();
    mockGetSettings.mockReturnValue({ configured: true, indexPattern: 'achilles-results-*' });
    // The JWT carries an org, but the report must not default to it: ES routing.oid
    // holds agent-org UUIDs, so only an explicit ?org= narrows the report (as in the console).
    mockGetUserOrgId.mockReturnValue('org-jwt');
    mockHasPermission.mockReturnValue(true);
    mockGenerate.mockResolvedValue({ meta: { reportId: 'RPT-1' } });
  });

  it('returns the report in the standard envelope', async () => {
    const res = await request(app()).get('/api/reports/executions?from=now-30d&hostnames=H1&result=unprotected');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { meta: { reportId: 'RPT-1' } } });
    expect(mockGenerate).toHaveBeenCalledWith(expect.objectContaining({
      from: 'now-30d', hostnames: 'H1', result: 'unprotected', tz: 'UTC', includeAcceptedRisks: true,
    }));
    expect(mockHasPermission).toHaveBeenCalledWith(expect.anything(), 'analytics:risk:read');
    expect(constructed[0][1]).toEqual({ vendors: { defender: true, crowdstrike: false, sentinelone: false, sophos: false, cortex: false } });
  });

  // Results carry the org of the task that produced them, which for a caller
  // in an organization is always its own Clerk org id (scopeResultsToCallerOrg).
  it('limits a caller in an organization to its own org when ?org= is omitted', async () => {
    await request(app()).get('/api/reports/executions');
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockGenerate.mock.calls[0][0].org).toBe('org-jwt');
  });

  it("refuses another org's report for a caller in an organization", async () => {
    const res = await request(app()).get('/api/reports/executions?org=agent-org-uuid');
    expect(res.status).toBe(403);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('leaves the org unset for a caller without an organization', async () => {
    mockGetUserOrgId.mockReturnValue(undefined);
    await request(app()).get('/api/reports/executions');
    expect(mockGenerate.mock.calls[0][0].org).toBeUndefined();
    expect(mockValidateOrg).not.toHaveBeenCalled();
  });

  it('scopes risk acceptances to the caller JWT org', async () => {
    await request(app()).get('/api/reports/executions?org=org-jwt');
    expect(mockGenerate.mock.calls[0][0]).toMatchObject({ org: 'org-jwt', acceptanceOrg: 'org-jwt' });
    expect(mockGetUserOrgId).toHaveBeenCalledWith({ userId: 'u1' });
  });

  it('passes an explicit org through for a caller without an organization, with tz', async () => {
    mockGetUserOrgId.mockReturnValue(undefined);
    await request(app()).get('/api/reports/executions?org=org-x&tz=America%2FSanto_Domingo');
    expect(mockValidateOrg).toHaveBeenCalledWith('org-x', { userId: 'u1' });
    expect(mockGenerate).toHaveBeenCalledWith(expect.objectContaining({ org: 'org-x', tz: 'America/Santo_Domingo' }));
  });

  it('omits accepted risks for callers without analytics:risk:read', async () => {
    mockHasPermission.mockReturnValue(false);
    await request(app()).get('/api/reports/executions');
    expect(mockGenerate).toHaveBeenCalledWith(expect.objectContaining({ includeAcceptedRisks: false }));
  });

  describe('run readings', () => {
    it('are left out unless the request asks for them', async () => {
      await request(app()).get('/api/reports/executions');
      await request(app()).get('/api/reports/executions?readings=false');
      await request(app()).get('/api/reports/executions?readings=1');
      for (const call of mockGenerate.mock.calls) expect(call[0]).toMatchObject({ includeReadings: false });
      expect(mockGenerate).toHaveBeenCalledTimes(3);
    });

    it('are included on request for a caller who may read a run\'s reading, from the caller\'s own organization', async () => {
      await request(app()).get('/api/reports/executions?readings=true');
      expect(mockHasPermission).toHaveBeenCalledWith(expect.anything(), 'endpoints:tasks:read');
      expect(mockGenerate).toHaveBeenCalledWith(expect.objectContaining({ includeReadings: true, readingsOrg: 'org-jwt' }));
    });

    it('are left out for a caller without the task permission, and the report is still served', async () => {
      mockHasPermission.mockImplementation((_req: unknown, permission: string) => permission !== 'endpoints:tasks:read');
      const res = await request(app()).get('/api/reports/executions?readings=true');
      expect(res.status).toBe(200);
      expect(mockGenerate).toHaveBeenCalledWith(expect.objectContaining({ includeReadings: false, includeAcceptedRisks: true }));
    });

    it('never take the organization from the request: an explicit org narrows the results, not whose readings are read', async () => {
      mockGetUserOrgId.mockReturnValue(undefined);
      await request(app()).get('/api/reports/executions?readings=true&org=org-x');
      expect(mockGenerate).toHaveBeenCalledWith(expect.objectContaining({ org: 'org-x', includeReadings: true, readingsOrg: undefined }));
    });
  });

  it('400s when Elasticsearch is not configured', async () => {
    mockGetSettings.mockReturnValue({ configured: false });
    const res = await request(app()).get('/api/reports/executions');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('is guarded by analytics:dashboards:read', async () => {
    expect(registeredPermissions).toContain('analytics:dashboards:read');
    deniedPermissions.add('analytics:dashboards:read');
    const res = await request(app()).get('/api/reports/executions');
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it.each(['hostnames', 'org', 'from', 'result', 'tz'])('400s when %s arrives more than once', async (name) => {
    mockGetUserOrgId.mockReturnValue(undefined); // an org caller's repeated ?org= is a 403 (see above)
    const res = await request(app()).get(`/api/reports/executions?${name}=a&${name}=b`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, error: `Invalid query parameter: ${name}` });
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('400s on an object-valued filter param', async () => {
    const res = await request(app()).get('/api/reports/executions?tags[a]=1');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, error: 'Invalid query parameter: tags' });
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('400s on an unknown result filter', async () => {
    const res = await request(app()).get('/api/reports/executions?result=maybe');
    expect(res.status).toBe(400);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('403s when the org does not match the caller', async () => {
    mockValidateOrg.mockImplementation(() => { throw new AppError('org_id does not match your organization', 403); });
    const res = await request(app()).get('/api/reports/executions?org=someone-else');
    expect(res.status).toBe(403);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('passes service errors through (e.g. 502)', async () => {
    mockGenerate.mockRejectedValue(new AppError('Report query failed: boom', 502));
    const res = await request(app()).get('/api/reports/executions');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ success: false, error: 'Report query failed: boom' });
  });
});
