import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// Mock Clerk middleware
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_req: any, _res: any, next: any) => next(),
  requireAuth: () => (_req: any, _res: any, next: any) => next(),
}));

// Whether the caller holds analytics:risk:read (hasRequestPermission); the coverage matrix tests flip it.
const auth = vi.hoisted(() => ({ riskRead: true }));

vi.mock('../../middleware/clerk.middleware.js', () => ({
  hasRequestPermission: (_req: any, ...permissions: string[]) =>
    permissions.every((p) => p !== 'analytics:risk:read' || auth.riskRead),
  clerkAuth: (_req: any, _res: any, next: any) => next(),
  requireClerkAuth: () => (req: any, _res: any, next: any) => {
    req.auth = { userId: 'test-user-001' };
    next();
  },
  getUserId: (auth: any) => auth?.userId || 'test-user-001',
  getUserOrgId: (auth: any) => auth?.orgId,
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

// Whether the release lets a person confirm a reading's proposal: off, as shipped, unless a test turns it on.
const confirming = vi.hoisted(() => ({ on: false }));
vi.mock('../../services/readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/readings/config.js')>()),
  confirmationAvailable: () => confirming.on,
  overridesHonoured: () => confirming.on,
}));

// Mock SSRF validation — tests use placeholder hostnames that don't resolve.
// Production behavior (DNS lookup, private-IP rejection) is exercised in the
// dedicated middleware tests for urlValidation.
vi.mock('../../middleware/urlValidation.js', () => ({
  validateUrlForSSRF: vi.fn().mockResolvedValue(undefined),
}));

// Mock the settings service
const mockGetSettings = vi.fn();
const mockSaveSettings = vi.fn();

vi.mock('../../services/analytics/settings.js', () => ({
  SettingsService: class MockSettingsService {
    getSettings = mockGetSettings;
    saveSettings = mockSaveSettings;
  },
}));

// Mock the ES service
const mockTestConnection = vi.fn();
const mockArchiveByGroupKeys = vi.fn();
const mockArchiveByDateRange = vi.fn();
const mockGetErrorRateTrendRolling = vi.fn();
const mockGetDefenseScoreTrendRolling = vi.fn();
const mockGetDefenseScore = vi.fn();
const mockGetDefenseScoreTrend = vi.fn();
const mockGetDefenseScoreLatest = vi.fn();
const mockGetOverridesInEffect = vi.fn();
const mockGetDefenseScoreTrendLatest = vi.fn();
const mockByCategoryLatest = vi.fn();
const mockByCategory = vi.fn();
const mockByHostnameLatest = vi.fn();
const mockByHostname = vi.fn();
const mockTechniqueLatest = vi.fn();
const mockTechnique = vi.fn();
const mockCoverageLatest = vi.fn();
const mockCoverage = vi.fn();
const mockThreatActorLatest = vi.fn();
const mockThreatActor = vi.fn();
const mockTechniqueOutcomes = vi.fn();
const mockChainDepth = vi.fn();
const mockByTechnique = vi.fn();
const mockStageCoverage = vi.fn();
const mockOutcomeBreakdown = vi.fn();
const mockTestResults = vi.fn();
const mockGetPaginatedExecutions = vi.fn();
const mockGetRecentExecutions = vi.fn();
const mockGetGroupedPaginatedExecutions = vi.fn();
const mockHostTestMatrix = vi.fn();
const mockCoverageMatrix = vi.fn();
const mockExecutionsActivity = vi.fn();
const mockScoreMovement = vi.fn();
vi.mock('../../services/analytics/elasticsearch.js', () => ({
  ElasticsearchService: class MockElasticsearchService {
    testConnection = mockTestConnection;
    archiveByGroupKeys = mockArchiveByGroupKeys;
    archiveByDateRange = mockArchiveByDateRange;
    getErrorRateTrendRolling = mockGetErrorRateTrendRolling;
    getDefenseScoreTrendRolling = mockGetDefenseScoreTrendRolling;
    getDefenseScore = mockGetDefenseScore;
    getDefenseScoreTrend = mockGetDefenseScoreTrend;
    getDefenseScoreLatest = mockGetDefenseScoreLatest;
    getOverridesInEffect = mockGetOverridesInEffect;
    getDefenseScoreTrendLatest = mockGetDefenseScoreTrendLatest;
    getDefenseScoreByCategoryWithSubcategoriesLatest = mockByCategoryLatest;
    getDefenseScoreByCategoryWithSubcategories = mockByCategory;
    getDefenseScoreByHostnameLatest = mockByHostnameLatest;
    getDefenseScoreByHostname = mockByHostname;
    getTechniqueDistributionLatest = mockTechniqueLatest;
    getTechniqueDistribution = mockTechnique;
    getTestCoverageLatest = mockCoverageLatest;
    getTestCoverage = mockCoverage;
    getThreatActorCoverageLatest = mockThreatActorLatest;
    getThreatActorCoverage = mockThreatActor;
    getTechniqueOutcomes = mockTechniqueOutcomes;
    getChainDepth = mockChainDepth;
    getDefenseScoreByTechnique = mockByTechnique;
    getStageCoverage = mockStageCoverage;
    getOutcomeBreakdown = mockOutcomeBreakdown;
    getTestResults = mockTestResults;
    getPaginatedExecutions = mockGetPaginatedExecutions;
    getRecentExecutions = mockGetRecentExecutions;
    getGroupedPaginatedExecutions = mockGetGroupedPaginatedExecutions;
    getHostTestMatrix = mockHostTestMatrix;
    getCoverageMatrix = mockCoverageMatrix;
    getExecutionsActivity = mockExecutionsActivity;
    getScoreMovement = mockScoreMovement;
  },
}));

const mockGetTestVersionsService = vi.fn();
vi.mock('../../services/browser/testVersions.service.js', () => ({
  getTestVersionsService: mockGetTestVersionsService,
}));

const mockTestFleet = vi.fn();
vi.mock('../../services/analytics/testFleet.js', () => ({ getTestFleet: mockTestFleet }));

// Mock index management
vi.mock('../../services/analytics/index-management.service.js', () => ({
  createResultsIndex: vi.fn().mockResolvedValue({ created: true }),
  listResultsIndices: vi.fn().mockResolvedValue([]),
}));

