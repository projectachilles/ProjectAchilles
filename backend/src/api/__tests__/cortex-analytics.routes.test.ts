import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { errors } from '@elastic/elasticsearch';

const auth = vi.hoisted(() => ({ signedIn: true, permissions: new Set<string>() }));
vi.mock('../../middleware/clerk.middleware.js', async () => {
  const { AppError } = await vi.importActual<typeof import('../../middleware/error.middleware.js')>('../../middleware/error.middleware.js');
  type Next = (err?: unknown) => void;
  return {
    requireClerkAuth: () => (_req: unknown, _res: unknown, next: Next) =>
      next(auth.signedIn ? undefined : new AppError('Unauthorized', 401)),
    requirePermission: (permission: string) => (_req: unknown, _res: unknown, next: Next) =>
      next(auth.permissions.has(permission) ? undefined : new AppError(`Missing ${permission}`, 403)),
  };
});

let configured = true;
vi.mock('../../services/integrations/settings.js', () => ({
  IntegrationsSettingsService: class {
    isCortexConfigured = () => configured;
    getCortexCredentials = () => (configured ? { api_url: API_URL } : null);
  },
}));
const API_URL = 'https://api-example.xdr.us.paloaltonetworks.com';
let esConfigured = true;
vi.mock('../../services/analytics/settings.js', () => ({
  SettingsService: class { getSettings = () => ({ configured: esConfigured, indexPattern: 'achilles-results-*' }); },
}));
const ES = { name: 'es' };
vi.mock('../../services/analytics/sharedClient.js', () => ({ getSharedEsClient: () => ES }));
const CERT = { subjectCn: 'Example Signing', sha256: null };
vi.mock('../../services/sophos/posture.service.js', () => ({ resolveActiveAchillesCert: () => CERT }));

const mocks = vi.hoisted(() => ({
  getAlerts: vi.fn(),
  getAlertSummary: vi.fn(),
  getAlertTrend: vi.fn(),
  getTechniqueCoverage: vi.fn(),
  getScoreComparison: vi.fn(),
  getTechniqueOverlap: vi.fn(),
  getDetectionRate: vi.fn(),
  getAlertsForTest: vi.fn(),
  getAlertsForTests: vi.fn(),
  getStatus: vi.fn(),
  getEndpointHealth: vi.fn(),
  getProtectionScore: vi.fn(),
  getProfiles: vi.fn(),
  getExclusionGaps: vi.fn(),
}));
const constructed = vi.hoisted(() => vi.fn());
vi.mock('../../services/cortex/posture.service.js', () => ({
  CortexPostureService: class { constructor(...args: unknown[]) { constructed(...args); Object.assign(this, mocks); } },
}));
vi.mock('../../services/cortex/analytics.service.js', () => ({
  CortexAnalyticsService: class { constructor() { Object.assign(this, mocks); } },
}));

const { default: routes } = await import('../cortex-analytics.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');

const BASE = '/api/analytics/cortex';
const ROUTES = [
  ['get', '/alerts/summary', 'getAlertSummary'],
  ['get', '/alerts', 'getAlerts'],
  ['get', '/alerts/trend', 'getAlertTrend'],
  ['get', '/correlation/scores', 'getScoreComparison'],
  ['get', '/correlation/techniques', 'getTechniqueOverlap'],
  ['get', '/correlation/technique-coverage', 'getTechniqueCoverage'],
  ['get', '/correlation/detection-rate', 'getDetectionRate'],
  ['get', '/correlation/alerts-for-test?techniques=T1003&timestamp=2026-12-20T10:00:00Z', 'getAlertsForTest'],
  ['post', '/correlation/alerts-for-tests', 'getAlertsForTests'],
  ['get', '/posture/status', 'getStatus'],
  ['get', '/posture/endpoint-health', 'getEndpointHealth'],
  ['get', '/posture/protection-score', 'getProtectionScore'],
  ['get', '/posture/profiles', 'getProfiles'],
  ['get', '/posture/exclusion-gaps', 'getExclusionGaps'],
] as const;
const ITEM = { techniques: ['T1003'], timestamp: '2026-12-20T10:00:00Z', hostname: 'WIN-HOST-01' };

function app() {
  const a = express();
  a.use(express.json());
  a.use(BASE, routes);
  a.use(errorHandler);
  return a;
}
const send = (method: 'get' | 'post', path: string) => {
  const req = request(app())[method](BASE + path);
  return method === 'post' ? req.send({ items: [ITEM] }) : req;
};

describe('Cortex XDR analytics routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    configured = true;
    esConfigured = true;
    auth.signedIn = true;
    auth.permissions = new Set(['analytics:dashboards:read']);
    for (const m of Object.values(mocks)) m.mockResolvedValue({ ok: true });
    mocks.getAlertsForTests.mockResolvedValue([{ alerts: [] }]);
  });

  it.each(ROUTES)('%s %s is served', async (method, path, service) => {
    expect((await send(method, path)).status).toBe(200);
    expect(mocks[service]).toHaveBeenCalledTimes(1);
  });

  it.each(ROUTES)('%s %s needs analytics:dashboards:read', async (method, path, service) => {
    auth.permissions.clear();
    expect((await send(method, path)).status).toBe(403);
    auth.signedIn = false;
    expect((await send(method, path)).status).toBe(401);
    expect(mocks[service]).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s answers 400 when Cortex XDR is not configured', async (method, path, service) => {
    configured = false;
    const res = await send(method, path);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Cortex XDR integration is not configured');
    expect(mocks[service]).not.toHaveBeenCalled();
  });

  // A 401 of the console's own would sign the user out.
  it.each(ROUTES)('%s %s answers 502 when Elasticsearch refuses its key', async (method, path, service) => {
    mocks[service].mockRejectedValue(new errors.ResponseError({
      statusCode: 401, body: { error: { type: 'security_exception', reason: 'unable to authenticate' } }, headers: {}, warnings: null,
      meta: {} as ConstructorParameters<typeof errors.ResponseError>[0]['meta'],
    }));
    const res = await send(method, path);
    expect(res.status).toBe(502);
    expect(res.body.success).toBe(false);
  });

  it('passes the alert filters through', async () => {
    await send('get', '/alerts?page=2&severity=critical,high&source=test&techniques=T1003,T1059&from=2026-12-01&to=2026-12-22');
    expect(mocks.getAlerts).toHaveBeenCalledWith(expect.objectContaining({
      page: 2, source: 'test', severities: ['critical', 'high'], techniques: ['T1003', 'T1059'],
      window: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-22T00:00:00.000Z' },
    }));
  });

  it.each([['agent', 'agent'], ['other', 'other'], ['threats', undefined]])('sourceType %s is read as %s', async (given, passed) => {
    await send('get', `/alerts?sourceType=${given}`);
    expect(mocks.getAlerts.mock.calls[0][0].sourceType).toBe(passed);
  });

  it('alerts-for-test needs techniques and timestamp', async () => {
    expect((await send('get', '/correlation/alerts-for-test?techniques=T1003')).status).toBe(400);
    await send('get', '/correlation/alerts-for-test?techniques=T1003,T1059&timestamp=2026-12-20T10:00:00Z&hostname=WIN-HOST-01');
    expect(mocks.getAlertsForTest).toHaveBeenCalledWith(['T1003', 'T1059'], '2026-12-20T10:00:00Z', 30, 'WIN-HOST-01', undefined, undefined);
  });

  it('alerts-for-tests answers in input order', async () => {
    const res = await request(app()).post(`${BASE}/correlation/alerts-for-tests`).send({ items: [{ timestamp: 'x' }, ITEM] });
    expect(res.body).toEqual({ results: [null, { alerts: [] }], errors: [expect.any(String), null] });
  });

  it.each([['/posture/endpoint-health', 'getEndpointHealth'], ['/posture/protection-score', 'getProtectionScore']] as const)(
    '%s takes 1 to 365 days, 30 by default', async (path, service) => {
      for (const query of ['', '?days=7', '?days=9999', '?days=-5', '?days=x']) await send('get', path + query);
      expect(mocks[service].mock.calls).toEqual([[30], [7], [365], [1], [30]]);
    });

  it('posture is read for the configured tenant, without a Cortex client', async () => {
    await send('get', '/posture/status');
    expect(constructed).toHaveBeenCalledWith(ES, null, API_URL);
  });

  it('exclusion-gaps gets the results index, the window and the active certificate', async () => {
    await send('get', '/posture/exclusion-gaps?from=2026-12-01&to=2026-12-22');
    expect(mocks.getExclusionGaps).toHaveBeenCalledWith(
      'achilles-results-*', { from: '2026-12-01T00:00:00.000Z', to: '2026-12-22T00:00:00.000Z' }, CERT, undefined,
    );
  });

  it('exclusion-gaps is limited to the organization of the request', async () => {
    await send('get', '/posture/exclusion-gaps?org=org_a');
    expect(mocks.getExclusionGaps).toHaveBeenCalledWith('achilles-results-*', null, CERT, 'org_a');
  });

  it('profiles come with the state of their part', async () => {
    const body = { state: 'refused', error: 'HTTP 403', items: [{ profile_id: '1' }] };
    mocks.getProfiles.mockResolvedValue(body);
    expect((await send('get', '/posture/profiles')).body).toEqual(body);
  });

  it.each([
    ['/posture/status', { timestamp: null, parts: null }],
    ['/posture/endpoint-health', { latest: null, trend: [] }],
    ['/posture/protection-score', { latest: null, trend: [] }],
    ['/posture/profiles', { state: 'not_read', items: [] }],
    ['/posture/exclusion-gaps', {
      critical: [], gaps: [],
      notes: ['Prevention rules', 'Legacy exceptions', 'Endpoints'].map((part) => expect.stringContaining(`${part}: not read yet`)),
    }],
  ])('%s answers its empty shape without Elasticsearch', async (path, empty) => {
    esConfigured = false;
    const res = await send('get', path);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(empty);
  });
});