const { default: analyticsRoutes } = await import('../analytics.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/analytics', analyticsRoutes);
  app.use(errorHandler);
  return app;
}

describe('analytics routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockReturnValue({
      configured: false,
      connectionType: null,
      indexPattern: null,
    });
  });

  describe('GET /api/analytics/settings', () => {
    it('returns masked settings', async () => {
      mockGetSettings.mockReturnValue({
        configured: true,
        connectionType: 'cloud',
        indexPattern: 'achilles-results-*',
        cloudId: 'secret-cloud-id',
        node: undefined,
      });

      const app = createApp();
      const res = await request(app).get('/api/analytics/settings');

      expect(res.status).toBe(200);
      expect(res.body.configured).toBe(true);
      expect(res.body.cloudId).toBe('***'); // Masked
      expect(res.body.indexPattern).toBe('achilles-results-*');
    });

    it('returns unconfigured state', async () => {
      const app = createApp();
      const res = await request(app).get('/api/analytics/settings');

      expect(res.status).toBe(200);
      expect(res.body.configured).toBe(false);
    });
  });

  describe('POST /api/analytics/settings', () => {
    it('saves settings', async () => {
      mockGetSettings.mockReturnValue({});

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/settings')
        .send({
          connectionType: 'cloud',
          cloudId: 'my-cloud-id',
          apiKey: 'my-api-key',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockSaveSettings).toHaveBeenCalled();
    });

    it('returns 400 without connectionType', async () => {
      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/settings')
        .send({});

      expect(res.status).toBe(400);
    });

    it('clears stale cloudId/apiKey when switching from cloud → self-hosted', async () => {
      // Existing config: cloud-mode for the OLD cluster
      mockGetSettings.mockReturnValue({
        configured: true,
        connectionType: 'cloud',
        cloudId: 'OLD_ENCRYPTED_CLOUD_ID',
        apiKey: 'OLD_API_KEY_FOR_CLOUD',
        node: '',
        username: '',
        password: '',
        indexPattern: 'achilles-*',
      });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/settings')
        .send({
          connectionType: 'self-hosted',
          node: 'https://new-cluster.example.com',
          apiKey: 'NEW_DIRECT_API_KEY',
        });

      expect(res.status).toBe(200);
      const saved = mockSaveSettings.mock.calls.at(-1)?.[0];
      // Mode switched: stale cloud creds must NOT carry over
      expect(saved.cloudId).toBe('');
      expect(saved.apiKey).toBe('NEW_DIRECT_API_KEY');
      expect(saved.node).toBe('https://new-cluster.example.com');
      expect(saved.connectionType).toBe('self-hosted');
    });

    it('preserves the saved apiKey for the same cluster, never for a new node (regression guard)', async () => {
      mockGetSettings.mockReturnValue({
        configured: true,
        connectionType: 'self-hosted',
        cloudId: '',
        apiKey: 'EXISTING_DIRECT_KEY',
        node: 'https://existing.example.com',
        username: '',
        password: '',
        indexPattern: 'achilles-*',
      });

      const app = createApp();
      // Same cluster (node blank = keep current), only the index pattern changes:
      // a blank apiKey keeps the saved one.
      const res = await request(app)
        .post('/api/analytics/settings')
        .send({
          connectionType: 'self-hosted',
          indexPattern: 'achilles-results-*',
        });

      expect(res.status).toBe(200);
      const saved = mockSaveSettings.mock.calls.at(-1)?.[0];
      expect(saved.apiKey).toBe('EXISTING_DIRECT_KEY');
      expect(saved.node).toBe('https://existing.example.com');

      // A new node is a new cluster: the saved key is not carried over to it.
      await request(app)
        .post('/api/analytics/settings')
        .send({ connectionType: 'self-hosted', node: 'https://updated.example.com' });
      const moved = mockSaveSettings.mock.calls.at(-1)?.[0];
      expect(moved.node).toBe('https://updated.example.com');
      expect(moved.apiKey).toBe('');
    });

    it('does not treat first-time setup as a mode switch', async () => {
      // No prior config — `configured: false` (or absent)
      mockGetSettings.mockReturnValue({});

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/settings')
        .send({
          connectionType: 'cloud',
          cloudId: 'first-cloud-id',
          apiKey: 'first-api-key',
        });

      expect(res.status).toBe(200);
      const saved = mockSaveSettings.mock.calls.at(-1)?.[0];
      expect(saved.cloudId).toBe('first-cloud-id');
      expect(saved.apiKey).toBe('first-api-key');
    });
  });

  describe('POST /api/analytics/settings/test', () => {
    it('returns success on successful connection', async () => {
      mockGetSettings.mockReturnValue({});
      mockTestConnection.mockResolvedValue('8.11.0');

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/settings/test')
        .send({ connectionType: 'cloud', cloudId: 'id', apiKey: 'key' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.version).toBe('8.11.0');
    });
  });

  describe('GET /api/analytics/defense-score', () => {
    it('returns 400 when ES is not configured', async () => {
      const app = createApp();
      const res = await request(app).get('/api/analytics/defense-score');

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('not configured');
    });
  });

  describe('POST /api/analytics/index/create', () => {
    it('returns 400 without index_name', async () => {
      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/index/create')
        .send({});

      expect(res.status).toBe(400);
    });

    it('returns 400 for invalid index name', async () => {
      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/index/create')
        .send({ index_name: 'INVALID_Name!' });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation failed');
    });
  });

  describe('POST /api/analytics/executions/archive', () => {
    it('returns 400 when groupKeys is empty', async () => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/executions/archive')
        .send({ groupKeys: [] });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation failed');
    });

    it('returns 400 when groupKeys is not an array', async () => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/executions/archive')
        .send({ groupKeys: 'not-an-array' });

      expect(res.status).toBe(400);
    });

    it('returns 400 when a group key has invalid prefix', async () => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/executions/archive')
        .send({ groupKeys: ['invalid::foo::bar'] });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation failed');
    });

    it('calls service on valid input', async () => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockArchiveByGroupKeys.mockResolvedValue({ archived: 3, errors: [] });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/executions/archive')
        .send({ groupKeys: ['standalone::uuid-001::host-a', 'bundle::b1::host-b'] });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.archived).toBe(3);
      expect(mockArchiveByGroupKeys).toHaveBeenCalledWith(['standalone::uuid-001::host-a', 'bundle::b1::host-b'], undefined);
    });
  });

  describe('POST /api/analytics/executions/archive-by-date', () => {
    it('returns 400 when before is missing', async () => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/executions/archive-by-date')
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation failed');
    });

    it('returns 400 when before is not a valid date', async () => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/executions/archive-by-date')
        .send({ before: 'not-a-date' });

      expect(res.status).toBe(400);
    });

    it('calls service on valid date', async () => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockArchiveByDateRange.mockResolvedValue({ archived: 15, errors: [] });

      const app = createApp();
      const res = await request(app)
        .post('/api/analytics/executions/archive-by-date')
        .send({ before: '2025-01-01T00:00:00Z' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.archived).toBe(15);
      expect(mockArchiveByDateRange).toHaveBeenCalledWith('2025-01-01T00:00:00Z', undefined);
    });
  });
  describe('GET /api/analytics/error-rate/trend', () => {
    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockGetErrorRateTrendRolling.mockResolvedValue([]);
    });

    it('without windowDays uses the range length', async () => {
      const res = await request(createApp()).get('/api/analytics/error-rate/trend?from=now-30d');
      expect(res.status).toBe(200);
      expect(mockGetErrorRateTrendRolling).toHaveBeenCalledWith(expect.objectContaining({ windowDays: 30 }));
    });

    it('derived window is clamped to 365 days', async () => {
      await request(createApp()).get('/api/analytics/error-rate/trend?from=now-2000d');
      expect(mockGetErrorRateTrendRolling).toHaveBeenCalledWith(expect.objectContaining({ windowDays: 365 }));
    });

    it('honours an explicit windowDays', async () => {
      await request(createApp()).get('/api/analytics/error-rate/trend?from=now-30d&windowDays=7');
      expect(mockGetErrorRateTrendRolling).toHaveBeenCalledWith(expect.objectContaining({ windowDays: 7 }));
    });

    it('clamps an explicit windowDays to 90', async () => {
      await request(createApp()).get('/api/analytics/error-rate/trend?from=now-30d&windowDays=200');
      expect(mockGetErrorRateTrendRolling).toHaveBeenCalledWith(expect.objectContaining({ windowDays: 90 }));
    });
  });

  describe('breakdown basis dispatch', () => {
    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      for (const m of [mockByCategoryLatest, mockByCategory, mockByHostnameLatest, mockByHostname, mockTechniqueLatest, mockTechnique, mockCoverageLatest, mockCoverage, mockThreatActorLatest, mockThreatActor, mockTechniqueOutcomes, mockChainDepth]) {
        m.mockResolvedValue([]);
      }
    });
    const cases: [string, typeof mockCoverage, typeof mockCoverage][] = [
      ['/defense-score/by-category-subcategory', mockByCategoryLatest, mockByCategory],
      ['/defense-score/by-hostname', mockByHostnameLatest, mockByHostname],
      ['/technique-distribution', mockTechniqueLatest, mockTechnique],
      ['/test-coverage', mockCoverageLatest, mockCoverage],
      ['/threat-actor-coverage', mockThreatActorLatest, mockThreatActor],
    ];
    for (const [path, latest, executions] of cases) {
      it(`${path}: basis=latest -> latest method, default -> executions, bogus -> 400`, async () => {
        const l = await request(createApp()).get(`/api/analytics${path}?basis=latest&scoringMode=any-stage`);
        expect(l.status).toBe(200);
        expect(latest).toHaveBeenCalledWith(expect.objectContaining({ basis: 'latest', scoringMode: 'any-stage' }));
        expect(executions).not.toHaveBeenCalled();

        latest.mockClear();
        await request(createApp()).get(`/api/analytics${path}`);
        expect(executions).toHaveBeenCalledTimes(1);
        expect(latest).not.toHaveBeenCalled();

        const bad = await request(createApp()).get(`/api/analytics${path}?basis=bogus`);
        expect(bad.status).toBe(400);
      });
    }

    it('/technique-outcomes always uses the latest method and ignores basis', async () => {
      mockTechniqueOutcomes.mockResolvedValue([{ technique: 'T1059', protected: 1, detected: 0, unprotected: 0, lastTestedAt: '2025-01-01T00:00:00.000Z' }]);
      const res = await request(createApp()).get('/api/analytics/technique-outcomes?from=now-30d&org=o1&scoringMode=any-stage');
      expect(res.status).toBe(200);
      expect(res.body).toEqual([{ technique: 'T1059', protected: 1, detected: 0, unprotected: 0, lastTestedAt: '2025-01-01T00:00:00.000Z' }]);
      expect(mockTechniqueOutcomes).toHaveBeenCalledWith(expect.objectContaining({ from: 'now-30d', org: 'o1' }));

      for (const basis of ['executions', 'bogus']) {
        const r = await request(createApp()).get(`/api/analytics/technique-outcomes?basis=${basis}`);
        expect(r.status).toBe(200);
      }
      expect(mockTechniqueOutcomes).toHaveBeenCalledTimes(3);
    });

    it('/test-results forwards the usual filters (not just org)', async () => {
      mockTestResults.mockResolvedValue([]);
      const res = await request(createApp()).get('/api/analytics/test-results?org=o1&threatActors=APT29&categories=intel-driven');
      expect(res.status).toBe(200);
      expect(mockTestResults).toHaveBeenCalledWith(expect.objectContaining({ org: 'o1', threatActors: 'APT29', categories: 'intel-driven' }));
    });

    it('/test-results returns the per-test fleet results for the org', async () => {
      const body = [{ testUuid: 'b1', pairCount: 2, protectedCount: 1, hostCount: 2, lastRunAt: '2025-01-12T00:00:00.000Z' }];
      mockTestResults.mockResolvedValue(body);
      const res = await request(createApp()).get('/api/analytics/test-results?org=o1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(body);
      expect(mockTestResults).toHaveBeenCalledWith(expect.objectContaining({ org: 'o1' }));
    });

    it('/test-results/:uuid/stages rejects a malformed test id', async () => {
      const res = await request(createApp()).get('/api/analytics/test-results/not-a-uuid/stages');
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(mockTestFleet).not.toHaveBeenCalled();
    });

    it('/test-results/:uuid/stages returns the per-stage fleet results for the org', async () => {
      const uuid = 'a1b2c3d4-0000-4000-8000-000000000001';
      const body = { headline: { hostCount: 1, pairCount: 1, stoppedCount: 1, lastRunAt: '2025-01-12T00:00:00.000Z' }, stages: [], stoppedBeforeStage: 0 };
      mockTestFleet.mockResolvedValue(body);
      const res = await request(createApp()).get(`/api/analytics/test-results/${uuid}/stages?org=o1&threatActors=APT29`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(body);
      expect(mockTestFleet).toHaveBeenCalledWith(expect.anything(), uuid, expect.objectContaining({ org: 'o1', threatActors: 'APT29' }));
    });

    it('/test-results/:uuid/stages forwards an upper-case test id lower-cased', async () => {
      mockTestFleet.mockResolvedValue({ headline: { hostCount: 0, pairCount: 0, stoppedCount: 0, lastRunAt: null }, stages: [], stoppedBeforeStage: 0 });
      const res = await request(createApp()).get('/api/analytics/test-results/A1B2C3D4-0000-4000-8000-00000000000F/stages');
      expect(res.status).toBe(200);
      expect(mockTestFleet).toHaveBeenCalledWith(expect.anything(), 'a1b2c3d4-0000-4000-8000-00000000000f', expect.anything());
    });

    it('/chain-depth always uses the latest chain-depth method and ignores basis', async () => {
      const body = { chains: 1, buckets: [], endToEnd: 1, endToEndAlerted: 0, endToEndBundleNames: ['Chain One'] };
      mockChainDepth.mockResolvedValue(body);
      const res = await request(createApp()).get('/api/analytics/chain-depth?from=now-30d&org=o1&threatActors=APT29&bundleNames=Chain%20One');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(body);
      expect(mockChainDepth).toHaveBeenCalledWith(expect.objectContaining({ from: 'now-30d', org: 'o1', threatActors: 'APT29', bundleNames: 'Chain One' }));

      for (const basis of ['executions', 'bogus']) {
        const r = await request(createApp()).get(`/api/analytics/chain-depth?basis=${basis}`);
        expect(r.status).toBe(200);
      }
      expect(mockChainDepth).toHaveBeenCalledTimes(3);
    });

    it('/stage-coverage returns the stage coverage of the filtered chains and ignores basis', async () => {
      const group = { count: 0, bundleNames: [] };
      const body = {
        chains: 1, chainsProtected: 1, stagesRan: 3, blocked: 1, detected: 0, through: 2, coverage: 33.33,
        singleStage: { count: 1, bundleNames: ['Chain One'] }, depthNotTested: group, layered: group, noneCaught: group,
      };
      mockStageCoverage.mockResolvedValue(body);
      const res = await request(createApp()).get('/api/analytics/stage-coverage?from=now-30d&org=o1&threatActors=APT29&bundleNames=Chain%20One');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(body);
      expect(mockStageCoverage).toHaveBeenCalledWith(expect.objectContaining({ from: 'now-30d', org: 'o1', threatActors: 'APT29', bundleNames: 'Chain One' }));

      for (const basis of ['executions', 'bogus']) {
        const r = await request(createApp()).get(`/api/analytics/stage-coverage?basis=${basis}`);
        expect(r.status).toBe(200);
      }
      expect(mockStageCoverage).toHaveBeenCalledTimes(3);
    });

    it('advertises stageCoverage: true on the backend and false on serverless', async () => {
      const fs = await import('fs');
      expect(fs.readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')).toMatch(/stageCoverage:\s*true/);
      expect(fs.readFileSync(new URL('../../../../backend-serverless/src/app.ts', import.meta.url), 'utf8')).toMatch(/stageCoverage:\s*false/);
    });
  });

  describe('executions activity', () => {
    const body = { interval: 'day', timeZone: 'UTC', buckets: [] };
    const get = (query = '') => request(createApp()).get(`/api/analytics/executions/activity${query}`);

    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockExecutionsActivity.mockReset();
      mockExecutionsActivity.mockResolvedValue(body);
    });

    it('answers the buckets for the filter bar scope, in the caller\'s time zone', async () => {
      const res = await get('?from=now-30d&org=o1&hostnames=h1&tz=America/Santo_Domingo');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(body);
      expect(mockExecutionsActivity).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'now-30d', org: 'o1', hostnames: 'h1' }),
        'America/Santo_Domingo',
      );
    });

    it('cuts the buckets in UTC when no time zone is given', async () => {
      await get('?from=now-7d');
      expect(mockExecutionsActivity).toHaveBeenCalledWith(expect.objectContaining({ from: 'now-7d' }), 'UTC');
    });

    it.each([
      ['a zone the runtime does not know', '?tz=Mars/Olympus'],
      ['an empty one', '?tz='],
      ['one given twice', '?tz=UTC&tz=UTC'],
      ['one too long to be a zone', `?tz=${'A'.repeat(65)}`],
    ])('refuses %s', async (_name, query) => {
      const res = await get(query);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Invalid tz' });
      expect(mockExecutionsActivity).not.toHaveBeenCalled();
    });

    it('is not taken for a parameter of another executions route', async () => {
      const res = await get('?tz=UTC');
      expect(res.status).toBe(200);
      expect(mockGetPaginatedExecutions).not.toHaveBeenCalled();
      expect(mockGetGroupedPaginatedExecutions).not.toHaveBeenCalled();
    });

    // Keep this test last in the block: the limiter lives in the route module,
    // so its per-user count is shared by every test of this file.
    it('limits one user to a few requests per minute', async () => {
      const { HEAVY_READ_MAX_PER_MINUTE } = await import('../analytics.routes.js');
      expect(HEAVY_READ_MAX_PER_MINUTE).toBe(30);
      const statuses: number[] = [];
      for (let i = 0; i < HEAVY_READ_MAX_PER_MINUTE + 1; i++) statuses.push((await get()).status);
      expect(statuses).toContain(429);
      expect(statuses.filter((code) => code === 200).length).toBeLessThan(HEAVY_READ_MAX_PER_MINUTE);
      const limited = await get();
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ success: false, error: 'Too many requests, please try again later' });
      // Each limited route has a budget of its own.
      expect((await request(createApp()).get('/api/analytics/score-movement')).status).not.toBe(429);
    });
  });

  describe('coverage matrix', () => {
    const TEST = 'a0000000-1234-4abc-8def-000000000001';
    const body = { rows: 'tests', windowLabel: '30d', hosts: [], hostCount: 0, tests: [], testCount: 0, cellsIncluded: true, truncated: false };
    const get = (query = '') => request(createApp()).get(`/api/analytics/coverage-matrix${query}`);

    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockCoverageMatrix.mockResolvedValue(body);
    });

    it('returns rows = tests by default, with the filter bar scope', async () => {
      const res = await get('?from=now-30d&org=o1&hostnames=h1&threatActors=APT29');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(body);
      expect(mockCoverageMatrix).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'now-30d', org: 'o1', hostnames: 'h1', threatActors: 'APT29' }),
        { rows: 'tests' },
        { acceptedRisks: true },
      );
    });

    it('shows accepted risks only to a caller with analytics:risk:read', async () => {
      auth.riskRead = false;
      try {
        await get();
        await get('?rows=hosts&state=risk_accepted');
      } finally {
        auth.riskRead = true;
      }
      await get();

      expect(mockCoverageMatrix.mock.calls.map((c) => c[2])).toEqual([
        { acceptedRisks: false },
        { acceptedRisks: false },
        { acceptedRisks: true },
      ]);
    });

    it('pages rows = hosts: 25 a page by default, 100 at most, 1 at least', async () => {
      await get('?rows=hosts');
      await get('?rows=hosts&page=2&pageSize=500');
      await get('?rows=hosts&pageSize=0');

      expect(mockCoverageMatrix.mock.calls.map((c) => c[1])).toEqual([
        { rows: 'hosts', page: 1, pageSize: 25 },
        { rows: 'hosts', page: 2, pageSize: 100 },
        { rows: 'hosts', page: 1, pageSize: 1 },
      ]);
    });

    it('passes one test and one state to rows = hosts only', async () => {
      await get(`?rows=hosts&test=${TEST}&state=unprotected`);
      await get(`?rows=tests&test=${TEST}&state=unprotected`);

      expect(mockCoverageMatrix.mock.calls.map((c) => c[1])).toEqual([
        { rows: 'hosts', page: 1, pageSize: 25, testUuid: TEST, verdict: 'unprotected' },
        { rows: 'tests' },
      ]);
    });

    it.each([
      ['?rows=bogus', 'Invalid rows'],
      ['?rows=hosts&state=silent', 'Invalid state'],
      ['?state=bogus', 'Invalid state'],
      ['?rows=hosts&state=protected&state=detected', 'Invalid state'],
      ['?rows=hosts&test=../etc', 'Invalid test'],
      ['?rows=hosts&test=a&test=b', 'Invalid test'],
      ['?rows=hosts&page=0', 'Invalid page'],
      ['?rows=hosts&page=abc', 'Invalid page'],
      ['?rows=hosts&page=1.5', 'Invalid page'],
      ['?rows=hosts&page=1&page=2', 'Invalid page'],
      [`?rows=hosts&page=${'9'.repeat(30)}`, 'Invalid page'],
      ['?rows=hosts&pageSize=abc', 'Invalid pageSize'],
    ])('refuses %s with 400 and asks Elasticsearch nothing', async (query, error) => {
      const res = await get(query);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error });
      expect(mockCoverageMatrix).not.toHaveBeenCalled();
    });

    it('ignores the executions list\'s verdict filter, which the page sends with every request', async () => {
      // `verdict` belongs to /executions/paginated (protected, prevented, detected, silent); the matrix's own is `state`.
      for (const verdict of ['silent', 'prevented', 'bogus']) {
        const res = await get(`?rows=hosts&verdict=${verdict}`);
        expect(res.status).toBe(200);
      }
      expect(mockCoverageMatrix.mock.calls.map((c) => c[1])).toEqual(Array(3).fill({ rows: 'hosts', page: 1, pageSize: 25 }));
    });

    it('ignores basis and scoring mode, whatever they say', async () => {
      const res = await get('?basis=bogus&scoringMode=bogus');

      expect(res.status).toBe(200);
      const arg = mockCoverageMatrix.mock.calls[0][0];
      expect(arg.basis).toBeUndefined();
      expect(arg.scoringMode).toBe('any-stage');
    });

    it('advertises coverageMatrix: true on the backend and false on serverless', async () => {
      const fs = await import('fs');
      expect(fs.readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')).toMatch(/coverageMatrix:\s*true/);
      expect(fs.readFileSync(new URL('../../../../backend-serverless/src/app.ts', import.meta.url), 'utf8')).toMatch(/coverageMatrix:\s*false/);
    });
  });

  describe('score movement', () => {
    const get = (query = '') => request(createApp()).get(`/api/analytics/score-movement${query}`);

    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockScoreMovement.mockResolvedValue({ failures: { total: 0 } });
    });

    it('returns the service result', async () => {
      const res = await get('?from=now-30d&to=now');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ failures: { total: 0 } });
    });

    it('drops basis, keeps scoringMode at any-stage and passes the filter bar', async () => {
      await get('?basis=executions&scoringMode=all-stages&hostnames=h1');
      const params = mockScoreMovement.mock.calls[0][0];
      expect(params).toMatchObject({ hostnames: 'h1' });
      expect(params.basis).toBeUndefined();
      expect(params.scoringMode).toBe('any-stage');
    });

    it('advertises scoreMovement: true on the backend and false on serverless', async () => {
      const fs = await import('fs');
      expect(fs.readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')).toMatch(/scoreMovement:\s*true/);
      expect(fs.readFileSync(new URL('../../../../backend-serverless/src/app.ts', import.meta.url), 'utf8')).toMatch(/scoreMovement:\s*false/);
    });

    // Keep this test last in the block: the limiter lives in the route module,
    // so its per-user count is shared by every test of this file.
    it('limits one user to a few requests per minute', async () => {
      const { HEAVY_READ_MAX_PER_MINUTE } = await import('../analytics.routes.js');
      expect(HEAVY_READ_MAX_PER_MINUTE).toBe(30);
      const statuses: number[] = [];
      for (let i = 0; i < HEAVY_READ_MAX_PER_MINUTE + 1; i++) statuses.push((await get()).status);
      expect(statuses).toContain(429);
      expect(statuses.filter((code) => code === 200).length).toBeLessThan(HEAVY_READ_MAX_PER_MINUTE);
      const limited = await get();
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ success: false, error: 'Too many requests, please try again later' });
      // Each limited route has a budget of its own.
      expect((await request(createApp()).get('/api/analytics/coverage-matrix')).status).not.toBe(429);
    });
  });

  describe('executions exact test filter', () => {
    const TEST = 'a0000000-1234-4abc-8def-000000000001';

    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockGetPaginatedExecutions.mockResolvedValue({ data: [] });
      mockGetGroupedPaginatedExecutions.mockResolvedValue({ groups: [] });
    });

    it('passes testUuid to the flat and the grouped list', async () => {
      await request(createApp()).get(`/api/analytics/executions/paginated?testUuid=${TEST}&hostnames=h1`);
      await request(createApp()).get(`/api/analytics/executions/paginated?testUuid=${TEST}&grouped=true`);

      expect(mockGetPaginatedExecutions).toHaveBeenCalledWith(expect.objectContaining({ testUuid: TEST, hostnames: 'h1' }));
      expect(mockGetGroupedPaginatedExecutions).toHaveBeenCalledWith(expect.objectContaining({ testUuid: TEST }));
    });

    it.each(['../etc', 'not-a-uuid', ''])('refuses testUuid=%s unless it is absent', async (value) => {
      const res = await request(createApp()).get(`/api/analytics/executions/paginated?testUuid=${encodeURIComponent(value)}`);

      if (value === '') {
        expect(res.status).toBe(200);
        expect(mockGetPaginatedExecutions.mock.calls[0][0].testUuid).toBeUndefined();
      } else {
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ success: false, error: 'Invalid testUuid' });
        expect(mockGetPaginatedExecutions).not.toHaveBeenCalled();
      }
    });

    it('leaves testUuid undefined when absent', async () => {
      await request(createApp()).get('/api/analytics/executions/paginated');

      expect(mockGetPaginatedExecutions.mock.calls[0][0].testUuid).toBeUndefined();
    });
  });

  describe('outcome breakdown', () => {
    it('/outcome-breakdown returns the service result and does not pass basis', async () => {
      const body = { pairCount: 3, protected: 1, prevented: 1, detected: 0, silent: 1, noConclusive: 0, riskAccepted: 0, windowLabel: 'Last 30 days' };
      mockOutcomeBreakdown.mockResolvedValue(body);
      const res = await request(createApp()).get('/api/analytics/outcome-breakdown?basis=executions&org=o1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(body);
      const arg = mockOutcomeBreakdown.mock.calls[0][0];
      expect(arg).toEqual(expect.objectContaining({ org: 'o1' }));
      expect(arg.basis).toBeUndefined();
    });
  });

  describe('host-test matrix', () => {
    const cells = [{ hostname: 'h1', testName: 'T1', count: 2 }];

    it('returns the cells as a plain array, with no truncation header when complete', async () => {
      mockHostTestMatrix.mockResolvedValue({ cells, truncated: false });
      const res = await request(createApp()).get('/api/analytics/host-test-matrix?org=o1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(cells);
      expect(res.headers['x-result-truncated']).toBeUndefined();
    });

    it('flags a result cut at the page cap in a header, body unchanged', async () => {
      mockHostTestMatrix.mockResolvedValue({ cells, truncated: true });
      const res = await request(createApp()).get('/api/analytics/host-test-matrix?org=o1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(cells);
      expect(res.headers['x-result-truncated']).toBe('true');
    });
  });

  describe('executions verdict filter', () => {
    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockGetPaginatedExecutions.mockResolvedValue({ data: [] });
      mockGetGroupedPaginatedExecutions.mockResolvedValue({ groups: [] });
    });

    it('rejects an unknown verdict with 400', async () => {
      const res = await request(createApp()).get('/api/analytics/executions/paginated?verdict=bogus');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Invalid verdict' });
      expect(mockGetPaginatedExecutions).not.toHaveBeenCalled();
    });

    it('passes a valid verdict through (flat and grouped)', async () => {
      const flat = await request(createApp()).get('/api/analytics/executions/paginated?verdict=silent');
      expect(flat.status).toBe(200);
      expect(mockGetPaginatedExecutions).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'silent' }));
      const grouped = await request(createApp()).get('/api/analytics/executions/paginated?verdict=detected&grouped=true');
      expect(grouped.status).toBe(200);
      expect(mockGetGroupedPaginatedExecutions).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'detected' }));
    });

    it('leaves verdict undefined when absent', async () => {
      await request(createApp()).get('/api/analytics/executions/paginated');
      expect(mockGetPaginatedExecutions.mock.calls[0][0].verdict).toBeUndefined();
    });
  });

  describe('executions versionState filter', () => {
    const identity = (fingerprint: string) => ({ fingerprint, commit: `commit-of-${fingerprint}` });
    const useVersions = (entries: Array<[string, string]>) => {
      mockGetTestVersionsService.mockReturnValue({
        synced: vi.fn().mockResolvedValue(new Map(entries.map(([u, f]) => [u, identity(f)]))),
      });
    };

    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockGetPaginatedExecutions.mockResolvedValue({ data: [] });
      mockGetGroupedPaginatedExecutions.mockResolvedValue({ groups: [] });
      mockGetTestVersionsService.mockReset();
    });

    it('rejects an unknown versionState with 400', async () => {
      useVersions([['t1', 'f1']]);
      const res = await request(createApp()).get('/api/analytics/executions/paginated?versionState=bogus');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Invalid versionState' });
      expect(mockGetPaginatedExecutions).not.toHaveBeenCalled();
    });

    it('passes the state and the uuid -> current version map (flat and grouped)', async () => {
      useVersions([['t1', 'f1'], ['t2', 'f2']]);
      const flat = await request(createApp()).get('/api/analytics/executions/paginated?versionState=older');
      expect(flat.status).toBe(200);
      const arg = mockGetPaginatedExecutions.mock.calls[0][0];
      expect(arg.versionState).toBe('older');
      expect(arg.currentFingerprints).toEqual(new Map([['t1', { fingerprint: 'f1', commit: 'commit-of-f1' }], ['t2', { fingerprint: 'f2', commit: 'commit-of-f2' }]]));
      const grouped = await request(createApp()).get('/api/analytics/executions/paginated?versionState=current&grouped=true');
      expect(grouped.status).toBe(200);
      expect(mockGetGroupedPaginatedExecutions.mock.calls[0][0].versionState).toBe('current');
    });

    it('passes the map without the param, so rows carry version_state', async () => {
      useVersions([['t1', 'f1']]);
      await request(createApp()).get('/api/analytics/executions/paginated');
      const arg = mockGetPaginatedExecutions.mock.calls[0][0];
      expect(arg.versionState).toBeUndefined();
      expect(arg.currentFingerprints).toEqual(new Map([['t1', { fingerprint: 'f1', commit: 'commit-of-f1' }]]));
    });

    it('answers 503 for a versionState request when there is no versions service', async () => {
      mockGetTestVersionsService.mockReturnValue(undefined);
      const res = await request(createApp()).get('/api/analytics/executions/paginated?versionState=current');
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ success: false, error: 'Test versions are not available' });
      expect(mockGetPaginatedExecutions).not.toHaveBeenCalled();
    });

    it('without the param and without a service the list works and has no map', async () => {
      mockGetTestVersionsService.mockReturnValue(undefined);
      const res = await request(createApp()).get('/api/analytics/executions/paginated');
      expect(res.status).toBe(200);
      expect(mockGetPaginatedExecutions.mock.calls[0][0].currentFingerprints).toBeUndefined();
    });

    it('synced() rejecting: 503 with the param, a plain list without it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockGetTestVersionsService.mockReturnValue({ synced: vi.fn().mockRejectedValue(new Error('git failed')) });
      const withParam = await request(createApp()).get('/api/analytics/executions/paginated?versionState=older');
      expect(withParam.status).toBe(503);
      expect(withParam.body.error).toBe('Test versions are not available');
      const without = await request(createApp()).get('/api/analytics/executions/paginated');
      expect(without.status).toBe(200);
      expect(mockGetPaginatedExecutions.mock.calls[0][0].currentFingerprints).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.flat().join(' ')).not.toContain('git failed');
      warn.mockRestore();
    });

    it('GET /executions passes the map so recent rows carry version_state', async () => {
      useVersions([['t1', 'f1']]);
      mockGetRecentExecutions.mockResolvedValue([]);
      const res = await request(createApp()).get('/api/analytics/executions');
      expect(res.status).toBe(200);
      expect(mockGetRecentExecutions.mock.calls[0][0].currentFingerprints).toEqual(new Map([['t1', { fingerprint: 'f1', commit: 'commit-of-f1' }]]));
    });

    it('refuses to build a clause for more than 10,000 tests', async () => {
      useVersions(Array.from({ length: 10_001 }, (_, i): [string, string] => [`t${i}`, `f${i}`]));
      const res = await request(createApp()).get('/api/analytics/executions/paginated?versionState=older');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Too many tests to filter by version' });
      const ok = await request(createApp()).get('/api/analytics/executions/paginated');
      expect(ok.status).toBe(200);
    });

    it('accepts exactly 10,000 tests', async () => {
      useVersions(Array.from({ length: 10_000 }, (_, i): [string, string] => [`t${i}`, `f${i}`]));
      const res = await request(createApp()).get('/api/analytics/executions/paginated?versionState=current');
      expect(res.status).toBe(200);
    });
  });

  describe('basis dispatch', () => {
    beforeEach(() => {
      mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200' });
      mockGetDefenseScore.mockResolvedValue({ score: 70 });
      mockGetDefenseScoreLatest.mockResolvedValue({ score: 60, basis: 'latest' });
      mockGetDefenseScoreTrend.mockResolvedValue([]);
      mockGetDefenseScoreTrendRolling.mockResolvedValue([]);
      mockGetDefenseScoreTrendLatest.mockResolvedValue([]);
    });

    it('/defense-score with basis=bogus → 400', async () => {
      const res = await request(createApp()).get('/api/analytics/defense-score?basis=bogus');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid basis');
      expect(mockGetDefenseScore).not.toHaveBeenCalled();
      expect(mockGetDefenseScoreLatest).not.toHaveBeenCalled();
    });

    it('/defense-score/trend with basis=bogus → 400', async () => {
      const res = await request(createApp()).get('/api/analytics/defense-score/trend?basis=bogus');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid basis');
      expect(mockGetDefenseScoreTrend).not.toHaveBeenCalled();
      expect(mockGetDefenseScoreTrendRolling).not.toHaveBeenCalled();
      expect(mockGetDefenseScoreTrendLatest).not.toHaveBeenCalled();
    });

    it('/defense-score without basis calls the executions method', async () => {
      const res = await request(createApp()).get('/api/analytics/defense-score?from=now-7d');
      expect(res.status).toBe(200);
      expect(res.body.score).toBe(70);
      expect(mockGetDefenseScore).toHaveBeenCalledTimes(1);
      expect(mockGetDefenseScoreLatest).not.toHaveBeenCalled();
    });

    describe('the overrides in effect beside the score', () => {
      beforeEach(() => {
        confirming.on = true;
        mockGetOverridesInEffect.mockReset();
      });
      afterEach(() => { confirming.on = false; });

      it('is not asked for while confirming is off, and the answer is the score alone', async () => {
        confirming.on = false;
        mockGetOverridesInEffect.mockResolvedValue({ overrides: 2, setAside: 1 });
        const res = await request(createApp()).get('/api/analytics/defense-score?from=now-7d');
        expect(res.body).toEqual(await mockGetDefenseScore.mock.results[0].value);
        expect(mockGetOverridesInEffect).not.toHaveBeenCalled();
      });

      it('is added on both bases, for the same period and filters', async () => {
        mockGetOverridesInEffect.mockResolvedValue({ overrides: 2, setAside: 1 });
        const executions = await request(createApp()).get('/api/analytics/defense-score?from=now-7d&hostnames=WS-1');
        expect(executions.body).toMatchObject({ score: 70, confirmed: { overrides: 2, setAside: 1 } });
        expect(mockGetOverridesInEffect).toHaveBeenLastCalledWith(expect.objectContaining({ from: 'now-7d', hostnames: 'WS-1' }));
        const latest = await request(createApp()).get('/api/analytics/defense-score?basis=latest&from=now-30d');
        expect(latest.body.confirmed).toEqual({ overrides: 2, setAside: 1 });
        expect(mockGetOverridesInEffect).toHaveBeenLastCalledWith(mockGetDefenseScoreLatest.mock.calls.at(-1)![0]);
      });

      it('adds nothing where none is in effect', async () => {
        mockGetOverridesInEffect.mockResolvedValue(null);
        const res = await request(createApp()).get('/api/analytics/defense-score?from=now-7d');
        expect(res.status).toBe(200);
        expect(res.body).not.toHaveProperty('confirmed');
      });

      it('never costs the score: a count that cannot be read is left out', async () => {
        mockGetOverridesInEffect.mockRejectedValue(new Error('no living connections'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const res = await request(createApp()).get('/api/analytics/defense-score?from=now-7d');
        expect([res.status, res.body.score]).toEqual([200, 70]);
        expect(res.body).not.toHaveProperty('confirmed');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not count the overrides in effect'));
        warn.mockRestore();
      });
    });

    it('defaults scoringMode to any-stage, the rule the dashboard uses', async () => {
      await request(createApp()).get('/api/analytics/defense-score?from=now-7d');
      expect(mockGetDefenseScore).toHaveBeenCalledWith(expect.objectContaining({ scoringMode: 'any-stage' }));
      await request(createApp()).get('/api/analytics/defense-score?basis=latest&scoringMode=');
      expect(mockGetDefenseScoreLatest).toHaveBeenCalledWith(expect.objectContaining({ scoringMode: 'any-stage' }), expect.anything());
    });

    it('passes scoringMode=all-stages through', async () => {
      await request(createApp()).get('/api/analytics/defense-score?scoringMode=all-stages');
      expect(mockGetDefenseScore).toHaveBeenCalledWith(expect.objectContaining({ scoringMode: 'all-stages' }));
    });

    it('/defense-score/by-technique stays per-stage unless any-stage is asked for', async () => {
      // A technique must not be marked protected because a sibling stage was.
      mockByTechnique.mockResolvedValue([]);
      await request(createApp()).get('/api/analytics/defense-score/by-technique?from=now-7d');
      expect(mockByTechnique).toHaveBeenLastCalledWith(expect.objectContaining({ scoringMode: 'all-stages' }));
      await request(createApp()).get('/api/analytics/defense-score/by-technique?scoringMode=any-stage');
      expect(mockByTechnique).toHaveBeenLastCalledWith(expect.objectContaining({ scoringMode: 'any-stage' }));
    });

    it('rejects an unknown scoringMode with 400', async () => {
      for (const q of ['scoringMode=bogus', 'scoringMode=any-stage&scoringMode=all-stages']) {
        const res = await request(createApp()).get(`/api/analytics/defense-score?${q}`);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Invalid scoringMode');
      }
      expect(mockGetDefenseScore).not.toHaveBeenCalled();
    });

    it('/defense-score with basis=executions calls the executions method', async () => {
      await request(createApp()).get('/api/analytics/defense-score?basis=executions');
      expect(mockGetDefenseScore).toHaveBeenCalledTimes(1);
      expect(mockGetDefenseScoreLatest).not.toHaveBeenCalled();
    });

    it('/defense-score with basis=latest calls getDefenseScoreLatest with the filter params', async () => {
      const res = await request(createApp()).get('/api/analytics/defense-score?basis=latest&from=now-30d&org=o1&scoringMode=any-stage');
      expect(res.status).toBe(200);
      expect(res.body.basis).toBe('latest');
      expect(mockGetDefenseScoreLatest).toHaveBeenCalledWith(expect.objectContaining({
        basis: 'latest', from: 'now-30d', org: 'o1', scoringMode: 'any-stage',
      }), { withNoConclusive: false });
      expect(mockGetDefenseScore).not.toHaveBeenCalled();
    });

    it('/defense-score?withNoConclusive=true asks for the no-conclusive pair count', async () => {
      await request(createApp()).get('/api/analytics/defense-score?basis=latest&from=now-30d&withNoConclusive=true');
      expect(mockGetDefenseScoreLatest).toHaveBeenCalledWith(expect.objectContaining({ basis: 'latest' }), { withNoConclusive: true });
    });

    it('/defense-score/trend without basis keeps the executions methods', async () => {
      await request(createApp()).get('/api/analytics/defense-score/trend?from=now-30d');
      expect(mockGetDefenseScoreTrend).toHaveBeenCalledTimes(1);
      await request(createApp()).get('/api/analytics/defense-score/trend?from=now-30d&windowDays=7');
      expect(mockGetDefenseScoreTrendRolling).toHaveBeenCalledWith(expect.objectContaining({ windowDays: 7 }));
      expect(mockGetDefenseScoreTrendLatest).not.toHaveBeenCalled();
    });

    it('/defense-score/trend with basis=latest ignores windowDays', async () => {
      await request(createApp()).get('/api/analytics/defense-score/trend?basis=latest&from=now-30d&windowDays=7');
      expect(mockGetDefenseScoreTrendLatest).toHaveBeenCalledTimes(1);
      expect(mockGetDefenseScoreTrendLatest.mock.calls[0][0].windowDays).toBeUndefined();
      expect(mockGetDefenseScoreTrendRolling).not.toHaveBeenCalled();
      expect(mockGetDefenseScoreTrend).not.toHaveBeenCalled();
    });
  });
});
