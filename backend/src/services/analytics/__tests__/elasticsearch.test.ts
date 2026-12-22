import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AnalyticsSettings, AnalyticsQueryParams, ExtendedAnalyticsQueryParams, PaginatedExecutionsParams } from '../../../types/analytics.js';
import { attackSimulationExclusions } from '../attack-simulation-filter.js';
import { edrDetectedTerms, edrOwnDetectedClause } from '../../outcomes/vendors.js';
import { EDR_PREVENTED_ERROR_STAGE } from '../../reports/stageOutcome.js';
import { versionStateClauses } from '../testVersionState.js';
import { AppError } from '../../../middleware/error.middleware.js';

/** The scored-results gate: a conclusive code, or an error stage the EDR's own alert says it stopped. */
const SCORED = { bool: { should: [{ terms: { 'event.ERROR': [101, 105, 126, 127] } }, EDR_PREVENTED_ERROR_STAGE], minimum_should_match: 1 } };

// ─── Mock setup ───────────────────────────────────────────────────
const mockSearch = vi.fn();
const mockCount = vi.fn();
const mockInfo = vi.fn();
const mockReindex = vi.fn();
const mockDeleteByQuery = vi.fn();
const mockIndicesExists = vi.fn();
const mockIndicesCreate = vi.fn();

vi.mock('@elastic/elasticsearch', () => ({
  Client: vi.fn().mockImplementation(function (this: any) {
    this.search = mockSearch;
    this.count = mockCount;
    this.info = mockInfo;
    this.reindex = mockReindex;
    this.deleteByQuery = mockDeleteByQuery;
    this.indices = {
      exists: mockIndicesExists,
      create: mockIndicesCreate,
    };
  }),
}));

// Mock the risk-acceptance service so buildDefenseScoreFilters doesn't
// trigger a real ES search for active acceptances. Returns no exclusions.
vi.mock('../../risk-acceptance/risk-acceptance.service.js', () => ({
  RiskAcceptanceService: vi.fn().mockImplementation(function (this: any) {
    this.buildExclusionFilter = vi.fn().mockResolvedValue(null);
    this.invalidateCache = vi.fn();
  }),
}));

const { ElasticsearchService, resolveErrorName, ERROR_CODE_MAP, sortBundleMembers, pairTestUuid, COMPOSITE_MAX_PAGES } =
  await import('../elasticsearch.js');

// ─── Helpers ──────────────────────────────────────────────────────
function makeSettings(overrides?: Partial<AnalyticsSettings>): AnalyticsSettings {
  return {
    connectionType: 'direct',
    node: 'http://localhost:9200',
    apiKey: 'test-key',
    indexPattern: 'f0rtika-*',
    configured: true,
    ...overrides,
  };
}

function makeParams(
  overrides?: Partial<AnalyticsQueryParams> & Partial<ExtendedAnalyticsQueryParams>,
): AnalyticsQueryParams & Partial<ExtendedAnalyticsQueryParams> {
  return { from: '2025-01-01T00:00:00Z', to: '2025-01-31T23:59:59Z', ...overrides };
}

function esSearchResponse({ total = 0, aggs = {}, hits = [] }: {
  total?: number | { value: number; relation: string };
  aggs?: Record<string, unknown>;
  hits?: unknown[];
}) {
  return {
    hits: {
      total: typeof total === 'number' ? { value: total, relation: 'eq' } : total,
      hits: hits.map(h => (typeof h === 'object' && h !== null && '_source' in (h as any) ? h : { _source: h })),
    },
    aggregations: aggs,
  };
}

function esCountResponse(count: number) {
  return { count };
}

function makeScoreBuckets(items: { key: string; total: number; protected: number }[]) {
  return items.map(i => ({ key: i.key, doc_count: i.total, protected: { doc_count: i.protected } }));
}

function makeDateBuckets(items: {
  key: number; key_as_string: string; total: number; protected?: number;
  errors?: number; conclusive?: number;
}[]) {
  return items.map(i => ({
    key: i.key,
    key_as_string: i.key_as_string,
    doc_count: i.total,
    protected: { doc_count: i.protected ?? 0 },
    errors: { doc_count: i.errors ?? 0 },
    conclusive: { doc_count: i.conclusive ?? 0 },
  }));
}

function makeHitSource(overrides?: Record<string, unknown>) {
  return {
    'f0rtika.test_uuid': 'uuid-001',
    'f0rtika.test_name': 'Test Alpha',
    'routing.hostname': 'host-a',
    'f0rtika.is_protected': true,
    'routing.oid': ACME_ORG_UUID,
    'routing.event_time': '2025-01-15T12:00:00Z',
    'event.ERROR': 126,
    'f0rtika.error_name': 'ExecutionPrevented',
    ...overrides,
  };
}

function createService(settingsOverrides?: Partial<AnalyticsSettings>) {
  return new ElasticsearchService(makeSettings(settingsOverrides));
}

// ─── Tests ────────────────────────────────────────────────────────
// Org display names come from ORG_NAMES per deployment (services/analytics/orgNames.ts).
const ACME_ORG_UUID = 'aaaaaaaa-1111-4111-8111-111111111111';
const GLOBEX_ORG_UUID = 'bbbbbbbb-2222-4222-8222-222222222222';
const TEST_ORG_NAMES = JSON.stringify({
  [ACME_ORG_UUID]: { shortName: 'ACME', fullName: 'Acme Corporation' },
  [GLOBEX_ORG_UUID]: 'GLOBEX',
});

describe('elasticsearch.ts', () => {
  beforeEach(() => {
    vi.stubEnv('ORG_NAMES', TEST_ORG_NAMES);
    mockSearch.mockReset();
    mockCount.mockReset();
    mockInfo.mockReset();
    mockReindex.mockReset();
    mockDeleteByQuery.mockReset();
    mockIndicesExists.mockReset();
    mockIndicesCreate.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('sortBundleMembers', () => {
    const m = (control_validator?: string, control_id?: string) => ({ control_validator, control_id }) as any;
    const validators = (xs: any[]) => xs.map(x => x.control_validator);

    it('orders "Stage N" numerically, not lexically', () => {
      const out = sortBundleMembers([m('Stage 5'), m('Stage 1'), m('Stage 10'), m('Stage 2')]);
      expect(validators(out)).toEqual(['Stage 1', 'Stage 2', 'Stage 5', 'Stage 10']);
    });

    it('breaks duplicate stage numbers on control_id', () => {
      const out = sortBundleMembers([m('Stage 3', 'B'), m('Stage 3', 'A'), m('Stage 1', 'Z')]);
      expect(out.map(x => x.control_id)).toEqual(['Z', 'A', 'B']);
    });

    it('puts non-stage validators after stages, alphabetically', () => {
      const out = sortBundleMembers([m('Firewall'), m('Stage 2'), m('BitLocker')]);
      expect(validators(out)).toEqual(['Stage 2', 'BitLocker', 'Firewall']);
    });

    it('breaks ties on control_id and treats missing values as empty', () => {
      const out = sortBundleMembers([m('Firewall', 'CH-2'), m(undefined, 'Z'), m('Firewall', 'CH-1')]);
      expect(out.map(x => x.control_id)).toEqual(['Z', 'CH-1', 'CH-2']);
    });

    it('does not mutate its input', () => {
      const input = [m('Stage 2'), m('Stage 1')];
      sortBundleMembers(input);
      expect(validators(input)).toEqual(['Stage 2', 'Stage 1']);
    });
  });

  // ================================================================
  // Group 1: Pure exports
  // ================================================================
  describe('ERROR_CODE_MAP', () => {
    it('contains all 10 expected error codes', () => {
      expect(Object.keys(ERROR_CODE_MAP).map(Number).sort((a, b) => a - b))
        .toEqual([0, 1, 101, 105, 126, 127, 200, 259, 260, 999]);
    });

    it('has correct categories for each code', () => {
      expect(ERROR_CODE_MAP[101].category).toBe('failed');
      expect(ERROR_CODE_MAP[105].category).toBe('protected');
      expect(ERROR_CODE_MAP[126].category).toBe('protected');
      expect(ERROR_CODE_MAP[127].category).toBe('protected');
      expect(ERROR_CODE_MAP[0].category).toBe('inconclusive');
      expect(ERROR_CODE_MAP[999].category).toBe('error');
    });

    it('maps 260 (ASR pre-execution block) to a non-scoring inconclusive bucket', () => {
      // The agent reports 260 when the OS denies process creation before the
      // binary runs (Defender ASR 01443614). The technique was never evaluated,
      // so it must not count as protected or as a test error.
      expect(ERROR_CODE_MAP[260].category).toBe('inconclusive');
    });
  });

  describe('resolveErrorName', () => {
    it('resolves known code to canonical name', () => {
      expect(resolveErrorName(126)).toBe('ExecutionPrevented');
    });

    it('resolves 260 to BlockedPreExecution', () => {
      expect(resolveErrorName(260)).toBe('BlockedPreExecution');
    });

    it('falls back to storedName for unknown code', () => {
      expect(resolveErrorName(42, 'CustomError')).toBe('CustomError');
    });

    it('returns Unknown (code) when no mapping and no storedName', () => {
      expect(resolveErrorName(42)).toBe('Unknown (42)');
    });

    it('returns Unknown (?) when code is undefined', () => {
      expect(resolveErrorName(undefined)).toBe('Unknown (?)');
    });
  });

  // ================================================================
  // Group 2: Constructor
  // ================================================================
  describe('constructor', () => {
    it('creates client with cloud config', () => {
      const svc = createService({ connectionType: 'cloud', cloudId: 'my-cloud:abc', apiKey: 'key' });
      expect(svc).toBeDefined();
    });

    it('creates client with direct + apiKey config', () => {
      const svc = createService({ connectionType: 'direct', node: 'http://es:9200', apiKey: 'k' });
      expect(svc).toBeDefined();
    });

    it('creates client with direct + username/password config', () => {
      const svc = createService({ connectionType: 'direct', node: 'http://es:9200', apiKey: undefined, username: 'user', password: 'pass' });
      expect(svc).toBeDefined();
    });

    it('throws when no cloud/no node', () => {
      expect(() => createService({ connectionType: 'direct', node: undefined, cloudId: undefined }))
        .toThrow('Invalid Elasticsearch configuration');
    });
  });

  // ================================================================
  // Group 3: testConnection
  // ================================================================
  describe('testConnection', () => {
    it('returns ES version string', async () => {
      mockInfo.mockResolvedValue({ version: { number: '8.17.0' } });
      const svc = createService();
      expect(await svc.testConnection()).toBe('8.17.0');
    });

    it('propagates connection errors', async () => {
      mockInfo.mockRejectedValue(new Error('ECONNREFUSED'));
      const svc = createService();
      await expect(svc.testConnection()).rejects.toThrow('ECONNREFUSED');
    });
  });

  // ================================================================
  // Group 4: getDefenseScore (Pattern 1 — Score Aggregation)
  // ================================================================
  describe('getDefenseScore', () => {
    it('requests uncapped totals (track_total_hits) so >10k docs do not clamp the denominator', async () => {
      // Without track_total_hits ES caps hits.total.value at 10,000 while the
      // combined/strict aggs keep counting — inflating the score past 100%
      // and driving unprotectedCount negative on large windows.
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 23741,
        aggs: { combined: { doc_count: 12515 }, strict: { doc_count: 12499 } },
      }));
      const svc = createService();
      await svc.getDefenseScore(makeParams());
      expect(mockSearch.mock.calls[0][0].track_total_hits).toBe(true);
    });

    it('computes 70.0 when 70/100 combined-protected (all via is_protected)', async () => {
      // combined=70 (is_protected OR defender_detected), strict=70 (is_protected only)
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 100,
        aggs: { combined: { doc_count: 70 }, strict: { doc_count: 70 } },
      }));
      const svc = createService();
      const result = await svc.getDefenseScore(makeParams());
      expect(result.score).toBe(70);
      expect(result.protectedCount).toBe(70);   // strict count
      expect(result.detectedCount).toBe(0);      // combined - strict
      expect(result.unprotectedCount).toBe(30);  // total - combined
      expect(result.totalExecutions).toBe(100);
    });

    it('computes detectedCount when defender_detected adds coverage beyond is_protected', async () => {
      // 80 combined (70 is_protected + 10 defender_detected only), 70 strict
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 100,
        aggs: { combined: { doc_count: 80 }, strict: { doc_count: 70 } },
      }));
      const svc = createService();
      const result = await svc.getDefenseScore(makeParams());
      expect(result.score).toBe(80);
      expect(result.protectedCount).toBe(70);   // strict
      expect(result.detectedCount).toBe(10);     // combined - strict
      expect(result.unprotectedCount).toBe(20);  // total - combined
    });

    it('returns score=0 when 0 results', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 0, aggs: { combined: { doc_count: 0 }, strict: { doc_count: 0 } } }));
      const svc = createService();
      const result = await svc.getDefenseScore(makeParams());
      expect(result.score).toBe(0);
      expect(result.totalExecutions).toBe(0);
    });

    it('rounds to 2 decimal places (1/3 = 33.33)', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 3,
        aggs: { combined: { doc_count: 1 }, strict: { doc_count: 1 } },
      }));
      const svc = createService();
      const result = await svc.getDefenseScore(makeParams());
      expect(result.score).toBe(33.33);
    });

    it('handles numeric hits.total format (backward compat)', async () => {
      mockSearch.mockResolvedValue({
        hits: { total: 50, hits: [] },
        aggregations: { combined: { doc_count: 25 }, strict: { doc_count: 25 } },
      });
      const svc = createService();
      const result = await svc.getDefenseScore(makeParams());
      expect(result.score).toBe(50);
      expect(result.totalExecutions).toBe(50);
    });

    it('includes org filter when params.org is set', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 10, aggs: { combined: { doc_count: 5 }, strict: { doc_count: 5 } } }));
      const svc = createService();
      await svc.getDefenseScore(makeParams({ org: 'org-uuid' }));

      const callArg = mockSearch.mock.calls[0][0];
      const filters = callArg.query.bool.filter;
      expect(filters).toContainEqual({ term: { 'routing.oid': 'org-uuid' } });
    });

    it('defaults to now-7d when no from/to', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 5, aggs: { combined: { doc_count: 3 }, strict: { doc_count: 3 } } }));
      const svc = createService();
      await svc.getDefenseScore({});

      const callArg = mockSearch.mock.calls[0][0];
      const filters = callArg.query.bool.filter;
      expect(filters).toContainEqual({ range: { 'routing.event_time': { gte: 'now-7d' } } });
    });

    it('returns riskAcceptedCount=0 and realScore when no exclusions active', async () => {
      // combined=70, strict=65 → score=70, realScore=65
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 100,
        aggs: { combined: { doc_count: 70 }, strict: { doc_count: 65 } },
      }));
      const svc = createService();
      const result = await svc.getDefenseScore(makeParams());
      expect(result.riskAcceptedCount).toBe(0);
      expect(result.score).toBe(70);
      expect(result.realScore).toBe(65);
      // rawScore mirrors score when nothing is excluded
      expect(result.rawScore).toBe(70);
    });

    it('returns both adjusted and real scores when risk exclusions active', async () => {
      // Override the mock to return an exclusion filter
      const svc = createService();
      const riskSvc = (svc as any).getRiskAcceptanceService();
      riskSvc.buildExclusionFilter.mockResolvedValue({
        bool: { must_not: [{ term: { 'f0rtika.test_name': 'Excluded Test' } }] },
      });

      // First call: adjusted (with exclusion) → combined=80/90, strict=80/90
      // Second call: raw (without exclusion) → combined=80/100, strict=80/100
      mockSearch
        .mockResolvedValueOnce(esSearchResponse({ total: 90, aggs: { combined: { doc_count: 80 }, strict: { doc_count: 80 } } }))
        .mockResolvedValueOnce(esSearchResponse({ total: 100, aggs: { combined: { doc_count: 80 }, strict: { doc_count: 80 } } }));

      const result = await svc.getDefenseScore(makeParams());

      // Adjusted score: 80/90 = 88.89%
      expect(result.score).toBe(88.89);
      expect(result.protectedCount).toBe(80);   // adjusted strict
      expect(result.totalExecutions).toBe(90);

      // realProtectedCount uses raw combined (80)
      expect(result.realScore).toBe(88.89);     // adjustedStrict = 80/90
      expect(result.realProtectedCount).toBe(80); // raw.combinedProtected
      expect(result.realTotalExecutions).toBe(100);
      expect(result.riskAcceptedCount).toBe(10);

      // rawScore = raw.combinedProtected / raw.total = 80/100 = 80%
      // This is the "what would the score be without risk acceptance" value
      // surfaced as "actual: X%" on the headline tile.
      expect(result.rawScore).toBe(80);
      // Math sanity: rawScore < score when an unprotected doc was excluded
      expect(result.rawScore).toBeLessThan(result.score);
    });
  });

  // ================================================================
  // Group 5: getDefenseScoreTrend (Pattern 2 — Date Histogram)
  // ================================================================
  describe('getDefenseScoreTrend', () => {
    it('maps buckets to TrendDataPoint[]', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 0,
        aggs: {
          over_time: {
            buckets: makeDateBuckets([
              { key: 1704067200000, key_as_string: '2024-01-01', total: 10, protected: 7 },
              { key: 1704153600000, key_as_string: '2024-01-02', total: 20, protected: 18 },
            ]),
          },
        },
      }));

      const svc = createService();
      const result = await svc.getDefenseScoreTrend(makeParams());
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ timestamp: '2024-01-01', score: 70, total: 10, protected: 7 });
      expect(result[1]).toEqual({ timestamp: '2024-01-02', score: 90, total: 20, protected: 18 });
    });

    it('returns [] for empty buckets', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 0, aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      expect(await svc.getDefenseScoreTrend(makeParams())).toEqual([]);
    });

    it('date_histogram has extended_bounds from the query from up to now', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrend(makeParams({ from: 'now-7d', to: undefined }));
      expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
        .toEqual({ min: 'now-7d', max: 'now' });
    });

    it('All time: extended_bounds.min is clamped to to − 365d (no 26-year padding)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2025-01-20T12:00:00Z'));
      try {
        mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
        await createService().getDefenseScoreTrend(makeParams({ from: '2000-01-01T00:00:00.000Z', to: undefined }));
        expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
          .toEqual({ min: new Date(Date.parse('2025-01-20T12:00:00Z') - 365 * 86_400_000).toISOString(), max: 'now' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('a custom range under 365 days keeps its own extended_bounds.min', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      await createService().getDefenseScoreTrend(makeParams({ from: '2024-06-01T00:00:00Z', to: '2025-01-01T00:00:00Z' }));
      expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
        .toEqual({ min: '2024-06-01T00:00:00Z', max: '2025-01-01T00:00:00Z' });
    });

    it('returns score=0 for zero-count bucket (not NaN)', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 0,
        aggs: { over_time: { buckets: makeDateBuckets([{ key: 1, key_as_string: '2024-01-01', total: 0, protected: 0 }]) } },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreTrend(makeParams());
      expect(result[0].score).toBeNull();
    });

    it('uses provided interval param', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 0, aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrend(makeParams({ interval: 'week' }));

      const callArg = mockSearch.mock.calls[0][0];
      expect(callArg.aggs.over_time.date_histogram.calendar_interval).toBe('week');
    });

    it('defaults interval to day', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 0, aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrend(makeParams());

      const callArg = mockSearch.mock.calls[0][0];
      expect(callArg.aggs.over_time.date_histogram.calendar_interval).toBe('day');
    });

    it('includes realScore fields when risk exclusions active', async () => {
      const svc = createService();
      const riskSvc = (svc as any).getRiskAcceptanceService();
      riskSvc.buildExclusionFilter.mockResolvedValue({
        bool: { must_not: [{ term: { 'f0rtika.test_name': 'Excluded' } }] },
      });

      const adjustedBuckets = makeDateBuckets([
        { key: 1704067200000, key_as_string: '2024-01-01', total: 9, protected: 7 },
      ]);
      const rawBuckets = makeDateBuckets([
        { key: 1704067200000, key_as_string: '2024-01-01', total: 10, protected: 7 },
      ]);

      // First call: adjusted, Second call: raw
      mockSearch
        .mockResolvedValueOnce(esSearchResponse({ aggs: { over_time: { buckets: adjustedBuckets } } }))
        .mockResolvedValueOnce(esSearchResponse({ aggs: { over_time: { buckets: rawBuckets } } }));

      const result = await svc.getDefenseScoreTrend(makeParams());
      expect(result).toHaveLength(1);
      expect(result[0].score).toBe(77.78); // 7/9
      expect(result[0].realScore).toBe(70); // 7/10
      expect(result[0].realTotal).toBe(10);
      expect(result[0].realProtected).toBe(7);
    });

    it('adds attack-simulation exclusions to the filter when excludeCyberHygiene is set', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 0, aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrend(makeParams({ excludeCyberHygiene: true }));

      const callArg = mockSearch.mock.calls[0][0];
      const filters = callArg.query.bool.filter as any[];
      const attackSimClause = filters.find(
        (f) => f?.bool?.must_not && JSON.stringify(f.bool.must_not).includes('cyber-hygiene'),
      );
      expect(attackSimClause).toBeDefined();
      expect(attackSimClause.bool.must_not).toEqual(attackSimulationExclusions());
    });

    it('does NOT add attack-simulation exclusions by default', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 0, aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrend(makeParams());

      const callArg = mockSearch.mock.calls[0][0];
      const filters = callArg.query.bool.filter as any[];
      const hasAttackSim = filters.some(
        (f) => f?.bool?.must_not && JSON.stringify(f.bool.must_not).includes('cyber-hygiene'),
      );
      expect(hasAttackSim).toBe(false);
    });
  });

  // ================================================================
  // Group 6: getDefenseScoreTrendRolling (Pattern 3 — Rolling Window)
  // ================================================================
  describe('getDefenseScoreTrendRolling', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2025-01-20T12:00:00Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('date_histogram has extended_bounds up to now', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrendRolling(makeParams({ from: 'now-7d', to: undefined, windowDays: 7 }));
      expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
        .toEqual({ min: 'now-13d', max: 'now' });
    });

    it('any-stage path: date_histogram has extended_bounds up to now', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrendRolling(makeParams({ from: 'now-7d', to: undefined, windowDays: 7, scoringMode: 'any-stage' }));
      expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
        .toEqual({ min: 'now-13d', max: 'now' });
    });

    it('computeRollingWindow: empty window gives score null, not 0', async () => {
      const buckets = makeDateBuckets([
        { key: Date.parse('2025-01-18T00:00:00Z'), key_as_string: '2025-01-18', total: 0 },
        { key: Date.parse('2025-01-19T00:00:00Z'), key_as_string: '2025-01-19', total: 0 },
        { key: Date.parse('2025-01-20T00:00:00Z'), key_as_string: '2025-01-20', total: 0 },
      ]);
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets } } }));
      const svc = createService();
      const result = await svc.getDefenseScoreTrendRolling(makeParams({ from: 'now-2d', to: undefined, windowDays: 2 }));
      expect(result.length).toBeGreaterThan(0);
      for (const p of result) {
        expect(p.score).toBeNull();
        expect(p.total).toBe(0);
      }
    });

    it('computes rolling sum correctly over windowDays', async () => {
      // 3-day window, 4 buckets, from=2025-01-17 so all visible
      const buckets = makeDateBuckets([
        { key: Date.parse('2025-01-17T00:00:00Z'), key_as_string: '2025-01-17', total: 10, protected: 5 },
        { key: Date.parse('2025-01-18T00:00:00Z'), key_as_string: '2025-01-18', total: 10, protected: 8 },
        { key: Date.parse('2025-01-19T00:00:00Z'), key_as_string: '2025-01-19', total: 10, protected: 6 },
        { key: Date.parse('2025-01-20T00:00:00Z'), key_as_string: '2025-01-20', total: 10, protected: 9 },
      ]);
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets } } }));

      const svc = createService();
      const result = await svc.getDefenseScoreTrendRolling(makeParams({
        from: '2025-01-17T00:00:00Z',
        to: '2025-01-20T23:59:59Z',
        windowDays: 3,
      }));

      // Bucket[2] (Jan 19): window covers [17,18,19] → total=30, protected=19 → 63.33
      expect(result.length).toBeGreaterThanOrEqual(3);
      const jan19 = result.find(r => r.timestamp === '2025-01-19');
      expect(jan19).toBeDefined();
      expect(jan19!.total).toBe(30);
      expect(jan19!.protected).toBe(19);
      expect(jan19!.score).toBe(63.33);
    });

    it('filters out lookback-period points before displayFrom', async () => {
      // 3-day window with from=now-3d; ES gets extended range
      // First bucket is in lookback period → filtered out
      const buckets = makeDateBuckets([
        { key: Date.parse('2025-01-15T00:00:00Z'), key_as_string: '2025-01-15', total: 5, protected: 2 },
        { key: Date.parse('2025-01-16T00:00:00Z'), key_as_string: '2025-01-16', total: 5, protected: 3 },
        { key: Date.parse('2025-01-17T00:00:00Z'), key_as_string: '2025-01-17', total: 5, protected: 4 },
        { key: Date.parse('2025-01-18T00:00:00Z'), key_as_string: '2025-01-18', total: 5, protected: 5 },
        { key: Date.parse('2025-01-19T00:00:00Z'), key_as_string: '2025-01-19', total: 5, protected: 5 },
        { key: Date.parse('2025-01-20T00:00:00Z'), key_as_string: '2025-01-20', total: 5, protected: 5 },
      ]);
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets } } }));

      const svc = createService();
      const result = await svc.getDefenseScoreTrendRolling(makeParams({
        from: 'now-3d',
        windowDays: 3,
      }));

      // now-3d from Jan 20 = Jan 17 cutoff. Points before Jan 17 should be excluded
      const timestamps = result.map(r => r.timestamp);
      expect(timestamps).not.toContain('2025-01-15');
      expect(timestamps).not.toContain('2025-01-16');
    });

    it('defaults windowDays to 7', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreTrendRolling(makeParams({ from: undefined, to: undefined }));

      // Extended date range: default 7d + windowDays(7) - 1 = 13d
      const callArg = mockSearch.mock.calls[0][0];
      const dateFilter = callArg.query.bool.filter.find(
        (f: any) => f.range?.['routing.event_time']
      );
      expect(dateFilter.range['routing.event_time'].gte).toBe('now-13d');
    });

    it('handles empty buckets gracefully', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      const result = await svc.getDefenseScoreTrendRolling(makeParams({ from: 'now-7d' }));
      expect(result).toEqual([]);
    });

    it('returns score=null for all-zero window', async () => {
      const buckets = makeDateBuckets([
        { key: Date.parse('2025-01-19T00:00:00Z'), key_as_string: '2025-01-19', total: 0, protected: 0 },
        { key: Date.parse('2025-01-20T00:00:00Z'), key_as_string: '2025-01-20', total: 0, protected: 0 },
      ]);
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets } } }));

      const svc = createService();
      const result = await svc.getDefenseScoreTrendRolling(makeParams({ from: 'now-3d', windowDays: 2 }));
      for (const point of result) {
        expect(point.score).toBeNull();
      }
    });

    describe('extendDateRange (tested via rolling queries)', () => {
      it('extends now-Xd format', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
        const svc = createService();
        await svc.getDefenseScoreTrendRolling(makeParams({ from: 'now-10d', windowDays: 5 }));

        const callArg = mockSearch.mock.calls[0][0];
        const dateFilter = callArg.query.bool.filter.find(
          (f: any) => f.range?.['routing.event_time']
        );
        // 10 + 5 - 1 = 14
        expect(dateFilter.range['routing.event_time'].gte).toBe('now-14d');
      });

      it('extends ISO date by subtracting windowDays-1', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
        const svc = createService();
        await svc.getDefenseScoreTrendRolling(makeParams({
          from: '2025-01-15T00:00:00Z',
          windowDays: 4,
        }));

        const callArg = mockSearch.mock.calls[0][0];
        const dateFilter = callArg.query.bool.filter.find(
          (f: any) => f.range?.['routing.event_time']
        );
        // Jan 15 - 3 days = Jan 12
        const gte = dateFilter.range['routing.event_time'].gte;
        expect(new Date(gte).getUTCDate()).toBe(12);
      });

      it('falls back to default when no from', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
        const svc = createService();
        await svc.getDefenseScoreTrendRolling(makeParams({ from: undefined, windowDays: 5 }));

        const callArg = mockSearch.mock.calls[0][0];
        const dateFilter = callArg.query.bool.filter.find(
          (f: any) => f.range?.['routing.event_time']
        );
        // default: 7 + 5 - 1 = 11
        expect(dateFilter.range['routing.event_time'].gte).toBe('now-11d');
      });
    });
  });

  // ================================================================
  // Group 7: getDefenseScoreByTest (Pattern 4 — Terms Breakdown)
  // ================================================================
  describe('getDefenseScoreByTest', () => {
    it('maps to BreakdownItem[] sorted by score desc', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_test: {
            buckets: makeScoreBuckets([
              { key: 'Test A', total: 10, protected: 5 },
              { key: 'Test B', total: 10, protected: 9 },
            ]),
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByTest(makeParams());
      expect(result[0].name).toBe('Test B');
      expect(result[0].score).toBe(90);
      expect(result[1].name).toBe('Test A');
      expect(result[1].score).toBe(50);
    });

    it('returns [] for empty buckets', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { by_test: { buckets: [] } } }));
      const svc = createService();
      expect(await svc.getDefenseScoreByTest(makeParams())).toEqual([]);
    });

    it('rounds score to 2 decimal places', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: { by_test: { buckets: makeScoreBuckets([{ key: 'T', total: 3, protected: 1 }]) } },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByTest(makeParams());
      expect(result[0].score).toBe(33.33);
    });

    it('respects limit param for terms size', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { by_test: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreByTest(makeParams({ limit: 10 }));

      const callArg = mockSearch.mock.calls[0][0];
      expect(callArg.aggs.by_test.terms.size).toBe(10);
    });

    it('defaults terms size to 50', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { by_test: { buckets: [] } } }));
      const svc = createService();
      await svc.getDefenseScoreByTest(makeParams());

      const callArg = mockSearch.mock.calls[0][0];
      expect(callArg.aggs.by_test.terms.size).toBe(50);
    });
  });

  // ================================================================
  // Group 8: getRecentExecutions (Pattern 5 — Hit Mapping)
  // ================================================================
  describe('getRecentExecutions', () => {
    it('maps _source to TestExecution with all fields', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 1,
        hits: [makeHitSource()],
      }));
      const svc = createService();
      const result = await svc.getRecentExecutions(makeParams());
      expect(result).toHaveLength(1);
      expect(result[0].test_uuid).toBe('uuid-001');
      expect(result[0].test_name).toBe('Test Alpha');
      expect(result[0].hostname).toBe('host-a');
      expect(result[0].is_protected).toBe(true);
      expect(result[0].error_code).toBe(126);
      expect(result[0].error_name).toBe('ExecutionPrevented');
    });

    it('maps known org UUID to short name', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 1,
        hits: [makeHitSource({ 'routing.oid': ACME_ORG_UUID })],
      }));
      const svc = createService();
      const result = await svc.getRecentExecutions(makeParams());
      expect(result[0].org).toBe('ACME');
    });

    it('maps unknown org UUID to first 8 chars', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 1,
        hits: [makeHitSource({ 'routing.oid': 'abcdef01-2345-6789-abcd-ef0123456789' })],
      }));
      const svc = createService();
      const result = await svc.getRecentExecutions(makeParams());
      expect(result[0].org).toBe('abcdef01');
    });

    it('handles nested field format via getField', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 1,
        hits: [{
          f0rtika: { test_uuid: 'nested-uuid', test_name: 'Nested Test', is_protected: false },
          routing: { hostname: 'nested-host', oid: '', event_time: '2025-01-01' },
          event: { ERROR: 101 },
        }],
      }));
      const svc = createService();
      const result = await svc.getRecentExecutions(makeParams());
      expect(result[0].test_uuid).toBe('nested-uuid');
      expect(result[0].hostname).toBe('nested-host');
    });

    it('defaults missing fields to safe values', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ total: 1, hits: [{}] }));
      const svc = createService();
      const result = await svc.getRecentExecutions(makeParams());
      expect(result[0].test_name).toBe('Unknown Test');
      expect(result[0].hostname).toBe('Unknown');
      expect(result[0].test_uuid).toBe('');
    });

    it('resolves error_name via resolveErrorName', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 1,
        hits: [makeHitSource({ 'event.ERROR': 101, 'f0rtika.error_name': 'SomeLegacy' })],
      }));
      const svc = createService();
      const result = await svc.getRecentExecutions(makeParams());
      // Code 101 is known → returns canonical "Unprotected", not legacy stored name
      expect(result[0].error_name).toBe('Unprotected');
    });
  });

  // ================================================================
  // Group 9: Cardinality methods
  // ================================================================
  describe('getUniqueHostnames', () => {
    it('returns cardinality value', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: { unique_hostnames: { value: 42 } },
      }));
      const svc = createService();
      expect(await svc.getUniqueHostnames(makeParams())).toBe(42);
    });

    it('returns 0 when aggregation missing', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: {} }));
      const svc = createService();
      expect(await svc.getUniqueHostnames(makeParams())).toBe(0);
    });
  });

  describe('getUniqueTests', () => {
    it('counts tests, not stages: a stage uuid <bundle>::<control> counts as its bundle', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: { test_uuids: { buckets: ['b1::S1', 'b1::S2', 'b1::S3', 'b1', 't2', 'ch::CH-1', 'ch::CH-2'].map(key => ({ key: { uuid: key }, doc_count: 1 })) } },
      }));
      const svc = createService();
      expect(await svc.getUniqueTests(makeParams())).toBe(3);
      const callArg = mockSearch.mock.calls[0][0];
      expect(callArg.aggs.test_uuids.composite.sources).toEqual([{ uuid: { terms: { field: 'f0rtika.test_uuid' } } }]);
    });
  });

  // ================================================================
  // Group 10: getAvailableHostnames (Filter Dropdown)
  // ================================================================
  describe('getAvailableHostnames', () => {
    it('returns FilterOption[] from buckets', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          hostnames: { buckets: [{ key: 'host-a', doc_count: 10 }, { key: 'host-b', doc_count: 5 }] },
        },
      }));
      const svc = createService();
      const result = await svc.getAvailableHostnames(makeParams());
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ value: 'host-a', label: 'host-a', count: 10 });
    });

    it('skips date filter when no from/to', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { hostnames: { buckets: [] } } }));
      const svc = createService();
      await svc.getAvailableHostnames({});

      const callArg = mockSearch.mock.calls[0][0];
      const filters = callArg.query.bool.filter;
      // Should only have testDataFilter, no date range
      const hasDateRange = filters.some((f: any) => f.range?.['routing.event_time']);
      expect(hasDateRange).toBe(false);
    });

    it('applies date filter when from/to provided', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { hostnames: { buckets: [] } } }));
      const svc = createService();
      await svc.getAvailableHostnames(makeParams());

      const callArg = mockSearch.mock.calls[0][0];
      const filters = callArg.query.bool.filter;
      const hasDateRange = filters.some((f: any) => f.range?.['routing.event_time']);
      expect(hasDateRange).toBe(true);
    });

    it('works with params = undefined', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { hostnames: { buckets: [] } } }));
      const svc = createService();
      const result = await svc.getAvailableHostnames(undefined);
      expect(result).toEqual([]);
    });

    it('applies org filter when provided', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { hostnames: { buckets: [] } } }));
      const svc = createService();
      await svc.getAvailableHostnames(makeParams({ org: 'org-123' }));

      const callArg = mockSearch.mock.calls[0][0];
      const filters = callArg.query.bool.filter;
      expect(filters).toContainEqual({ term: { 'routing.oid': 'org-123' } });
    });
  });

  // ================================================================
  // Group 11: Severity/Error Dropdowns
  // ================================================================
  describe('getAvailableSeverities', () => {
    it('sorts by severity order and capitalizes label', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          severities: {
            buckets: [
              { key: 'low', doc_count: 5 },
              { key: 'critical', doc_count: 3 },
              { key: 'high', doc_count: 8 },
            ],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getAvailableSeverities(makeParams());
      expect(result[0].value).toBe('critical');
      expect(result[0].label).toBe('Critical');
      expect(result[1].value).toBe('high');
      expect(result[1].label).toBe('High');
      expect(result[2].value).toBe('low');
      expect(result[2].label).toBe('Low');
    });
  });

  describe('getAvailableErrorNames', () => {
    it('resolves error codes to canonical names', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          error_codes: { buckets: [{ key: 126, doc_count: 20 }, { key: 101, doc_count: 10 }] },
        },
      }));
      const svc = createService();
      const result = await svc.getAvailableErrorNames(makeParams());
      expect(result).toContainEqual(expect.objectContaining({ value: 'ExecutionPrevented', label: 'ExecutionPrevented' }));
      expect(result).toContainEqual(expect.objectContaining({ value: 'Unprotected', label: 'Unprotected' }));
    });
  });

  describe('getAvailableErrorCodes', () => {
    it('formats label as "code (Name)" and value as string', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          error_codes: { buckets: [{ key: 126, doc_count: 15 }] },
        },
      }));
      const svc = createService();
      const result = await svc.getAvailableErrorCodes(makeParams());
      expect(result[0].value).toBe('126');
      expect(result[0].label).toBe('126 (ExecutionPrevented)');
      expect(result[0].count).toBe(15);
    });

    it('sorts by count desc', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          error_codes: {
            buckets: [
              { key: 101, doc_count: 5 },
              { key: 126, doc_count: 20 },
            ],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getAvailableErrorCodes(makeParams());
      expect(result[0].count).toBeGreaterThanOrEqual(result[1].count);
    });
  });

  // ================================================================
  // Group 12: Complex Unique Methods
  // ================================================================
  describe('getOrganizations', () => {
    it('maps known UUID to shortName/fullName', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          orgs: { buckets: [{ key: ACME_ORG_UUID, doc_count: 100 }] },
        },
      }));
      const svc = createService();
      const result = await svc.getOrganizations();
      expect(result[0].shortName).toBe('ACME');
      expect(result[0].fullName).toBe('Acme Corporation');
    });

    it('falls back to substring for unknown UUID', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          orgs: { buckets: [{ key: 'abcdef01-xxxx-yyyy-zzzz-000000000000', doc_count: 10 }] },
        },
      }));
      const svc = createService();
      const result = await svc.getOrganizations();
      expect(result[0].shortName).toBe('abcdef01');
      expect(result[0].fullName).toBe('abcdef01-xxxx-yyyy-zzzz-000000000000');
    });
  });

  describe('getPaginatedExecutions', () => {
    function makePaginatedParams(overrides?: Partial<PaginatedExecutionsParams>): PaginatedExecutionsParams {
      return {
        from: '2025-01-01T00:00:00Z',
        to: '2025-01-31T23:59:59Z',
        page: 1,
        pageSize: 25,
        ...overrides,
      };
    }

    it('returns correct pagination metadata', async () => {
      mockCount.mockResolvedValue(esCountResponse(100));
      mockSearch.mockResolvedValue(esSearchResponse({ total: 100, hits: [] }));

      const svc = createService();
      const result = await svc.getPaginatedExecutions(makePaginatedParams({ page: 2, pageSize: 25 }));
      expect(result.pagination.totalItems).toBe(100);
      expect(result.pagination.totalPages).toBe(4);
      expect(result.pagination.hasNext).toBe(true);
      expect(result.pagination.hasPrevious).toBe(true);
      expect(result.pagination.page).toBe(2);
    });

    it('caps pageSize at 100', async () => {
      mockCount.mockResolvedValue(esCountResponse(0));
      mockSearch.mockResolvedValue(esSearchResponse({ hits: [] }));

      const svc = createService();
      await svc.getPaginatedExecutions(makePaginatedParams({ pageSize: 200 }));

      const searchCall = mockSearch.mock.calls[0][0];
      expect(searchCall.size).toBe(100);
    });

    it('defaults page=1 and pageSize=25', async () => {
      mockCount.mockResolvedValue(esCountResponse(50));
      mockSearch.mockResolvedValue(esSearchResponse({ hits: [] }));

      const svc = createService();
      const result = await svc.getPaginatedExecutions(makePaginatedParams({ page: undefined, pageSize: undefined }));
      expect(result.pagination.page).toBe(1);
      expect(result.pagination.pageSize).toBe(25);
    });

    it('computes correct from offset', async () => {
      mockCount.mockResolvedValue(esCountResponse(100));
      mockSearch.mockResolvedValue(esSearchResponse({ hits: [] }));

      const svc = createService();
      await svc.getPaginatedExecutions(makePaginatedParams({ page: 3, pageSize: 20 }));

      const searchCall = mockSearch.mock.calls[0][0];
      expect(searchCall.from).toBe(40); // (3-1) * 20
    });

    it('includes enriched fields in mapped data', async () => {
      mockCount.mockResolvedValue(esCountResponse(1));
      mockSearch.mockResolvedValue(esSearchResponse({
        total: 1,
        hits: [makeHitSource({
          'f0rtika.category': 'intel-driven',
          'f0rtika.subcategory': 'apt-simulation',
          'f0rtika.severity': 'critical',
          'f0rtika.tactics': ['TA0001'],
          'f0rtika.target': 'windows',
          'f0rtika.complexity': 'high',
          'f0rtika.threat_actor': 'APT29',
          'f0rtika.tags': ['ransomware'],
          'f0rtika.score': 9,
        })],
      }));

      const svc = createService();
      const result = await svc.getPaginatedExecutions(makePaginatedParams());
      const item = result.data[0];
      expect(item.category).toBe('intel-driven');
      expect(item.severity).toBe('critical');
      expect(item.threat_actor).toBe('APT29');
      expect(item.tags).toEqual(['ransomware']);
    });

    it('calls count then search', async () => {
      mockCount.mockResolvedValue(esCountResponse(0));
      mockSearch.mockResolvedValue(esSearchResponse({ hits: [] }));

      const svc = createService();
      await svc.getPaginatedExecutions(makePaginatedParams());

      expect(mockCount).toHaveBeenCalledTimes(1);
      expect(mockSearch).toHaveBeenCalledTimes(1);
    });
  });

  // ── Grouped paginated executions (terms agg + top_hits) ──
  describe('getGroupedPaginatedExecutions', () => {
    function makePaginatedParams(overrides?: Partial<PaginatedExecutionsParams>): PaginatedExecutionsParams {
      return {
        from: '2025-01-01T00:00:00Z',
        to: '2025-01-31T23:59:59Z',
        page: 1,
        pageSize: 25,
        ...overrides,
      };
    }

    function makeGroupedSearchResponse(buckets: any[], totalGroups: number) {
      return {
        hits: { total: { value: 0, relation: 'eq' }, hits: [] },
        aggregations: {
          total_groups: { value: totalGroups },
          display_groups: { buckets },
        },
      };
    }

    function makeGroupBucket(groupKey: string, memberSources: Record<string, unknown>[] = []) {
      return {
        key: groupKey,
        doc_count: memberSources.length,
        members: {
          hits: {
            hits: memberSources.map(src => ({ _source: src })),
          },
        },
        sort_value: { value: 1706745600000 },
      };
    }

    it('builds terms agg query with script, top_hits, and cardinality', async () => {
      mockCount.mockResolvedValue(esCountResponse(50));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([], 0));

      const svc = createService();
      await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      const searchCall = mockSearch.mock.calls[0][0];
      // size:0 — results come from agg buckets, not top-level hits
      expect(searchCall.size).toBe(0);
      // terms agg with Painless script
      expect(searchCall.aggs.display_groups.terms.script).toBeDefined();
      expect(searchCall.aggs.display_groups.terms.script.lang).toBe('painless');
      // top_hits sub-agg for member docs
      expect(searchCall.aggs.display_groups.aggs.members.top_hits).toBeDefined();
      expect(searchCall.aggs.display_groups.aggs.members.top_hits.size).toBe(100);
      // sort_value sub-agg for group ordering
      expect(searchCall.aggs.display_groups.aggs.sort_value.max.field).toBe('routing.event_time');
      // cardinality agg with same script for total group count
      expect(searchCall.aggs.total_groups.cardinality.script).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // Regression: two runs of the same bundle on the same host within the
    // same 30-min window must NOT merge into one group. The original group-
    // key script bucketed event_time as `epoch_ms / 1_800_000`, which made
    // any two runs that landed in the same half-hour collide. Field evidence
    // (see issue): two BlueHammer runs at 11:01:08Z and 11:08:30Z on the
    // same host produced one merged group of "6 stages" instead of two
    // separate groups of "3 stages" each. Fix: drop the bucket and key on
    // the exact event_time millis — bundles share `result.completed_at`
    // across all their controls, so members of one run still cluster.
    // -----------------------------------------------------------------------
    it('uses exact event_time millis (not a 30-min bucket) in the group key script', async () => {
      mockCount.mockResolvedValue(esCountResponse(0));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([], 0));

      const svc = createService();
      await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      const scriptSource: string = mockSearch.mock.calls[0][0].aggs.display_groups.terms.script.source;
      // Must include exact-millis access; must NOT divide by 1_800_000 (the
      // 30-min bucket window). The latter is the regression we're fixing.
      expect(scriptSource).toMatch(/toEpochMilli\(\)/);
      expect(scriptSource).not.toMatch(/1800000/);
      expect(scriptSource).not.toMatch(/1_800_000/);
    });

    it('returns correct pagination metadata', async () => {
      // 45 groups across 150 docs; page 2 of 25 per page = 2 total pages
      const buckets = Array.from({ length: 45 }, (_, i) =>
        makeGroupBucket(`standalone::uuid-${i}::host-a`, [makeHitSource()])
      );
      mockCount.mockResolvedValue(esCountResponse(150));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse(buckets, 45));

      const svc = createService();
      const result = await svc.getGroupedPaginatedExecutions(makePaginatedParams({ page: 2, pageSize: 25 }));

      expect(result.pagination.page).toBe(2);
      expect(result.pagination.pageSize).toBe(25);
      expect(result.pagination.totalGroups).toBe(45);
      expect(result.pagination.totalDocuments).toBe(150);
      expect(result.pagination.totalPages).toBe(2); // ceil(45/25)
      expect(result.pagination.hasNext).toBe(false);
      expect(result.pagination.hasPrevious).toBe(true);
      // Page 2 should return remaining 20 groups (sliced from index 25)
      expect(result.groups).toHaveLength(20);
    });

    it('returns bundle members in stage order with the first stage as representative', async () => {
      const mk = (validator: string) => makeHitSource({
        'f0rtika.is_bundle_control': true,
        'f0rtika.bundle_id': 'bundle-002',
        'f0rtika.control_validator': validator,
        'f0rtika.control_id': `id-${validator}`,
      });
      const bucket = makeGroupBucket('bundle::bundle-002::host-a::1', [
        mk('Stage 5'), mk('Stage 1'), mk('Stage 10'), mk('Stage 2'),
      ]);

      mockCount.mockResolvedValue(esCountResponse(4));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([bucket], 1));

      const svc = createService();
      const result = await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      expect(result.groups[0].members.map(m => m.control_validator))
        .toEqual(['Stage 1', 'Stage 2', 'Stage 5', 'Stage 10']);
      expect(result.groups[0].representative.control_validator).toBe('Stage 1');
    });

    it('maps control_description from f0rtika.control_description', async () => {
      const mk = (desc?: string) => makeHitSource({
        'f0rtika.is_bundle_control': true,
        'f0rtika.bundle_id': 'bundle-003',
        'f0rtika.control_validator': 'Stage 1',
        'f0rtika.control_id': 'id-1',
        ...(desc !== undefined ? { 'f0rtika.control_description': desc } : {}),
      });
      const bucket = makeGroupBucket('bundle::bundle-003::host-a::1', [mk('PowerShell recon')]);
      const bucket2 = makeGroupBucket('bundle::bundle-004::host-a::1', [mk()]);

      mockCount.mockResolvedValue(esCountResponse(2));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([bucket, bucket2], 2));

      const svc = createService();
      const result = await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      expect(result.groups[0].members[0].control_description).toBe('PowerShell recon');
      expect(result.groups[1].members[0].control_description).toBeUndefined();
    });

    it('maps standalone groups correctly', async () => {
      const source = makeHitSource();
      const bucket = makeGroupBucket('standalone::uuid-001::host-a', [source]);

      mockCount.mockResolvedValue(esCountResponse(1));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([bucket], 1));

      const svc = createService();
      const result = await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      expect(result.groups).toHaveLength(1);
      expect(result.groups[0].type).toBe('standalone');
      expect(result.groups[0].groupKey).toBe('standalone::uuid-001::host-a');
      expect(result.groups[0].members).toHaveLength(1);
      expect(result.groups[0].representative.test_uuid).toBe('uuid-001');
    });

    it('maps bundle groups with correct protected/unprotected counts', async () => {
      const ctrl1 = makeHitSource({
        'f0rtika.is_bundle_control': true,
        'f0rtika.bundle_id': 'bundle-001',
        'f0rtika.bundle_name': 'Cyber-Hygiene Bundle',
        'event.ERROR': 126, // protected
      });
      const ctrl2 = makeHitSource({
        'f0rtika.is_bundle_control': true,
        'f0rtika.bundle_id': 'bundle-001',
        'f0rtika.bundle_name': 'Cyber-Hygiene Bundle',
        'event.ERROR': 101, // unprotected
      });
      const ctrl3 = makeHitSource({
        'f0rtika.is_bundle_control': true,
        'f0rtika.bundle_id': 'bundle-001',
        'f0rtika.bundle_name': 'Cyber-Hygiene Bundle',
        'event.ERROR': 105, // protected
      });

      const bucket = makeGroupBucket('bundle::bundle-001::host-a', [ctrl1, ctrl2, ctrl3]);

      mockCount.mockResolvedValue(esCountResponse(3));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([bucket], 1));

      const svc = createService();
      const result = await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      expect(result.groups).toHaveLength(1);
      expect(result.groups[0].type).toBe('bundle');
      expect(result.groups[0].protectedCount).toBe(2);
      expect(result.groups[0].unprotectedCount).toBe(1);
      expect(result.groups[0].totalCount).toBe(3);
      expect(result.groups[0].members).toHaveLength(3);
    });

    it('a prevention flag on an errored sibling without its own stage action does not make the run Prevented', async () => {
      const completed = makeHitSource({
        'f0rtika.is_bundle_control': true,
        'f0rtika.bundle_id': 'bundle-001',
        'event.ERROR': 101,
        'f0rtika.defender_detected': true,
        'f0rtika.defender_stage_detected': true,
      });
      const erroredSibling = makeHitSource({
        'f0rtika.is_bundle_control': true,
        'f0rtika.bundle_id': 'bundle-001',
        'event.ERROR': 999,
        'f0rtika.defender_detected': true,
        'f0rtika.defender_prevented': true,
        'f0rtika.defender_stage_prevented': false,
        'f0rtika.defender_prevention_action': 'process_killed',
      });

      mockCount.mockResolvedValue(esCountResponse(2));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([makeGroupBucket('bundle::bundle-001::host-a', [completed, erroredSibling])], 1));

      const svc = createService();
      const result = await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      expect(result.groups[0].defenderDetected).toBe(true);
      expect(result.groups[0].defenderPrevented).toBe(false);
    });

    it('caps pageSize at 100 and reflects in terms agg size', async () => {
      mockCount.mockResolvedValue(esCountResponse(0));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([], 0));

      const svc = createService();
      await svc.getGroupedPaginatedExecutions(makePaginatedParams({ pageSize: 500 }));

      const searchCall = mockSearch.mock.calls[0][0];
      // page=1, capped pageSize=100 → terms.size = 1*100 = 100
      expect(searchCall.aggs.display_groups.terms.size).toBe(100);
    });

    it('over-fetches correct number of buckets for later pages', async () => {
      mockCount.mockResolvedValue(esCountResponse(0));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([], 0));

      const svc = createService();
      await svc.getGroupedPaginatedExecutions(makePaginatedParams({ page: 3, pageSize: 20 }));

      const searchCall = mockSearch.mock.calls[0][0];
      // page=3, pageSize=20 → terms.size = 3*20 = 60 (over-fetch to reach page 3)
      expect(searchCall.aggs.display_groups.terms.size).toBe(60);
    });

    it('returns empty groups for zero results', async () => {
      mockCount.mockResolvedValue(esCountResponse(0));
      mockSearch.mockResolvedValue(makeGroupedSearchResponse([], 0));

      const svc = createService();
      const result = await svc.getGroupedPaginatedExecutions(makePaginatedParams());

      expect(result.groups).toEqual([]);
      expect(result.pagination.totalGroups).toBe(0);
      expect(result.pagination.totalDocuments).toBe(0);
      expect(result.pagination.totalPages).toBe(0);
      expect(result.pagination.hasNext).toBe(false);
      expect(result.pagination.hasPrevious).toBe(false);
    });
  });

  // ── Extended filter building (via getPaginatedExecutions) ──
  describe('test version on executions', () => {
    const UUID = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';
    const current = new Map([[UUID, { fingerprint: 'fp-now', commit: null }]]);
    const versioned = (fp: string | undefined, extra: Record<string, unknown> = {}) => makeHitSource({
      'f0rtika.test_uuid': UUID,
      'f0rtika.test_version.built_at': '2026-11-01T00:00:00Z',
      'f0rtika.test_version.build_source': 'built',
      'f0rtika.test_version.commit': 'abc123',
      ...(fp ? { 'f0rtika.test_version.fingerprint': fp } : {}),
      ...extra,
    });
    const hits = (...sources: Array<Record<string, unknown>>) =>
      esSearchResponse({ hits: sources.map(_source => ({ _source })) });

    beforeEach(() => {
      mockCount.mockResolvedValue(esCountResponse(0));
    });

    it('flat rows carry test_version and the state', async () => {
      mockSearch.mockResolvedValue(hits(
        versioned('fp-now'), versioned('fp-old'), versioned(undefined), makeHitSource(),
      ));
      const rows = (await createService().getPaginatedExecutions({ page: 1, pageSize: 25, currentFingerprints: current })).data;
      expect(rows.map(r => r.version_state)).toEqual(['current', 'older', 'unknown', 'not_recorded']);
      expect(rows[0].test_version).toEqual({
        built_at: '2026-11-01T00:00:00Z', build_source: 'built', commit: 'abc123', commit_date: undefined, fingerprint: 'fp-now',
      });
      expect(rows[3].test_version).toBeUndefined();
    });

    it('a bundle control a::CH-1 uses uuid a', async () => {
      mockSearch.mockResolvedValue(hits(versioned('fp-now', {
        'f0rtika.test_uuid': `${UUID}::CH-1`, 'f0rtika.bundle_id': UUID, 'f0rtika.control_id': 'CH-1',
      })));
      const rows = (await createService().getPaginatedExecutions({ page: 1, pageSize: 25, currentFingerprints: current })).data;
      expect(rows[0].version_state).toBe('current');
    });

    it('a test not in the map is unknown', async () => {
      mockSearch.mockResolvedValue(hits(versioned('fp-now', { 'f0rtika.test_uuid': 'other-test' })));
      const rows = (await createService().getPaginatedExecutions({ page: 1, pageSize: 25, currentFingerprints: current })).data;
      expect(rows[0].version_state).toBe('unknown');
    });

    it('without a map rows carry test_version but no version_state', async () => {
      mockSearch.mockResolvedValue(hits(versioned('fp-now')));
      const rows = (await createService().getPaginatedExecutions({ page: 1, pageSize: 25 })).data;
      expect(rows[0].version_state).toBeUndefined();
      expect(rows[0].test_version?.fingerprint).toBe('fp-now');
    });

    it('grouped representative and members carry them', async () => {
      mockSearch.mockResolvedValue({
        hits: { hits: [], total: { value: 1 } },
        aggregations: {
          total_groups: { value: 1 },
          display_groups: { buckets: [{
            key: `bundle::${UUID}`,
            members: { hits: { hits: [
              { _source: versioned('fp-old', { 'f0rtika.test_uuid': `${UUID}::CH-1`, 'f0rtika.bundle_id': UUID, 'f0rtika.control_id': 'CH-1' }) },
              { _source: versioned('fp-now', { 'f0rtika.test_uuid': `${UUID}::CH-2`, 'f0rtika.bundle_id': UUID, 'f0rtika.control_id': 'CH-2' }) },
            ] } },
          }] },
        },
      });
      const res = await createService().getGroupedPaginatedExecutions({ page: 1, pageSize: 25, currentFingerprints: current });
      const g = res.groups[0];
      const byControl = Object.fromEntries(g.members.map(m => [m.control_id, m.version_state]));
      expect(byControl).toEqual({ 'CH-1': 'older', 'CH-2': 'current' });
      expect(g.representative.control_id).toBe('CH-1');
      expect(g.representative.version_state).toBe('older');
      expect(g.representative.test_version?.built_at).toBe('2026-11-01T00:00:00Z');
    });

    it('grouped count and search both carry the versionState clauses', async () => {
      mockSearch.mockResolvedValue({ hits: { hits: [], total: { value: 0 } }, aggregations: { total_groups: { value: 0 }, display_groups: { buckets: [] } } });
      const svc = createService();
      await svc.getGroupedPaginatedExecutions({ page: 1, pageSize: 25, versionState: 'older', currentFingerprints: current });
      const clauses = versionStateClauses('older', current);
      expect(mockCount.mock.calls[0][0].query.bool.filter).toEqual(expect.arrayContaining(clauses));
      expect(mockSearch.mock.calls[0][0].query.bool.filter).toEqual(expect.arrayContaining(clauses));
    });

    it('recent executions carry them too', async () => {
      mockSearch.mockResolvedValue(hits(versioned('fp-old')));
      const rows = await createService().getRecentExecutions({ currentFingerprints: current });
      expect(rows[0].version_state).toBe('older');
    });

    it('a row from the commit synced now is current although its fingerprint differs, and the filter says the same', async () => {
      // versioned() rows are at commit abc123; the fingerprint rule changed since they were written.
      const atCommit = new Map([[UUID, { fingerprint: 'fp-now', commit: 'abc123' }]]);
      mockSearch.mockResolvedValue(hits(versioned('fp-old-rule')));
      const svc = createService();
      const rows = await svc.getRecentExecutions({ currentFingerprints: atCommit });
      expect(rows[0].version_state).toBe('current');

      await svc.getPaginatedExecutions({ page: 1, pageSize: 25, versionState: 'current', currentFingerprints: atCommit });
      const filters = mockCount.mock.calls[0][0].query.bool.filter;
      const clauses = versionStateClauses('current', atCommit);
      expect(JSON.stringify(clauses)).toContain('"f0rtika.test_version.commit":"abc123"');
      expect(filters.slice(svc.buildExtendedFilters({}).length)).toEqual(clauses);
    });

    it.each(['older', 'current', 'unknown', 'not_recorded'] as const)('versionState=%s adds its clauses as filter context', async (state) => {
      mockSearch.mockResolvedValue(hits());
      const svc = createService();
      await svc.getPaginatedExecutions({ page: 1, pageSize: 25, versionState: state, currentFingerprints: current });
      const base = svc.buildExtendedFilters({}).length;
      const filters = mockCount.mock.calls[0][0].query.bool.filter;
      expect(filters.slice(base)).toEqual(versionStateClauses(state, current));
      expect(mockSearch.mock.calls[0][0].query.bool.filter).toEqual(filters);
    });

    it('adds nothing without versionState, and leaves the verdict clauses as they were', async () => {
      mockSearch.mockResolvedValue(hits());
      const svc = createService();
      await svc.getPaginatedExecutions({ page: 1, pageSize: 25, verdict: 'silent', currentFingerprints: current });
      const withoutMap = svc.buildExtendedFilters({ verdict: 'silent' });
      expect(mockCount.mock.calls[0][0].query.bool.filter).toEqual(withoutMap);
    });
  });

  describe('buildExtendedFilters (via getPaginatedExecutions)', () => {
    beforeEach(() => {
      mockCount.mockResolvedValue(esCountResponse(0));
      mockSearch.mockResolvedValue(esSearchResponse({ hits: [] }));
    });

    it('applies all filter params when provided', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({
        from: '2025-01-01', to: '2025-01-31',
        org: 'org-1', tests: 'TestA', techniques: 'T1055',
        hostnames: 'host1', categories: 'intel-driven',
        severities: 'critical', threatActors: 'APT29',
        tags: 'edr', errorNames: 'ExecutionPrevented',
        errorCodes: '126', result: 'protected',
      });

      const countCall = mockCount.mock.calls[0][0];
      const filters = countCall.query.bool.filter;
      // Should have: testData + date + org + tests + techniques + hostnames + categories
      //   + severities + threatActors + tags + errorNames + errorCodes + result
      expect(filters.length).toBeGreaterThanOrEqual(10);
    });

    it('keeps a filter value with an escaped comma whole (bundle, test, threat actor)', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({
        from: '2025-01-01', to: '2025-01-31',
        bundleNames: 'Intrusion: GPO-Driven\\, Living-off-the-Land,Other Bundle',
        tests: 'Discovery: Products\\, Accounts',
        threatActors: 'Actor\\, Inc',
      });

      const json = JSON.stringify(mockCount.mock.calls[0][0].query.bool.filter);
      expect(json).toContain(JSON.stringify({ term: { 'f0rtika.bundle_name': 'Intrusion: GPO-Driven, Living-off-the-Land' } }));
      expect(json).toContain(JSON.stringify({ term: { 'f0rtika.bundle_name': 'Other Bundle' } }));
      expect(json).toContain('Discovery: Products, Accounts');
      expect(json).toContain('Actor, Inc');
      expect(json).not.toContain('"Living-off-the-Land"');
    });

    it('skips null filters for empty/undefined params', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({ from: '2025-01-01', to: '2025-01-31' });

      const countCall = mockCount.mock.calls[0][0];
      const filters = countCall.query.bool.filter;
      // Only testData + date = 2 filters
      expect(filters).toHaveLength(2);
    });

    it('buildResultFilter: protected → terms [105,126,127]', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({
        from: '2025-01-01', to: '2025-01-31', result: 'protected',
      });

      const countCall = mockCount.mock.calls[0][0];
      const filters = countCall.query.bool.filter;
      expect(filters).toContainEqual({ terms: { 'event.ERROR': [105, 126, 127] } });
    });

    it('buildResultFilter: unprotected → term 101', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({
        from: '2025-01-01', to: '2025-01-31', result: 'unprotected',
      });

      const countCall = mockCount.mock.calls[0][0];
      const filters = countCall.query.bool.filter;
      expect(filters).toContainEqual({ term: { 'event.ERROR': 101 } });
    });

    it('buildResultFilter: inconclusive → must_not terms', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({
        from: '2025-01-01', to: '2025-01-31', result: 'inconclusive',
      });

      const countCall = mockCount.mock.calls[0][0];
      const filters = countCall.query.bool.filter;
      expect(filters).toContainEqual({
        bool: {
          must_not: [
            { terms: { 'event.ERROR': [101, 105, 126, 127] } },
            {
              bool: {
                filter: [{ term: { 'f0rtika.is_bundle_control': true } }, { term: { 'event.ERROR': 0 } }],
                should: [
                  { term: { 'f0rtika.skipped': true } },
                  { bool: { must_not: [{ term: { 'f0rtika.category': 'cyber-hygiene' } }] } },
                ],
                minimum_should_match: 1,
              },
            },
          ],
        },
      });
    });

    it('buildErrorNamesFilter: canonical names → error codes', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({
        from: '2025-01-01', to: '2025-01-31',
        errorNames: 'ExecutionPrevented,Unprotected',
      });

      const countCall = mockCount.mock.calls[0][0];
      const filters = countCall.query.bool.filter;
      expect(filters).toContainEqual(
        expect.objectContaining({ terms: { 'event.ERROR': expect.arrayContaining([126, 101]) } })
      );
    });

    it('buildErrorNamesFilter: unrecognized names → fallback to f0rtika.error_name', async () => {
      const svc = createService();
      await svc.getPaginatedExecutions({
        from: '2025-01-01', to: '2025-01-31',
        errorNames: 'UnknownCustomError',
      });

      const countCall = mockCount.mock.calls[0][0];
      const filters = countCall.query.bool.filter;
      expect(filters).toContainEqual({ term: { 'f0rtika.error_name': 'UnknownCustomError' } });
    });
  });

  describe('getDefenseScoreByCategoryWithSubcategories', () => {
    it('maps nested subcategory structure with scores', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_category: {
            buckets: [{
              key: 'intel-driven',
              doc_count: 20,
              protected: { doc_count: 15 },
              by_subcategory: {
                buckets: [
                  { key: 'apt-sim', doc_count: 12, protected: { doc_count: 10 } },
                  { key: 'ransomware', doc_count: 8, protected: { doc_count: 5 } },
                ],
              },
            }],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByCategoryWithSubcategories(makeParams());

      expect(result).toHaveLength(1);
      expect(result[0].category).toBe('intel-driven');
      expect(result[0].score).toBe(75);
      expect(result[0].subcategories).toHaveLength(2);
      // Subcategories sorted by count desc
      expect(result[0].subcategories[0].subcategory).toBe('apt-sim');
      expect(result[0].subcategories[0].count).toBe(12);
    });

    it('sorts categories by score desc', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_category: {
            buckets: [
              { key: 'low-score', doc_count: 10, protected: { doc_count: 2 }, by_subcategory: { buckets: [] } },
              { key: 'high-score', doc_count: 10, protected: { doc_count: 9 }, by_subcategory: { buckets: [] } },
            ],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByCategoryWithSubcategories(makeParams());
      expect(result[0].category).toBe('high-score');
      expect(result[1].category).toBe('low-score');
    });

    it('handles category with empty subcategories', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_category: {
            buckets: [{ key: 'cat', doc_count: 5, protected: { doc_count: 3 }, by_subcategory: { buckets: [] } }],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByCategoryWithSubcategories(makeParams());
      expect(result[0].subcategories).toEqual([]);
    });
  });

  describe('getThreatActorCoverage', () => {
    it('maps buckets with cardinality sub-agg (testCount)', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_threat_actor: {
            buckets: [{
              key: 'APT29',
              doc_count: 50,
              protected: { doc_count: 35 },
              unique_tests: { value: 12 },
            }],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getThreatActorCoverage(makeParams());
      expect(result[0].threatActor).toBe('APT29');
      expect(result[0].coverage).toBe(70);
      expect(result[0].testCount).toBe(12);
      expect(result[0].protectedCount).toBe(35);
      expect(result[0].totalExecutions).toBe(50);
    });

    it('sorts by totalExecutions desc', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_threat_actor: {
            buckets: [
              { key: 'A', doc_count: 10, protected: { doc_count: 5 }, unique_tests: { value: 3 } },
              { key: 'B', doc_count: 50, protected: { doc_count: 30 }, unique_tests: { value: 8 } },
            ],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getThreatActorCoverage(makeParams());
      expect(result[0].threatActor).toBe('B');
    });
  });

  describe('getErrorRate', () => {
    it('explicitly skipped controls and legacy skipped attack stages are not errors; exit 0 elsewhere still is', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { errors: { doc_count: 0 }, conclusive: { doc_count: 0 } } }));
      await createService().getErrorRate(makeParams());
      const errors = mockSearch.mock.calls[0][0].aggs.errors.filter.bool;
      expect(errors.filter).toContainEqual({ terms: { 'event.ERROR': [0, 1, 259, 999] } });
      // Explicitly skipped controls and legacy skipped attack stages are not test errors.
      expect(errors.must_not).toContainEqual({
        bool: {
          filter: [{ term: { 'f0rtika.is_bundle_control': true } }, { term: { 'event.ERROR': 0 } }],
          should: [
            { term: { 'f0rtika.skipped': true } },
            { bool: { must_not: [{ term: { 'f0rtika.category': 'cyber-hygiene' } }] } },
          ],
          minimum_should_match: 1,
        },
      });
      expect(errors.must_not).toContainEqual(EDR_PREVENTED_ERROR_STAGE);
    });

    it('computes errors/(errors+conclusive)*100 with rounding', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          errors: { doc_count: 15 },
          conclusive: { doc_count: 85 },
        },
      }));
      const svc = createService();
      const result = await svc.getErrorRate(makeParams());
      expect(result.errorRate).toBe(15);
      expect(result.errorCount).toBe(15);
      expect(result.conclusiveCount).toBe(85);
      expect(result.totalTestActivity).toBe(100);
    });

    it('returns errorRate=0 when 0 activity', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: { errors: { doc_count: 0 }, conclusive: { doc_count: 0 } },
      }));
      const svc = createService();
      const result = await svc.getErrorRate(makeParams());
      expect(result.errorRate).toBe(0);
      expect(result.totalTestActivity).toBe(0);
    });
  });

  describe('getExecutionActivity', () => {
    const FIXED_NOW = Date.UTC(2026, 9, 20, 15, 0, 0);
    const dayBucket = (iso: string, p: number, u: number, i: number) => ({
      key: Date.parse(iso), key_as_string: iso, doc_count: p + u + i,
      protected: { doc_count: p }, unprotected: { doc_count: u }, inconclusive: { doc_count: i },
    });
    /** One bundle run as the activity_runs composite returns it. */
    const run = (r: { bundle?: string; host: string; ts: string; stages: number; conclusive: number; protected: number; hygiene?: boolean }) => ({
      key: { oid: 'org-a', bundle: r.bundle ?? 'b1', host: r.host, ts: Date.parse(r.ts) },
      doc_count: r.stages,
      conclusive: { doc_count: r.conclusive },
      protected: { doc_count: r.protected },
      hygiene: { doc_count: r.hygiene ? r.stages : 0 },
    });

    /** Route by aggregation: the standalone/day search and the bundle-run composite pages. */
    function route(opts: { standalone?: unknown[]; runs?: unknown[][]; last?: string | null; endpoints?: number }) {
      const pages = [...(opts.runs ?? [[]])];
      mockSearch.mockImplementation(async (req: any) => {
        if (req.aggs?.activity_runs) {
          const p = (pages.shift() ?? []) as any[];
          return esSearchResponse({ aggs: { activity_runs: p.length ? { buckets: p, after_key: p[p.length - 1].key } : { buckets: [] } } });
        }
        const last = opts.last ?? null;
        return esSearchResponse({
          aggs: {
            standalone: { per_day: { buckets: opts.standalone ?? [] } },
            all_time: { org: { last: { value: last ? Date.parse(last) : null, value_as_string: last ?? undefined } } },
            last_7d: { doc_count: 0, endpoints: { value: opts.endpoints ?? 0 } },
          },
        });
      });
    }
    const daySearch = () => mockSearch.mock.calls.map(c => c[0]).find((r: any) => r.aggs?.standalone);
    const runSearches = () => mockSearch.mock.calls.map(c => c[0]).filter((r: any) => r.aggs?.activity_runs);

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('maps standalone results to zero-filled UTC days, oldest first, and computes 7d headlines', async () => {
      route({
        standalone: [dayBucket('2026-10-18T00:00:00.000Z', 3, 1, 2), dayBucket('2026-10-20T00:00:00.000Z', 5, 0, 0)],
        last: '2026-10-20T09:30:00.000Z',
        endpoints: 6,
      });
      const result = await createService().getExecutionActivity({ days: 14 });
      expect(result.days).toHaveLength(14);
      expect(result.days[0].date).toBe('2026-10-07');
      expect(result.days[13].date).toBe('2026-10-20');
      expect(result.days[11]).toEqual({ date: '2026-10-18', protected: 3, unprotected: 1, inconclusive: 2 });
      expect(result.days[12]).toEqual({ date: '2026-10-19', protected: 0, unprotected: 0, inconclusive: 0 });
      expect(result.days[13]).toEqual({ date: '2026-10-20', protected: 5, unprotected: 0, inconclusive: 0 });
      expect(result.lastExecutionAt).toBe('2026-10-20T09:30:00.000Z');
      expect(result.executions7d).toBe(11);
      expect(result.protectedPct7d).toBe(88.9); // 8 of 9 conclusive runs
      expect(result.endpointsTested7d).toBe(6);
    });

    it('counts a bundle run once, protected when any stage was blocked even if later stages ran', async () => {
      // A chain that keeps running after a block: stage 2 blocked, stages 1, 3, 4 = 101.
      route({
        runs: [[
          ...['h1', 'h2', 'h3'].map(host => run({ host, ts: '2026-10-19T10:00:00Z', stages: 4, conclusive: 4, protected: 1 })),
          run({ host: 'h4', ts: '2026-10-19T11:00:00Z', stages: 4, conclusive: 4, protected: 0 }),
        ]],
      });
      const result = await createService().getExecutionActivity({ days: 14 });
      expect(result.days[12]).toEqual({ date: '2026-10-19', protected: 3, unprotected: 1, inconclusive: 0 });
      expect(result.executions7d).toBe(4);
      expect(result.protectedPct7d).toBe(75);
    });

    it('a bundle run with no conclusive stage is inconclusive; a block plus a stage error is protected', async () => {
      route({
        runs: [[
          run({ host: 'h1', ts: '2026-10-20T08:00:00Z', stages: 3, conclusive: 0, protected: 0 }),
          run({ host: 'h2', ts: '2026-10-20T08:00:00Z', stages: 5, conclusive: 4, protected: 1 }),
        ]],
      });
      const result = await createService().getExecutionActivity({ days: 14 });
      expect(result.days[13]).toEqual({ date: '2026-10-20', protected: 1, unprotected: 0, inconclusive: 1 });
      expect(result.protectedPct7d).toBe(100);
    });

    it('a cyber-hygiene bundle run is protected only when every conclusive control passed', async () => {
      route({
        runs: [[
          run({ bundle: 'ch', host: 'h1', ts: '2026-10-20T08:00:00Z', stages: 35, conclusive: 35, protected: 35, hygiene: true }),
          run({ bundle: 'ch', host: 'h2', ts: '2026-10-20T08:00:00Z', stages: 35, conclusive: 35, protected: 22, hygiene: true }),
        ]],
      });
      const result = await createService().getExecutionActivity({ days: 14 });
      expect(result.days[13]).toEqual({ date: '2026-10-20', protected: 1, unprotected: 1, inconclusive: 0 });
    });

    it('adds bundle runs and standalone results on the same day; runs outside the bars are dropped', async () => {
      route({
        standalone: [dayBucket('2026-10-20T00:00:00.000Z', 1, 1, 0)],
        runs: [
          [run({ host: 'h1', ts: '2026-10-20T08:00:00Z', stages: 4, conclusive: 4, protected: 1 })],
          [run({ host: 'h2', ts: '2026-09-01T08:00:00Z', stages: 4, conclusive: 4, protected: 1 })],
        ],
      });
      const result = await createService().getExecutionActivity({ days: 14 });
      expect(result.days[13]).toEqual({ date: '2026-10-20', protected: 2, unprotected: 1, inconclusive: 0 });
      expect(result.executions7d).toBe(3);
    });

    it('returns null protectedPct7d with no conclusive runs, and null lastExecutionAt on an empty index', async () => {
      route({});
      const result = await createService().getExecutionActivity({});
      expect(result.days).toHaveLength(14);
      expect(result.days.every(d => d.protected === 0 && d.unprotected === 0 && d.inconclusive === 0)).toBe(true);
      expect(result.protectedPct7d).toBeNull();
      expect(result.lastExecutionAt).toBeNull();
      expect(result.executions7d).toBe(0);
      expect(result.endpointsTested7d).toBe(0);
    });

    it('reports an all-time lastExecutionAt even when the window is empty', async () => {
      route({ last: '2026-09-24T08:00:00.000Z' });
      const result = await createService().getExecutionActivity({});
      expect(result.lastExecutionAt).toBe('2026-09-24T08:00:00.000Z');
      expect(result.executions7d).toBe(0);
      // No org: the all-time filter is the counted filter without an org term.
      const allTimeFilter = daySearch().aggs.all_time.aggs.org.filter;
      expect(JSON.stringify(allTimeFilter)).not.toContain('routing.oid');
      expect(JSON.stringify(allTimeFilter)).toContain('f0rtika.test_uuid');
    });

    it('sends the day search with org + date filters, and bundle runs through one composite', async () => {
      route({});
      await createService().getExecutionActivity({ org: 'org-1', days: 14 });
      const arg = daySearch();
      expect(arg.size).toBe(0);
      const filters = arg.query.bool.filter;
      expect(filters).toContainEqual({ range: { 'routing.event_time': { gte: 'now-13d/d' } } });
      expect(JSON.stringify(filters)).toContain('{"term":{"routing.oid":"org-1"}}');
      // Per-day counts cover standalone results only; bundle docs come in as runs.
      expect(arg.aggs.standalone.filter).toEqual({ bool: { must_not: [{ exists: { field: 'f0rtika.bundle_id' } }] } });
      const dh = arg.aggs.standalone.aggs.per_day.date_histogram;
      expect(dh.calendar_interval).toBe('day');
      expect(dh.min_doc_count).toBe(0);
      expect(dh.extended_bounds).toEqual({ min: '2026-10-07', max: '2026-10-20' });
      expect(JSON.stringify(arg.aggs.standalone.aggs.per_day.aggs.protected)).toContain('f0rtika.crowdstrike_detected');
      expect(arg.aggs.standalone.aggs.per_day.aggs.inconclusive.filter.bool.must_not[0]).toEqual(SCORED);
      expect(arg.aggs.all_time.global).toEqual({});
      expect(JSON.stringify(arg.aggs.all_time.aggs.org.filter)).toContain('{"term":{"routing.oid":"org-1"}}');
      expect(arg.aggs.all_time.aggs.org.aggs.last.max.field).toBe('routing.event_time');
      expect(arg.aggs.last_7d.aggs.endpoints.cardinality.field).toBe('routing.hostname');

      const runs = runSearches()[0];
      expect(runs.query.bool.filter).toContainEqual({ exists: { field: 'f0rtika.bundle_id' } });
      expect(runs.query.bool.filter).toContainEqual({ range: { 'routing.event_time': { gte: 'now-13d/d' } } });
      expect(JSON.stringify(runs.query.bool.filter)).toContain('{"term":{"routing.oid":"org-1"}}');
      expect(runs.aggs.activity_runs.composite.sources).toEqual([
        { oid: { terms: { field: 'routing.oid', missing_bucket: true } } },
        { bundle: { terms: { field: 'f0rtika.bundle_id' } } },
        { host: { terms: { field: 'routing.hostname' } } },
        { ts: { terms: { field: 'routing.event_time' } } },
      ]);
      const sub = runs.aggs.activity_runs.aggs;
      expect(sub.conclusive.filter).toEqual(SCORED);
      expect(sub.hygiene.filter).toEqual({ term: { 'f0rtika.category': 'cyber-hygiene' } });
      // A run's verdict is chain-level: an alert naming the bundle counts (edrDetectedTerms).
      expect(sub.protected.filter.bool.filter[0]).toEqual(SCORED);
      expect(sub.protected.filter.bool.filter[1]).toEqual({
        bool: { should: [{ term: { 'f0rtika.is_protected': true } }, ...edrDetectedTerms()], minimum_should_match: 1 },
      });
    });

    it('counts only real test results: test data, no upload confirmations, no skipped bundle stages', async () => {
      route({});
      await createService().getExecutionActivity({ org: 'org-1', days: 14 });
      const arg = daySearch();
      const counted = arg.query.bool.filter.find((f: any) => f.bool?.must_not);
      expect(counted).toBeDefined();
      expect(counted.bool.filter).toContainEqual({
        bool: { must: [{ exists: { field: 'f0rtika.test_uuid' } }, { exists: { field: 'f0rtika.test_name' } }] },
      });
      expect(counted.bool.filter).toContainEqual({ term: { 'routing.oid': 'org-1' } });
      expect(counted.bool.must_not).toContainEqual({ term: { 'event.ERROR': 200 } });
      expect(counted.bool.must_not).toContainEqual({
        bool: { filter: [{ term: { 'f0rtika.is_bundle_control': true } }, { term: { 'event.ERROR': 0 } }] },
      });
      // lastExecutionAt ignores the window but applies the same counted filter; so do bundle runs.
      expect(arg.aggs.all_time.aggs.org.filter).toEqual(counted);
      expect(runSearches()[0].query.bool.filter).toContainEqual(counted);
    });

    it('defines got-through as conclusive and not protected, and the 7d window as the last 7 UTC days', async () => {
      route({});
      await createService().getExecutionActivity({ days: 14 });
      const arg = daySearch();
      const unprotected = arg.aggs.standalone.aggs.per_day.aggs.unprotected.filter.bool;
      expect(unprotected.filter).toEqual([SCORED]);
      expect(JSON.stringify(unprotected.must_not)).toContain('f0rtika.is_protected');
      expect(JSON.stringify(unprotected.must_not)).toContain('f0rtika.defender_detected');
      expect(JSON.stringify(unprotected.must_not)).toContain('f0rtika.crowdstrike_detected');
      expect(arg.aggs.last_7d.filter).toEqual({ range: { 'routing.event_time': { gte: 'now-6d/d' } } });
    });

    it('clamps days to 1-90 and falls back to 14 for non-finite input', async () => {
      route({});
      const svc = createService();
      expect((await svc.getExecutionActivity({ days: 500 })).days).toHaveLength(90);
      expect((await svc.getExecutionActivity({ days: 0 })).days).toHaveLength(1);
      expect((await svc.getExecutionActivity({ days: Number.NaN })).days).toHaveLength(14);
      // days < 7 still queries 7 days so the 7d headline numbers are complete
      mockSearch.mockClear();
      await svc.getExecutionActivity({ days: 3 });
      expect(daySearch().query.bool.filter).toContainEqual({ range: { 'routing.event_time': { gte: 'now-6d/d' } } });
    });

    it('counts runs across pages into their days (same totals as one run per bucket)', async () => {
      const day = (d: string, n: number, protectedStages: number, conclusive = 4) =>
        Array.from({ length: n }, (_, i) => run({ host: `h${d}-${i}`, ts: `2026-10-${d}T10:00:00Z`, stages: 4, conclusive, protected: protectedStages }));
      const all = [...day('18', 700, 1), ...day('19', 900, 0), ...day('20', 500, 0, 0)];
      // Full pages of 1,000 (the composite page size), then a short one.
      route({ runs: [all.slice(0, 1000), all.slice(1000, 2000), all.slice(2000)] });
      const result = await createService().getExecutionActivity({ days: 14 });
      expect(runSearches()).toHaveLength(3);
      expect(result.days[11]).toEqual({ date: '2026-10-18', protected: 700, unprotected: 0, inconclusive: 0 });
      expect(result.days[12]).toEqual({ date: '2026-10-19', protected: 0, unprotected: 900, inconclusive: 0 });
      expect(result.days[13]).toEqual({ date: '2026-10-20', protected: 0, unprotected: 0, inconclusive: 500 });
      expect(result.executions7d).toBe(2100);
      expect(result).not.toHaveProperty('truncated');
    });

    it('stops paging bundle runs at the page cap and says the counts are partial', async () => {
      // A source that never runs dry: every page is full and has an after_key.
      let page = 0;
      mockSearch.mockImplementation(async (req: any) => {
        if (req.aggs?.activity_runs) {
          page++;
          const size = req.aggs.activity_runs.composite.size as number;
          const buckets = Array.from({ length: size }, (_, i) =>
            run({ host: `h${page}-${i}`, ts: '2026-10-19T10:00:00Z', stages: 4, conclusive: 4, protected: 1 }));
          return esSearchResponse({ aggs: { activity_runs: { buckets, after_key: buckets[buckets.length - 1].key } } });
        }
        return esSearchResponse({ aggs: { standalone: { per_day: { buckets: [] } }, all_time: { org: { last: { value: null } } }, last_7d: { endpoints: { value: 0 } } } });
      });
      const result = await createService().getExecutionActivity({ days: 14 });
      expect(runSearches()).toHaveLength(COMPOSITE_MAX_PAGES);
      expect(result.truncated).toBe(true);
      expect(result.days[12].protected).toBe(COMPOSITE_MAX_PAGES * 1000);
    });

    it('answers repeated and concurrent calls for one organization and window from one set of searches', async () => {
      route({ runs: [[run({ host: 'h1', ts: '2026-10-19T10:00:00Z', stages: 4, conclusive: 4, protected: 1 })]] });
      const svc = createService();
      const [a, b] = await Promise.all([
        svc.getExecutionActivity({ org: 'org-1', days: 14 }),
        svc.getExecutionActivity({ org: 'org-1', days: 14 }),
      ]);
      const c = await svc.getExecutionActivity({ org: 'org-1', days: 14 });
      expect(b).toEqual(a);
      expect(c).toEqual(a);
      expect(a.days[12].protected).toBe(1);
      expect(mockSearch).toHaveBeenCalledTimes(2); // the day search + one composite page
    });

    it('keeps organizations, day counts and UTC days apart, and expires after the TTL', async () => {
      route({});
      const svc = createService();
      await svc.getExecutionActivity({ org: 'org-1', days: 14 });
      const perCall = mockSearch.mock.calls.length;
      await svc.getExecutionActivity({ org: 'org-2', days: 14 });
      expect(mockSearch).toHaveBeenCalledTimes(2 * perCall);
      await svc.getExecutionActivity({ days: 14 });
      expect(mockSearch).toHaveBeenCalledTimes(3 * perCall);
      await svc.getExecutionActivity({ org: 'org-1', days: 30 });
      expect(mockSearch).toHaveBeenCalledTimes(4 * perCall);
      // The org filter of each fetch is its own organization's.
      const orgs = mockSearch.mock.calls.map(c => c[0]).filter((r: any) => r.aggs?.standalone)
        .map((r: any) => JSON.stringify(r.query).match(/"routing\.oid":"([^"]+)"/)?.[1] ?? null);
      expect(orgs).toEqual(['org-1', 'org-2', null, 'org-1']);

      // Inside the TTL: served from memory. After it: fetched again.
      await svc.getExecutionActivity({ org: 'org-1', days: 14 });
      expect(mockSearch).toHaveBeenCalledTimes(4 * perCall);
      await vi.advanceTimersByTimeAsync(31_000);
      await svc.getExecutionActivity({ org: 'org-1', days: 14 });
      expect(mockSearch).toHaveBeenCalledTimes(5 * perCall);

      // A new UTC day is a new window even inside the TTL.
      vi.setSystemTime(Date.UTC(2026, 9, 20, 23, 59, 50));
      await svc.getExecutionActivity({ org: 'org-9', days: 14 });
      const before = mockSearch.mock.calls.length;
      vi.setSystemTime(Date.UTC(2026, 9, 21, 0, 0, 5));
      const next = await svc.getExecutionActivity({ org: 'org-9', days: 14 });
      expect(mockSearch.mock.calls.length).toBe(before + perCall);
      expect(next.days[13].date).toBe('2026-10-21');
    });

    it('does not keep a failed fetch', async () => {
      const svc = createService();
      mockSearch.mockRejectedValue(new Error('es down'));
      await expect(svc.getExecutionActivity({ days: 14 })).rejects.toThrow('es down');
      route({});
      await expect(svc.getExecutionActivity({ days: 14 })).resolves.toHaveProperty('days');
    });

    it('7d numbers count runs on 7 UTC days even when fewer bars are shown', async () => {
      route({ runs: [[run({ host: 'h1', ts: '2026-10-15T08:00:00Z', stages: 4, conclusive: 4, protected: 1 })]] });
      const result = await createService().getExecutionActivity({ days: 3 });
      expect(result.days).toHaveLength(3);
      expect(result.executions7d).toBe(1);
      expect(result.protectedPct7d).toBe(100);
    });
  });

  // ================================================================
  // Group 13: Smoke Tests
  // ================================================================
  describe('smoke tests (structurally identical methods)', () => {
    it('getDefenseScoreByTechnique — uses f0rtika.techniques', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_technique: {
            buckets: makeScoreBuckets([{ key: 'T1055', total: 10, protected: 7 }]),
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByTechnique(makeParams());
      expect(result[0].name).toBe('T1055');
      expect(result[0].score).toBe(70);

      const callArg = mockSearch.mock.calls[0][0];
      expect(callArg.aggs.by_technique.terms.field).toBe('f0rtika.techniques');
    });

    it('getResultsByErrorType — resolves error codes', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: { by_error_code: { buckets: [{ key: 126, doc_count: 30 }] } },
      }));
      const svc = createService();
      const result = await svc.getResultsByErrorType(makeParams());
      expect(result[0].name).toBe('ExecutionPrevented');
      expect(result[0].code).toBe(126);
      expect(result[0].count).toBe(30);
    });

    it('getTestCoverage — protected/unprotected sub-aggs', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_test: {
            buckets: [{ key: 'T1', doc_count: 10, protected: { doc_count: 7 }, unprotected: { doc_count: 3 } }],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getTestCoverage(makeParams());
      expect(result[0]).toEqual({ name: 'T1', protected: 7, unprotected: 3 });
    });

    it('getTechniqueDistribution — field key is "technique"', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_technique: {
            buckets: [{ key: 'T1055', doc_count: 20, protected: { doc_count: 12 }, unprotected: { doc_count: 8 } }],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getTechniqueDistribution(makeParams());
      expect(result[0].technique).toBe('T1055');
      expect(result[0].protected).toBe(12);
      expect(result[0].unprotected).toBe(8);
    });

    it('getHostTestMatrix — standalone runs per test, bundle runs per bundle (not per stage or doc)', async () => {
      mockSearch.mockImplementation(async (req: any) => {
        if (req.aggs?.host_test_matrix) {
          return esSearchResponse({ aggs: { host_test_matrix: { buckets: [
            // 5 docs, 4 runs: one result was re-sent (same test, host and time).
            { key: { hostname: 'h1', test_name: 'T1' }, doc_count: 5, runs: { value: 4 } },
            // A launch-blocked bundle run has no stages: a standalone doc named after the bundle.
            { key: { hostname: 'h2', test_name: 'Chain' }, doc_count: 1, runs: { value: 1 } },
          ] } } });
        }
        if (req.aggs?.host_bundle_matrix) {
          return esSearchResponse({ aggs: { host_bundle_matrix: { buckets: [
            // 3 runs of a 5-stage chain = 15 stage docs.
            { key: { hostname: 'h2', bundle_name: 'Chain' }, doc_count: 15, runs: { value: 3 } },
          ] } } });
        }
        throw new Error('unexpected search');
      });
      const svc = createService();
      const result = await svc.getHostTestMatrix(makeParams());
      expect(result).toEqual({
        cells: [
          { hostname: 'h1', testName: 'T1', count: 4 },
          { hostname: 'h2', testName: 'Chain', count: 4 },
        ],
        truncated: false,
      });
      const calls = mockSearch.mock.calls.map(c => c[0]);
      const standalone = calls.find((r: any) => r.aggs?.host_test_matrix);
      expect(standalone.query.bool.filter).toContainEqual({ bool: { must_not: [{ exists: { field: 'f0rtika.bundle_id' } }] } });
      expect(standalone.aggs.host_test_matrix.aggs.runs).toEqual({ cardinality: { field: 'routing.event_time' } });
      const bundles = calls.find((r: any) => r.aggs?.host_bundle_matrix);
      expect(bundles.query.bool.filter).toContainEqual({ exists: { field: 'f0rtika.bundle_id' } });
      expect(bundles.aggs.host_bundle_matrix.aggs.runs).toEqual({ cardinality: { field: 'routing.event_time' } });
    });

    describe('getHostTestMatrix bounds', () => {
      const NOW = Date.UTC(2026, 9, 20, 15, 0, 0);
      const rangeOf = (req: any) => req.query.bool.filter
        .filter((f: any) => f.range?.['routing.event_time'])
        .map((f: any) => f.range['routing.event_time']);
      const emptyMatrix = () => mockSearch.mockImplementation(async (req: any) =>
        esSearchResponse({ aggs: { [Object.keys(req.aggs)[0]]: { buckets: [] } } }));

      beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('holds an "all time" range to the 365 days before its end', async () => {
        emptyMatrix();
        await createService().getHostTestMatrix(makeParams({ from: '2000-01-01', to: undefined }));
        for (const req of mockSearch.mock.calls.map(c => c[0])) {
          expect(rangeOf(req)).toEqual([{ gte: new Date(NOW - 365 * 86_400_000).toISOString() }]);
        }
        expect(mockSearch).toHaveBeenCalledTimes(2);
      });

      it('measures the 365 days back from an explicit end date, and bounds a range with no start', async () => {
        emptyMatrix();
        const svc = createService();
        await svc.getHostTestMatrix(makeParams({ from: '2000-01-01', to: '2024-06-30T00:00:00Z' }));
        expect(rangeOf(mockSearch.mock.calls[0][0])).toEqual([{ gte: '2023-07-01T00:00:00.000Z', lte: '2024-06-30T00:00:00Z' }]);
        mockSearch.mockClear();
        await svc.getHostTestMatrix({ to: '2024-06-30T00:00:00Z' });
        expect(rangeOf(mockSearch.mock.calls[0][0])).toEqual([{ gte: '2023-07-01T00:00:00.000Z', lte: '2024-06-30T00:00:00Z' }]);
      });

      it('leaves a range of 365 days or less as it was sent, and keeps the 7-day default', async () => {
        emptyMatrix();
        const svc = createService();
        await svc.getHostTestMatrix(makeParams());
        expect(rangeOf(mockSearch.mock.calls[0][0])).toEqual([{ gte: '2025-01-01T00:00:00Z', lte: '2025-01-31T23:59:59Z' }]);
        mockSearch.mockClear();
        await svc.getHostTestMatrix({ from: 'now-90d' });
        expect(rangeOf(mockSearch.mock.calls[0][0])).toEqual([{ gte: 'now-90d' }]);
        mockSearch.mockClear();
        await svc.getHostTestMatrix({});
        expect(rangeOf(mockSearch.mock.calls[0][0])).toEqual([{ gte: 'now-7d' }]);
      });

      it('adds a 365-day floor when a bound is date math it cannot read', async () => {
        emptyMatrix();
        await createService().getHostTestMatrix({ from: 'now-50y/y' });
        expect(rangeOf(mockSearch.mock.calls[0][0])).toEqual([{ gte: 'now-50y/y' }, { gte: 'now-365d' }]);
      });

      it('stops at the page cap and reports the result as truncated', async () => {
        let n = 0;
        mockSearch.mockImplementation(async (req: any) => {
          const name = Object.keys(req.aggs)[0];
          if (name === 'host_bundle_matrix') return esSearchResponse({ aggs: { [name]: { buckets: [] } } });
          const size = req.aggs[name].composite.size as number;
          const buckets = Array.from({ length: size }, () => {
            n++;
            return { key: { hostname: `h${n}`, test_name: 'T' }, doc_count: 1, runs: { value: 1 } };
          });
          return esSearchResponse({ aggs: { [name]: { buckets, after_key: buckets[buckets.length - 1].key } } });
        });
        const result = await createService().getHostTestMatrix(makeParams());
        const standalonePages = mockSearch.mock.calls.filter(c => c[0].aggs?.host_test_matrix).length;
        expect(standalonePages).toBe(COMPOSITE_MAX_PAGES);
        expect(result.truncated).toBe(true);
        expect(result.cells).toHaveLength(COMPOSITE_MAX_PAGES * 1000);
      });
    });

    it('getAvailableTests — returns string[]', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: { tests: { buckets: [{ key: 'Test A' }, { key: 'Test B' }] } },
      }));
      const svc = createService();
      const result = await svc.getAvailableTests();
      expect(result).toEqual(['Test A', 'Test B']);
    });

    it('getExecutedTestUuids — returns unique test UUIDs', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: { uuids: { buckets: [
          { key: 'uuid-1', doc_count: 5 },
          { key: 'uuid-2', doc_count: 3 },
          { key: 'uuid-3::CH-DEF-001', doc_count: 1 },
        ] } },
      }));
      const svc = createService();
      const result = await svc.getExecutedTestUuids();
      expect(result).toEqual(['uuid-1', 'uuid-2', 'uuid-3::CH-DEF-001']);
    });

    it('getExecutedTestUuids — returns empty array when no buckets', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: {} }));
      const svc = createService();
      const result = await svc.getExecutedTestUuids();
      expect(result).toEqual([]);
    });

    it('getDefenseScoreByOrg — org UUID → name mapping', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_org: {
            buckets: makeScoreBuckets([
              { key: GLOBEX_ORG_UUID, total: 10, protected: 8 },
            ]),
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByOrg(makeParams());
      expect(result[0].orgName).toBe('GLOBEX');
      expect(result[0].org).toBe(GLOBEX_ORG_UUID);
      expect(result[0].score).toBe(80);
    });

    it('getDefenseScoreByHostname — sorted by total desc', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_hostname: {
            buckets: [
              { key: 'h1', doc_count: 5, protected: { doc_count: 3 } },
              { key: 'h2', doc_count: 20, protected: { doc_count: 15 } },
            ],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByHostname(makeParams());
      expect(result[0].hostname).toBe('h2');
      expect(result[0].total).toBe(20);
      expect(result[1].hostname).toBe('h1');
    });
  });

  // ================================================================
  // Additional edge cases
  // ================================================================
  describe('getErrorRateTrendRolling', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2025-01-20T12:00:00Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('date_histogram has extended_bounds up to now', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      const svc = createService();
      await svc.getErrorRateTrendRolling(makeParams({ from: 'now-7d', to: undefined, windowDays: 7 }));
      expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
        .toEqual({ min: 'now-13d', max: 'now' });
    });

    it('All time: extended_bounds.min is clamped to to − 365d − windowDays', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      await createService().getErrorRateTrendRolling(makeParams({ from: '2000-01-01T00:00:00.000Z', to: undefined, windowDays: 365 }));
      expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
        .toEqual({ min: new Date(Date.parse('2025-01-20T12:00:00Z') - (365 + 365) * 86_400_000).toISOString(), max: 'now' });
    });

    it('All time with an explicit to: the clamp is relative to to', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets: [] } } }));
      await createService().getErrorRateTrendRolling(makeParams({ from: '2000-01-01T00:00:00.000Z', to: '2025-01-01T00:00:00.000Z', windowDays: 7 }));
      expect(mockSearch.mock.calls[0][0].aggs.over_time.date_histogram.extended_bounds)
        .toEqual({ min: new Date(Date.parse('2025-01-01T00:00:00Z') - (365 + 7) * 86_400_000).toISOString(), max: '2025-01-01T00:00:00.000Z' });
    });

    it('empty window gives errorRate null, not 0', async () => {
      const buckets = makeDateBuckets([
        { key: Date.parse('2025-01-19T00:00:00Z'), key_as_string: '2025-01-19', total: 0 },
        { key: Date.parse('2025-01-20T00:00:00Z'), key_as_string: '2025-01-20', total: 0 },
      ]);
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets } } }));
      const svc = createService();
      const result = await svc.getErrorRateTrendRolling(makeParams({ from: 'now-2d', to: undefined, windowDays: 2 }));
      expect(result.length).toBeGreaterThan(0);
      for (const p of result) expect(p.errorRate).toBeNull();
    });

    it('computes rolling error rate correctly', async () => {
      const buckets = makeDateBuckets([
        { key: Date.parse('2025-01-18T00:00:00Z'), key_as_string: '2025-01-18', total: 10, errors: 2, conclusive: 8 },
        { key: Date.parse('2025-01-19T00:00:00Z'), key_as_string: '2025-01-19', total: 10, errors: 3, conclusive: 7 },
        { key: Date.parse('2025-01-20T00:00:00Z'), key_as_string: '2025-01-20', total: 10, errors: 5, conclusive: 5 },
      ]);
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: { over_time: { buckets } } }));

      const svc = createService();
      const result = await svc.getErrorRateTrendRolling(makeParams({
        from: 'now-3d', windowDays: 2,
      }));

      // Should have points for visible dates
      expect(result.length).toBeGreaterThan(0);
      // Last point: window=[jan19,jan20] → errors=3+5=8, conclusive=7+5=12, rate=8/20*100=40
      const last = result[result.length - 1];
      expect(last.errorRate).toBe(40);
      expect(last.errorCount).toBe(8);
      expect(last.conclusiveCount).toBe(12);
    });
  });

  describe('getCanonicalTestCount', () => {
    it('returns count, tests list, and days', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          standalone: { names: { buckets: [{ key: 'A' }, { key: 'Chain' }] } },
          bundles: { names: { buckets: [{ key: 'Chain' }, { key: 'C' }] } },
        },
      }));
      const svc = createService();
      const result = await svc.getCanonicalTestCount();
      expect(result.count).toBe(3);
      expect(result.tests).toEqual(['A', 'C', 'Chain']);
      expect(result.days).toBe(90);
    });

    it('names a bundle by its bundle name, never by its stage names', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({ aggs: {} }));
      await createService().getCanonicalTestCount();
      const aggs = mockSearch.mock.calls[0][0].aggs;
      expect(aggs.standalone.filter).toEqual({ bool: { must_not: [{ exists: { field: 'f0rtika.bundle_id' } }] } });
      expect(aggs.standalone.aggs.names.terms.field).toBe('f0rtika.test_name');
      expect(aggs.bundles.filter).toEqual({ exists: { field: 'f0rtika.bundle_id' } });
      expect(aggs.bundles.aggs.names.terms.field).toBe('f0rtika.bundle_name');
    });

    it('defaults to 90 days', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {},
      }));
      const svc = createService();
      await svc.getCanonicalTestCount();

      const callArg = mockSearch.mock.calls[0][0];
      const dateFilter = callArg.query.bool.filter.find(
        (f: any) => f.range?.['routing.event_time']
      );
      expect(dateFilter.range['routing.event_time'].gte).toBe('now-90d');
    });

    it('uses custom days param', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {},
      }));
      const svc = createService();
      await svc.getCanonicalTestCount({ days: 30 });

      const callArg = mockSearch.mock.calls[0][0];
      const dateFilter = callArg.query.bool.filter.find(
        (f: any) => f.range?.['routing.event_time']
      );
      expect(dateFilter.range['routing.event_time'].gte).toBe('now-30d');
    });
  });

  describe('getDefenseScoreBySeverity', () => {
    it('sorts by severity order (critical first)', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_severity: {
            buckets: [
              { key: 'medium', doc_count: 10, protected: { doc_count: 5 } },
              { key: 'critical', doc_count: 20, protected: { doc_count: 18 } },
              { key: 'low', doc_count: 5, protected: { doc_count: 1 } },
            ],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreBySeverity(makeParams());
      expect(result[0].severity).toBe('critical');
      expect(result[1].severity).toBe('medium');
      expect(result[2].severity).toBe('low');
    });

    it('computes score and unprotected count', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_severity: {
            buckets: [{ key: 'high', doc_count: 10, protected: { doc_count: 7 } }],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreBySeverity(makeParams());
      expect(result[0].score).toBe(70);
      expect(result[0].unprotected).toBe(3);
      expect(result[0].protected).toBe(7);
    });
  });

  describe('getDefenseScoreByCategory', () => {
    it('sorts by score desc', async () => {
      mockSearch.mockResolvedValue(esSearchResponse({
        aggs: {
          by_category: {
            buckets: [
              { key: 'cyber-hygiene', doc_count: 10, protected: { doc_count: 3 } },
              { key: 'intel-driven', doc_count: 10, protected: { doc_count: 9 } },
            ],
          },
        },
      }));
      const svc = createService();
      const result = await svc.getDefenseScoreByCategory(makeParams());
      expect(result[0].category).toBe('intel-driven');
      expect(result[0].score).toBe(90);
    });
  });

  // ================================================================
  // Archive operations
  // ================================================================
  describe('archiveByGroupKeys', () => {
    // Realistic keys match what RUN_GROUP_KEY_SCRIPT emits: 4 parts
    // with `routing.event_time` epoch-millis as the final component.
    // 1736935200000 corresponds to 2025-01-15T10:00:00Z (arbitrary, stable
    // across tests). Was previously a 30-min bucket; switched to exact
    // millis to prevent two runs in the same half-hour from merging.
    const EVENT_TIME_MS = 1_736_935_200_000;

    it('archives standalone group — reindex + delete called', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 1 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 1 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]);

      expect(result.archived).toBe(1);
      expect(result.errors).toHaveLength(0);
      expect(mockReindex).toHaveBeenCalledOnce();
      expect(mockDeleteByQuery).toHaveBeenCalledOnce();

      // Verify reindex dest is the archive index
      const reindexCall = mockReindex.mock.calls[0][0];
      expect(reindexCall.dest.index).toBe('archived-achilles-results');
      expect(reindexCall.source.index).toBe('achilles-results-*');
    });

    it('archives bundle group — uses bundle_id + hostname + exact event_time range', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 5 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 5 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys([`bundle::bundle-001::host-a::${EVENT_TIME_MS}`]);

      expect(result.archived).toBe(5);
      expect(mockReindex).toHaveBeenCalledOnce();

      // Check the query includes bundle_id, hostname, and the 1-ms window
      // around the exact event_time. Every control of a bundle dispatch
      // shares completed_at, so a 1-ms range catches the whole run.
      const query = mockReindex.mock.calls[0][0].source.query;
      const shouldClause = query.bool.should[0];
      expect(shouldClause.bool.filter).toEqual(
        expect.arrayContaining([
          { term: { 'f0rtika.bundle_id': 'bundle-001' } },
          { term: { 'routing.hostname': 'host-a' } },
          {
            range: {
              'routing.event_time': {
                gte: EVENT_TIME_MS,
                lt: EVENT_TIME_MS + 1,
                format: 'epoch_millis',
              },
            },
          },
        ])
      );
    });

    it('scopes standalone archive to the 1-ms event_time window', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 1 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 1 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      await svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]);

      const query = mockReindex.mock.calls[0][0].source.query;
      const filters = query.bool.should[0].bool.filter;
      const rangeFilter = filters.find((f: any) => f.range?.['routing.event_time']);
      expect(rangeFilter).toEqual({
        range: {
          'routing.event_time': {
            gte: EVENT_TIME_MS,
            lt: EVENT_TIME_MS + 1,
            format: 'epoch_millis',
          },
        },
      });
      // Standalone must also exclude bundle-control docs.
      const exclusion = filters.find(
        (f: any) => f.bool?.must_not?.[0]?.term?.['f0rtika.is_bundle_control'] === true,
      );
      expect(exclusion).toBeDefined();
    });

    it('two runs of the same bundle in the same 30-min window archive independently', async () => {
      // Regression: the old bucket-based key would have produced identical
      // archive keys for these two runs (same 30-min bucket), and archiving
      // one would have wiped both. Exact-millis keys keep them distinct.
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 3 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 3 });

      const RUN_A_MS = 1_736_935_200_000; // 10:00:00.000Z
      const RUN_B_MS = 1_736_935_510_000; // 10:05:10.000Z (same 30-min bucket)
      const svc = createService({ indexPattern: 'achilles-results-*' });
      await svc.archiveByGroupKeys([
        `bundle::bundle-001::host-a::${RUN_A_MS}`,
        `bundle::bundle-001::host-a::${RUN_B_MS}`,
      ]);

      const query = mockReindex.mock.calls[0][0].source.query;
      // Two distinct should-clauses, one per run; each scoped to its own
      // 1-ms window. If the parser had quietly bucketed these to the same
      // window, only one clause would emit.
      expect(query.bool.should).toHaveLength(2);
      const ranges = query.bool.should
        .map((s: any) => s.bool.filter.find((f: any) => f.range?.['routing.event_time']))
        .map((f: any) => f.range['routing.event_time'].gte);
      expect(ranges).toContain(RUN_A_MS);
      expect(ranges).toContain(RUN_B_MS);
      expect(ranges[0]).not.toBe(ranges[1]);
    });

    it('creates archive index when missing', async () => {
      mockIndicesExists.mockResolvedValue(false);
      mockIndicesCreate.mockResolvedValue({});
      mockReindex.mockResolvedValue({ total: 1 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 1 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      await svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]);

      expect(mockIndicesCreate).toHaveBeenCalledOnce();
      expect(mockIndicesCreate.mock.calls[0][0].index).toBe('archived-achilles-results');
    });

    it('skips delete when reindex returns 0', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 0 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]);

      expect(result.archived).toBe(0);
      expect(mockDeleteByQuery).not.toHaveBeenCalled();
    });

    it('handles mixed group key types', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 6 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 6 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys([
        `bundle::b1::host-a::${EVENT_TIME_MS}`,
        `standalone::uuid-001::host-b::${EVENT_TIME_MS}`,
      ]);

      expect(result.archived).toBe(6);
      const query = mockReindex.mock.calls[0][0].source.query;
      expect(query.bool.should).toHaveLength(2);
    });

    it('reports errors for invalid group keys', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 1 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 1 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys([
        `unknown::foo::host::${EVENT_TIME_MS}`,
        `standalone::uuid-001::host-a::${EVENT_TIME_MS}`,
      ]);

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('Unknown group key prefix');
      expect(result.archived).toBe(1);
    });

    it('rejects legacy 3-part group keys (pre-millis format)', async () => {
      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys(['bundle::bundle-001::host-a']);

      expect(result.archived).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('expected 4 parts, got 3');
      expect(mockReindex).not.toHaveBeenCalled();
    });

    it('rejects keys with non-numeric event_time', async () => {
      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys(['bundle::b1::host-a::notanumber']);

      expect(result.archived).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('Invalid event_time');
      expect(mockReindex).not.toHaveBeenCalled();
    });

    it('returns 0 archived when all keys are invalid', async () => {
      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByGroupKeys(['bad-key']);

      expect(result.archived).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(mockReindex).not.toHaveBeenCalled();
    });

    // Regressions for the silent-403 bug: the global error handler used to
    // log "Error: " (empty) and respond with "Internal Server Error" because
    // ResponseError on HEAD requests has no body to format. The wrapper now
    // pulls root_cause/reason out of the error and re-throws as AppError.

    it('surfaces ES root_cause when indices.exists returns 403', async () => {
      const esError = Object.assign(new Error('Response Error'), {
        statusCode: 403,
        meta: { body: undefined },
      });
      mockIndicesExists.mockRejectedValueOnce(esError);

      const svc = createService({ indexPattern: 'achilles-results-*' });
      await expect(
        svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]),
      ).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('indices.exists'),
      });
    });

    it('surfaces ES security_exception detail when indices.create is unauthorized', async () => {
      mockIndicesExists.mockResolvedValueOnce(false);
      const esError = Object.assign(new Error('security_exception'), {
        statusCode: 403,
        meta: {
          body: {
            error: {
              type: 'security_exception',
              root_cause: [
                {
                  type: 'security_exception',
                  reason:
                    'action [indices:admin/create] is unauthorized for API key id [WTLE6J0B01yw1h2HIrqZ]',
                },
              ],
            },
          },
        },
      });
      mockIndicesCreate.mockRejectedValueOnce(esError);

      const svc = createService({ indexPattern: 'achilles-results-*' });
      await expect(
        svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]),
      ).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringMatching(/indices:admin\/create.*unauthorized/),
      });
    });

    // A refusal by Elasticsearch is not the caller's own credentials being refused:
    // the AppError carries 502 for 401/403/407, and Elasticsearch's status otherwise.
    it.each([
      [401, 502],
      [403, 502],
      [407, 502],
      [404, 404],
      [500, 500],
      [429, 429],
      [undefined, 500],
    ])('answers an indices.exists failure of status %s with %s, message unchanged', async (esStatus, expected) => {
      const esError = Object.assign(new Error('Response Error'), {
        statusCode: esStatus,
        meta: { body: { error: { type: 'security_exception', reason: 'no privilege' } } },
      });
      mockIndicesExists.mockRejectedValueOnce(esError);

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const thrown = await svc
        .archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`])
        .catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(AppError);
      expect((thrown as AppError).statusCode).toBe(expected);
      expect((thrown as AppError).message).toBe('Archive indices.exists(archived-achilles-results): no privilege');
    });

    it('logs Elasticsearch\'s own status, not the answered one', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const esError = Object.assign(new Error('Response Error'), { statusCode: 403, meta: { body: undefined } });
      mockIndicesExists.mockRejectedValueOnce(esError);
      const svc = createService({ indexPattern: 'achilles-results-*' });
      await svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]).catch(() => {});
      expect(spy.mock.calls.some((c) => String(c[0]).includes('status=403'))).toBe(true);
      spy.mockRestore();
    });

    it('surfaces ES error when reindex fails', async () => {
      mockIndicesExists.mockResolvedValueOnce(true);
      const esError = Object.assign(new Error('forbidden'), {
        statusCode: 403,
        meta: {
          body: {
            error: {
              type: 'security_exception',
              reason: 'no privilege [write] on indices [archived-achilles-results]',
            },
          },
        },
      });
      mockReindex.mockRejectedValueOnce(esError);

      const svc = createService({ indexPattern: 'achilles-results-*' });
      await expect(
        svc.archiveByGroupKeys([`standalone::uuid-001::host-a::${EVENT_TIME_MS}`]),
      ).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('no privilege [write]'),
      });
    });
  });

  describe('archiveByDateRange', () => {
    it('archives executions before a date', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 10 });
      mockDeleteByQuery.mockResolvedValue({ deleted: 10 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByDateRange('2025-01-01T00:00:00Z');

      expect(result.archived).toBe(10);
      expect(result.errors).toHaveLength(0);

      const query = mockReindex.mock.calls[0][0].source.query;
      expect(query.bool.filter).toEqual(
        expect.arrayContaining([
          { range: { 'routing.event_time': { lt: '2025-01-01T00:00:00Z' } } },
        ])
      );
    });

    it('skips delete when reindex returns 0', async () => {
      mockIndicesExists.mockResolvedValue(true);
      mockReindex.mockResolvedValue({ total: 0 });

      const svc = createService({ indexPattern: 'achilles-results-*' });
      const result = await svc.archiveByDateRange('2020-01-01T00:00:00Z');

      expect(result.archived).toBe(0);
      expect(mockDeleteByQuery).not.toHaveBeenCalled();
    });

    it('surfaces ES error from deleteByQuery instead of silent 500', async () => {
      mockIndicesExists.mockResolvedValueOnce(true);
      mockReindex.mockResolvedValueOnce({ total: 5 });
      const esError = Object.assign(new Error('forbidden'), {
        statusCode: 403,
        meta: {
          body: {
            error: {
              type: 'security_exception',
              reason: 'no privilege [delete] on indices [achilles-results-*]',
            },
          },
        },
      });
      mockDeleteByQuery.mockRejectedValueOnce(esError);

      const svc = createService({ indexPattern: 'achilles-results-*' });
      await expect(svc.archiveByDateRange('2020-01-01T00:00:00Z')).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('no privilege [delete]'),
      });
    });
  });

  // ================================================================
  // Group: scoringMode === 'any-stage' branch
  // ================================================================
  //
  // Any Stage collapses non-cyber-hygiene multi-stage bundles into one
  // scoring unit per (bundle_id, hostname): if any single stage is protected,
  // the whole bundle counts as Protected. Cyber-hygiene controls and
  // standalone tests stay per-doc. The product invariant — "CH bundles
  // never collapse" — lives in PER_BUNDLE_FILTER (must include
  // is_bundle_control AND must_not category=cyber-hygiene). If that drifts,
  // the headline score becomes gameable. These tests pin both the routing
  // (per_doc + per_bundle aggs are emitted only under any-stage) and the
  // cyber-hygiene exclusion.
  describe('scoringMode: any-stage', () => {
    function anyStageCombinedAgg(opts: {
      perDocTotal: number; perDocCombined: number; perDocStrict: number;
      bundles: { combinedHits: number; strictHits: number }[];
    }) {
      return {
        per_doc: {
          doc_count: opts.perDocTotal,
          combined: { doc_count: opts.perDocCombined },
          strict: { doc_count: opts.perDocStrict },
        },
        per_bundle: {
          bundles: {
            buckets: opts.bundles.map((b, i) => ({
              key: `bundle-${i}::host-1`,
              has_combined: { doc_count: b.combinedHits },
              has_strict: { doc_count: b.strictHits },
            })),
          },
        },
      };
    }

    function anyStageTrendBucket(opts: {
      key: number; key_as_string: string;
      perDocTotal: number; perDocProtected: number;
      bundles: { hasProtected: number }[];
    }) {
      return {
        key: opts.key,
        key_as_string: opts.key_as_string,
        doc_count: opts.perDocTotal + opts.bundles.length,
        per_doc: {
          doc_count: opts.perDocTotal,
          protected: { doc_count: opts.perDocProtected },
        },
        per_bundle: {
          doc_count: opts.bundles.length,
          bundles: {
            buckets: opts.bundles.map((b, i) => ({
              key: `bundle-${i}::host-1`,
              has_protected: { doc_count: b.hasProtected },
            })),
          },
        },
      };
    }

    describe('getDefenseScore', () => {
      it('routes to runAnyStageCombinedQuery (per_doc + per_bundle aggs)', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: anyStageCombinedAgg({
            perDocTotal: 0, perDocCombined: 0, perDocStrict: 0, bundles: [],
          }),
        }));
        const svc = createService();
        await svc.getDefenseScore(makeParams({ scoringMode: 'any-stage' }));

        const callArg = mockSearch.mock.calls[0][0];
        expect(callArg.aggs.per_doc).toBeDefined();
        expect(callArg.aggs.per_bundle).toBeDefined();
        // sanity: not the all-stages shape
        expect(callArg.aggs.combined).toBeUndefined();
        expect(callArg.aggs.strict).toBeUndefined();
      });

      it('PER_BUNDLE_FILTER excludes cyber-hygiene category (load-bearing invariant)', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: anyStageCombinedAgg({
            perDocTotal: 0, perDocCombined: 0, perDocStrict: 0, bundles: [],
          }),
        }));
        const svc = createService();
        await svc.getDefenseScore(makeParams({ scoringMode: 'any-stage' }));

        const callArg = mockSearch.mock.calls[0][0];
        const perBundleFilter = callArg.aggs.per_bundle.filter;
        // A bundle control, or a bundle test's stageless EDR doc (edr-terminated-scoring / launch-block-scoring tests)
        expect(perBundleFilter.bool.must).toContainEqual({
          bool: {
            should: [{ term: { 'f0rtika.is_bundle_control': true } }, (svc as any).STAGELESS_BUNDLE_DOC],
            minimum_should_match: 1,
          },
        });
        expect(perBundleFilter.bool.must).toContainEqual({
          bool: { must_not: [{ term: { 'f0rtika.category': 'cyber-hygiene' } }] },
        });
      });

      it('PER_DOC_FILTER routes cyber-hygiene controls through per-doc scoring', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: anyStageCombinedAgg({
            perDocTotal: 0, perDocCombined: 0, perDocStrict: 0, bundles: [],
          }),
        }));
        const svc = createService();
        await svc.getDefenseScore(makeParams({ scoringMode: 'any-stage' }));

        const callArg = mockSearch.mock.calls[0][0];
        const perDocFilter = callArg.aggs.per_doc.filter;
        // Per-doc covers: NOT a bundle control (nor a stageless bundle doc), OR cyber-hygiene category
        expect(perDocFilter.bool.should).toContainEqual({
          bool: { must_not: [{ term: { 'f0rtika.is_bundle_control': true } }, (svc as any).STAGELESS_BUNDLE_DOC] },
        });
        expect(perDocFilter.bool.should).toContainEqual({
          term: { 'f0rtika.category': 'cyber-hygiene' },
        });
      });

      it('sums per-doc + per-bundle counts: 100 standalone (60 prot) + 4 bundles (1 prot) = 104 / 61', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: anyStageCombinedAgg({
            perDocTotal: 100, perDocCombined: 60, perDocStrict: 60,
            bundles: [
              { combinedHits: 1, strictHits: 1 },
              { combinedHits: 0, strictHits: 0 },
              { combinedHits: 0, strictHits: 0 },
              { combinedHits: 0, strictHits: 0 },
            ],
          }),
        }));
        const svc = createService();
        const result = await svc.getDefenseScore(makeParams({ scoringMode: 'any-stage' }));

        expect(result.totalExecutions).toBe(104);
        expect(result.protectedCount).toBe(61);
        expect(result.score).toBe(58.65);
      });

      it('a bundle counts as protected iff has_strict > 0 (any single protected stage flips it)', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: anyStageCombinedAgg({
            perDocTotal: 0, perDocCombined: 0, perDocStrict: 0,
            bundles: [
              { combinedHits: 1, strictHits: 1 },
              { combinedHits: 0, strictHits: 0 },
            ],
          }),
        }));
        const svc = createService();
        const result = await svc.getDefenseScore(makeParams({ scoringMode: 'any-stage' }));

        expect(result.totalExecutions).toBe(2);
        expect(result.protectedCount).toBe(1);
        expect(result.score).toBe(50);
      });

      it('any-stage produces a higher score than all-stages on the same physical data', async () => {
        // 12 stages from 4 bundles, only 1 stage protected (in bundle 0).
        // All-stages: 1/12 = 8.33%
        // Any-stage:  1/4 = 25%
        const svc = createService();

        mockSearch.mockResolvedValueOnce(esSearchResponse({
          total: 12,
          aggs: { combined: { doc_count: 1 }, strict: { doc_count: 1 } },
        }));
        const allStages = await svc.getDefenseScore(makeParams({ scoringMode: 'all-stages' }));

        mockSearch.mockResolvedValueOnce(esSearchResponse({
          aggs: anyStageCombinedAgg({
            perDocTotal: 0, perDocCombined: 0, perDocStrict: 0,
            bundles: [
              { combinedHits: 1, strictHits: 1 },
              { combinedHits: 0, strictHits: 0 },
              { combinedHits: 0, strictHits: 0 },
              { combinedHits: 0, strictHits: 0 },
            ],
          }),
        }));
        const anyStage = await svc.getDefenseScore(makeParams({ scoringMode: 'any-stage' }));

        expect(allStages.score).toBeCloseTo(8.33, 1);
        expect(anyStage.score).toBe(25);
        expect(anyStage.score).toBeGreaterThan(allStages.score);
      });

      it('all-stages (default) does NOT emit per_doc/per_bundle aggs', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          total: 100,
          aggs: { combined: { doc_count: 70 }, strict: { doc_count: 70 } },
        }));
        const svc = createService();
        await svc.getDefenseScore(makeParams()); // default → all-stages

        const callArg = mockSearch.mock.calls[0][0];
        expect(callArg.aggs.combined).toBeDefined();
        expect(callArg.aggs.per_doc).toBeUndefined();
        expect(callArg.aggs.per_bundle).toBeUndefined();
      });
    });

    describe('getDefenseScoreTrend', () => {
      it('routes to runAnyStageTrendQuery (per_doc + per_bundle nested in date_histogram)', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: { over_time: { buckets: [] } },
        }));
        const svc = createService();
        await svc.getDefenseScoreTrend(makeParams({ scoringMode: 'any-stage' }));

        const callArg = mockSearch.mock.calls[0][0];
        const subAggs = callArg.aggs.over_time.aggs;
        expect(subAggs.per_doc).toBeDefined();
        expect(subAggs.per_bundle).toBeDefined();
        // sanity: not the all-stages shape
        expect(subAggs.protected).toBeUndefined();
      });

      it('parses each bucket: 10 docs (7 prot) + 2 bundles (1 prot) = 12 / 8 → 66.67%', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: {
            over_time: {
              buckets: [
                anyStageTrendBucket({
                  key: 1704067200000, key_as_string: '2024-01-01',
                  perDocTotal: 10, perDocProtected: 7,
                  bundles: [{ hasProtected: 1 }, { hasProtected: 0 }],
                }),
              ],
            },
          },
        }));
        const svc = createService();
        const result = await svc.getDefenseScoreTrend(makeParams({ scoringMode: 'any-stage' }));

        expect(result).toHaveLength(1);
        expect(result[0].total).toBe(12);
        expect(result[0].protected).toBe(8);
        expect(result[0].score).toBe(66.67);
      });
    });

    describe('getDefenseScoreByHostname (covers runBreakdownQuery)', () => {
      // runBreakdownQuery is shared across getDefenseScoreByTest/Technique/
      // Severity/Category/Hostname — testing one path covers all five.
      it('builds per-bucket any-stage sub-aggs for each hostname', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: { by_hostname: { buckets: [] } },
        }));
        const svc = createService();
        await svc.getDefenseScoreByHostname(makeParams({ scoringMode: 'any-stage' }));

        const callArg = mockSearch.mock.calls[0][0];
        const subAggs = callArg.aggs.by_hostname.aggs;
        expect(subAggs.per_doc).toBeDefined();
        expect(subAggs.per_bundle).toBeDefined();
      });

      it('parses any-stage counts per hostname: 8 per-doc (6 prot) + 1 protected bundle = 9 / 7', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: {
            by_hostname: {
              buckets: [
                {
                  key: 'host-1',
                  doc_count: 10,
                  per_doc: { doc_count: 8, protected: { doc_count: 6 } },
                  per_bundle: {
                    doc_count: 2,
                    bundles: {
                      buckets: [
                        { key: 'b0::host-1', has_protected: { doc_count: 1 } },
                      ],
                    },
                  },
                },
              ],
            },
          },
        }));
        const svc = createService();
        const result = await svc.getDefenseScoreByHostname(makeParams({ scoringMode: 'any-stage' }));

        expect(result).toHaveLength(1);
        expect(result[0].hostname).toBe('host-1');
        expect(result[0].total).toBe(9);
        expect(result[0].protected).toBe(7);
        expect(result[0].score).toBe(77.78);
      });
    });

    describe('getDefenseScoreByCategoryWithSubcategories', () => {
      it('uses any-stage parsing for top-level categories AND nested subcategories', async () => {
        mockSearch.mockResolvedValue(esSearchResponse({
          aggs: {
            by_category: {
              buckets: [
                {
                  key: 'intel-driven',
                  doc_count: 10,
                  per_doc: { doc_count: 0, protected: { doc_count: 0 } },
                  per_bundle: {
                    doc_count: 10,
                    bundles: {
                      buckets: [
                        { key: 'b0::h1', has_protected: { doc_count: 1 } },
                        { key: 'b1::h1', has_protected: { doc_count: 0 } },
                      ],
                    },
                  },
                  by_subcategory: {
                    buckets: [
                      {
                        key: 'kill-chain',
                        doc_count: 6,
                        per_doc: { doc_count: 0, protected: { doc_count: 0 } },
                        per_bundle: {
                          doc_count: 6,
                          bundles: {
                            buckets: [
                              { key: 'b0::h1', has_protected: { doc_count: 1 } },
                            ],
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        }));
        const svc = createService();
        const result = await svc.getDefenseScoreByCategoryWithSubcategories(
          makeParams({ scoringMode: 'any-stage' }),
        );

        expect(result).toHaveLength(1);
        expect(result[0].category).toBe('intel-driven');
        expect(result[0].count).toBe(2);          // 0 per-doc + 2 bundles
        expect(result[0].protected).toBe(1);
        expect(result[0].subcategories).toHaveLength(1);
        expect(result[0].subcategories[0].subcategory).toBe('kill-chain');
        expect(result[0].subcategories[0].count).toBe(1);
        expect(result[0].subcategories[0].protected).toBe(1);
      });
    });
  });

  // ================================================================
  // basis: latest — latest-result posture (pair runs → posture.ts)
  // ================================================================
  describe('basis: latest', () => {
    type PairRunT = import('../posture.js').PairRun;
    const DAY = 86_400_000;

    // Shapes mirror a real ES 8.17 response: top_metrics returns booleans
    // as the strings "true"/"false" and dates as ISO strings; a composite
    // terms source on a date field keys by epoch ms.
    interface DocRun {
      oid?: string | null; test: string; host: string; ts: string;
      isProtected?: boolean; defender?: boolean; crowdstrike?: boolean;
      code: number | null; name?: string;
    }
    function pairBucket(r: DocRun) {
      const t = Date.parse(r.ts);
      const iso = new Date(t).toISOString();
      const b = (v: boolean | undefined) => (v === undefined ? null : String(v));
      return {
        key: { oid: r.oid === undefined ? 'org-a' : r.oid, test: r.test, host: r.host, day: Math.floor(t / DAY) * DAY },
        doc_count: 1,
        latest: {
          top: [{
            sort: [iso],
            metrics: {
              'routing.event_time': iso,
              'f0rtika.is_protected': b(r.isProtected ?? false),
              'f0rtika.defender_detected': b(r.defender),
              'f0rtika.crowdstrike_detected': b(r.crowdstrike),
              'event.ERROR': r.code,
              'f0rtika.error_name': r.name ?? null,
            },
          }],
        },
      };
    }
    interface BundleRun {
      oid?: string | null; bundle: string; host: string; ts: string;
      combined: number; strict: number; codes: number[];
      controls: { techniques: string[]; category?: string; subcategory?: string }[];
    }
    function bundleBucket(r: BundleRun) {
      return {
        key: { oid: r.oid === undefined ? 'org-a' : r.oid, bundle: r.bundle, host: r.host, ts: Date.parse(r.ts) },
        doc_count: r.controls.length,
        combined: { doc_count: r.combined },
        strict: { doc_count: r.strict },
        codes: { buckets: r.codes.map(c => ({ key: c, doc_count: 1 })) },
        names: { buckets: [] },
      };
    }
    type Meta = Record<string, { name: string; category?: string; subcategory?: string; techniques?: string[]; threatActor?: string }>;

    /** Dispatch mockSearch by aggregation name so parallel query order doesn't matter. */
    function routeSearch(opts: { pairPages?: unknown[][]; bundlePages?: unknown[][]; meta?: Meta; bundleMeta?: Meta; rawPairPages?: unknown[][]; inconclusivePages?: unknown[][] }) {
      const adjusted = [...(opts.pairPages ?? [[]])];
      const raw = opts.rawPairPages ? [...opts.rawPairPages] : null;
      const bundles = [...(opts.bundlePages ?? [[]])];
      const inconclusive = [...(opts.inconclusivePages ?? [[]])];
      mockSearch.mockImplementation(async (req: any) => {
        const page = (pages: unknown[][]) => {
          const p = (pages.shift() ?? []) as any[];
          return p.length ? { buckets: p, after_key: p[p.length - 1].key } : { buckets: [] };
        };
        if (req.aggs?.pairs) {
          const isRaw = raw && !JSON.stringify(req.query).includes('excluded-test');
          return esSearchResponse({ aggs: { pairs: page(isRaw ? raw! : adjusted) } });
        }
        if (req.aggs?.bundle_runs) return esSearchResponse({ aggs: { bundle_runs: page(bundles) } });
        if (req.aggs?.bundle_inconclusive) return esSearchResponse({ aggs: { bundle_inconclusive: page(inconclusive) } });
        if (req.aggs?.test_meta) {
          return esSearchResponse({
            aggs: {
              test_meta: {
                buckets: Object.entries(opts.meta ?? {}).map(([key, m]) => ({
                  key,
                  doc: { hits: { hits: [{ _source: { f0rtika: { test_name: m.name, category: m.category, subcategory: m.subcategory, techniques: m.techniques ?? [], threat_actor: m.threatActor } } }] } },
                })),
              },
            },
          });
        }
        if (req.aggs?.bundle_meta) {
          return esSearchResponse({
            aggs: {
              bundle_meta: {
                buckets: Object.entries(opts.bundleMeta ?? {}).map(([key, m]) => ({
                  key,
                  doc: { hits: { hits: [{ _source: { f0rtika: { bundle_name: m.name, category: m.category, subcategory: m.subcategory } } }] } },
                  techniques: { buckets: (m.techniques ?? []).map(t => ({ key: t, doc_count: 1 })) },
                  threat_actor: { buckets: m.threatActor ? [{ key: m.threatActor, doc_count: 3 }] : [] },
                })),
              },
            },
          });
        }
        throw new Error(`unexpected search: ${JSON.stringify(Object.keys(req.aggs ?? {}))}`);
      });
    }

    function searchesWith(aggName: string): any[] {
      return mockSearch.mock.calls.map(c => c[0]).filter((r: any) => r.aggs?.[aggName]);
    }

    const BASE_FILTERS = [{ term: { 'routing.oid': 'org-a' } }];

    describe('fetchPairRuns', () => {
      it('paginates composite until a page is short', async () => {
        const full = Array.from({ length: 10000 }, (_, i) =>
          pairBucket({ test: `t${i}`, host: 'h1', ts: '2025-01-10T10:00:00Z', code: 101 }));
        const short = [pairBucket({ test: 'last', host: 'h1', ts: '2025-01-10T10:00:00Z', code: 126, isProtected: true })];
        routeSearch({ pairPages: [full, short] });

        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, false);

        const calls = searchesWith('pairs');
        expect(calls).toHaveLength(2);
        expect(calls[0].aggs.pairs.composite.after).toBeUndefined();
        expect(calls[1].aggs.pairs.composite.after).toEqual(full[full.length - 1].key);
        expect(runs).toHaveLength(10001);
      });

      it('composite sources are oid (missing_bucket), test_uuid, hostname and a UTC day', async () => {
        routeSearch({ pairPages: [[]] });
        await (createService() as any).fetchPairRuns(BASE_FILTERS, false);
        const composite = searchesWith('pairs')[0].aggs.pairs.composite;
        expect(composite.size).toBe(10000);
        expect(composite.sources).toEqual([
          { oid: { terms: { field: 'routing.oid', missing_bucket: true } } },
          { test: { terms: { field: 'f0rtika.test_uuid' } } },
          { host: { terms: { field: 'routing.hostname' } } },
          { day: { date_histogram: { field: 'routing.event_time', calendar_interval: 'day', time_zone: 'UTC' } } },
        ]);
      });

      it('pair key includes oid', async () => {
        routeSearch({
          pairPages: [[
            pairBucket({ oid: 'A', test: 'u1', host: 'DESKTOP-01', ts: '2025-01-10T10:00:00Z', code: 101 }),
            pairBucket({ oid: 'B', test: 'u1', host: 'DESKTOP-01', ts: '2025-01-10T10:00:00Z', code: 126, isProtected: true }),
            pairBucket({ oid: null, test: 'u1', host: 'DESKTOP-01', ts: '2025-01-10T10:00:00Z', code: 101 }),
          ]],
          meta: { u1: { name: 'Test One' } },
        });
        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, false);
        const keys = runs.map((r: any) => r.pairKey);
        expect(new Set(keys).size).toBe(3);
        expect(keys).toEqual(['A|u1|DESKTOP-01', 'B|u1|DESKTOP-01', '|u1|DESKTOP-01']);
      });

      it('combined vs strict', async () => {
        routeSearch({
          pairPages: [[
            pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-10T10:00:00Z', code: 101, isProtected: false, defender: true }),
            pairBucket({ test: 'u2', host: 'h1', ts: '2025-01-10T10:00:00Z', code: 101, isProtected: false, crowdstrike: true }),
            pairBucket({ test: 'u3', host: 'h1', ts: '2025-01-10T10:00:00Z', code: 126, isProtected: true }),
            pairBucket({ test: 'u4', host: 'h1', ts: '2025-01-10T10:00:00Z', code: 101 }),
          ]],
        });
        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, false);
        expect(runs.map((r: any) => [r.protected, r.strictProtected])).toEqual([
          [true, false], [true, false], [true, true], [false, false],
        ]);
      });

      it('maps ts, error code/name and joins metadata by test_uuid', async () => {
        routeSearch({
          pairPages: [[pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-10T10:30:00Z', code: 126, isProtected: true })]],
          meta: { u1: { name: 'Test One', category: 'intel-driven', subcategory: 'kc', techniques: ['T1059', 'T1105'] } },
        });
        const [run] = await (createService() as any).fetchPairRuns(BASE_FILTERS, false);
        expect(run).toMatchObject({
          pairKey: 'org-a|u1|h1',
          ts: Date.parse('2025-01-10T10:30:00Z'),
          errorCodes: [126],
          errorNames: ['ExecutionPrevented'],
          hostname: 'h1',
          testName: 'Test One',
          category: 'intel-driven',
          subcategory: 'kc',
          techniques: ['T1059', 'T1105'],
        });
        const meta = searchesWith('test_meta')[0];
        expect(meta.aggs.test_meta.terms.field).toBe('f0rtika.test_uuid');
        expect(meta.aggs.test_meta.aggs.doc.top_hits.size).toBe(1);
      });

      it('joins threatActor from the test metadata doc (f0rtika.threat_actor)', async () => {
        routeSearch({
          pairPages: [[
            pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-10T10:30:00Z', code: 126, isProtected: true }),
            pairBucket({ test: 'u2', host: 'h1', ts: '2025-01-10T10:30:00Z', code: 101 }),
          ]],
          meta: { u1: { name: 'Test One', threatActor: 'APT29' }, u2: { name: 'Test Two' } },
        });
        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, false);
        expect(runs.map((r: any) => r.threatActor)).toEqual(['APT29', undefined]);
        const meta = searchesWith('test_meta')[0];
        expect(meta.aggs.test_meta.aggs.doc.top_hits._source).toContain('f0rtika.threat_actor');
      });

      it('a null event.ERROR from top_metrics yields no error code (not 0)', async () => {
        routeSearch({ pairPages: [[pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-10T10:30:00Z', code: null })]] });
        const [run] = await (createService() as any).fetchPairRuns(BASE_FILTERS, false, { withMetadata: false, latestOnly: false });
        expect(run.errorCodes).toEqual([]);
        expect(run.errorNames).toEqual([]);
      });

      it('latestOnly drops the day source: one bucket per pair', async () => {
        routeSearch({ pairPages: [[]] });
        await (createService() as any).fetchPairRuns(BASE_FILTERS, false, { withMetadata: true, latestOnly: true });
        expect(searchesWith('pairs')[0].aggs.pairs.composite.sources).toEqual([
          { oid: { terms: { field: 'routing.oid', missing_bucket: true } } },
          { test: { terms: { field: 'f0rtika.test_uuid' } } },
          { host: { terms: { field: 'routing.hostname' } } },
        ]);
      });

      it('standard mode scores every doc per pair (no per-doc / per-bundle split)', async () => {
        routeSearch({ pairPages: [[]] });
        await (createService() as any).fetchPairRuns(BASE_FILTERS, false);
        expect(searchesWith('bundle_runs')).toHaveLength(0);
        expect(JSON.stringify(searchesWith('pairs')[0].query)).not.toContain('is_bundle_control');
      });
    });

    describe('fetchPairRuns (any-stage)', () => {
      it('one run per bundle × host × event_time; protected if any control protected', async () => {
        routeSearch({
          pairPages: [[]],
          bundlePages: [[
            bundleBucket({
              bundle: 'b1', host: 'h1', ts: '2025-01-11T09:00:00Z',
              combined: 1, strict: 1, codes: [101, 126],
              controls: [{ techniques: [] }, { techniques: [] }, { techniques: [] }],
            }),
          ]],
          bundleMeta: { b1: { name: 'Bundle One', category: 'intel-driven', subcategory: 'kc', techniques: ['T1', 'T2', 'T3'] } },
        });
        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, true);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
          pairKey: 'org-a|bundle:b1|h1',
          ts: Date.parse('2025-01-11T09:00:00Z'),
          protected: true,
          strictProtected: true,
          errorCodes: [101, 126],
          hostname: 'h1',
          testName: 'Bundle One',
          category: 'intel-driven',
          subcategory: 'kc',
        });
        expect([...runs[0].techniques].sort()).toEqual(['T1', 'T2', 'T3']);
      });

      it('the bundle composite carries no top_hits; metadata comes once per bundle_id', async () => {
        routeSearch({
          pairPages: [[]],
          bundlePages: [[
            bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-11T09:00:00Z', combined: 0, strict: 0, codes: [101], controls: [{ techniques: [] }] }),
            bundleBucket({ bundle: 'b2', host: 'h1', ts: '2025-01-12T09:00:00Z', combined: 1, strict: 1, codes: [126], controls: [{ techniques: [] }] }),
          ]],
          bundleMeta: {
            b1: { name: 'Bundle One', category: 'intel-driven', subcategory: 'kc', techniques: ['T1', 'T2'] },
            b2: { name: 'Bundle Two', category: 'intel-driven', subcategory: 'lm', techniques: ['T9'] },
          },
        });
        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, true);

        const composite = searchesWith('bundle_runs')[0].aggs.bundle_runs;
        expect(JSON.stringify(composite.aggs)).not.toContain('top_hits');
        const metaCalls = searchesWith('bundle_meta');
        expect(metaCalls).toHaveLength(1);
        const meta = metaCalls[0];
        expect(meta.query.bool.filter).toContainEqual((createService() as any).PER_BUNDLE_FILTER);
        expect(meta.aggs.bundle_meta.terms).toEqual({ field: 'f0rtika.bundle_id', size: 2 });
        expect(meta.aggs.bundle_meta.aggs.doc.top_hits.size).toBe(1);
        expect(meta.aggs.bundle_meta.aggs.techniques.terms.field).toBe('f0rtika.techniques');

        const byKey = Object.fromEntries(runs.map((r: any) => [r.pairKey, r]));
        expect(byKey['org-a|bundle:b1|h1']).toMatchObject({ testName: 'Bundle One', category: 'intel-driven', subcategory: 'kc', techniques: ['T1', 'T2'] });
        expect(byKey['org-a|bundle:b2|h1']).toMatchObject({ testName: 'Bundle Two', subcategory: 'lm', techniques: ['T9'] });
      });

      it('bundle pairs take threatActor from the top f0rtika.threat_actor bucket', async () => {
        routeSearch({
          pairPages: [[]],
          bundlePages: [[
            bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-11T09:00:00Z', combined: 0, strict: 0, codes: [101], controls: [{ techniques: [] }] }),
            bundleBucket({ bundle: 'b2', host: 'h1', ts: '2025-01-11T09:00:00Z', combined: 0, strict: 0, codes: [101], controls: [{ techniques: [] }] }),
          ]],
          bundleMeta: { b1: { name: 'Bundle One', threatActor: 'Lazarus' }, b2: { name: 'Bundle Two' } },
        });
        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, true);
        const byKey = Object.fromEntries(runs.map((r: any) => [r.pairKey, r]));
        expect(byKey['org-a|bundle:b1|h1'].threatActor).toBe('Lazarus');
        expect(byKey['org-a|bundle:b2|h1'].threatActor).toBeUndefined();
        const meta = searchesWith('bundle_meta')[0];
        expect(meta.aggs.bundle_meta.aggs.threat_actor.terms).toEqual({ field: 'f0rtika.threat_actor', size: 1 });
      });

      it('without metadata no bundle_meta query is issued', async () => {
        routeSearch({
          pairPages: [[]],
          bundlePages: [[bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-11T09:00:00Z', combined: 0, strict: 0, codes: [101], controls: [{ techniques: [] }] })]],
        });
        const [run] = await (createService() as any).fetchPairRuns(BASE_FILTERS, true, { withMetadata: false, latestOnly: false });
        expect(searchesWith('bundle_meta')).toHaveLength(0);
        expect(run).toMatchObject({ testName: '', techniques: [] });
      });

      it('latestOnly keeps only the latest run per bundle pair', async () => {
        routeSearch({
          pairPages: [[]],
          bundlePages: [[
            bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z', combined: 0, strict: 0, codes: [101], controls: [{ techniques: [] }] }),
            bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', combined: 1, strict: 1, codes: [126], controls: [{ techniques: [] }] }),
            bundleBucket({ bundle: 'b1', host: 'h2', ts: '2025-01-15T09:00:00Z', combined: 0, strict: 0, codes: [101], controls: [{ techniques: [] }] }),
          ]],
          bundleMeta: { b1: { name: 'Bundle One', techniques: ['T1'] } },
        });
        const runs = await (createService() as any).fetchPairRuns(BASE_FILTERS, true, { withMetadata: true, latestOnly: true });
        expect(runs.map((r: any) => [r.pairKey, r.ts, r.protected])).toEqual([
          ['org-a|bundle:b1|h1', Date.parse('2025-01-20T09:00:00Z'), true],
          ['org-a|bundle:b1|h2', Date.parse('2025-01-15T09:00:00Z'), false],
        ]);
      });

      it('combined-only bundle run is protected but not strict-protected', async () => {
        routeSearch({
          pairPages: [[]],
          bundlePages: [[bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-11T09:00:00Z', combined: 1, strict: 0, codes: [101], controls: [{ techniques: [] }] })]],
        });
        const [run] = await (createService() as any).fetchPairRuns(BASE_FILTERS, true);
        expect([run.protected, run.strictProtected]).toEqual([true, false]);
      });

      it('splits per-doc and per-bundle, keying the bundle composite on exact event_time', async () => {
        routeSearch({ pairPages: [[]], bundlePages: [[]] });
        await (createService() as any).fetchPairRuns(BASE_FILTERS, true);
        const perDoc = searchesWith('pairs')[0];
        const perBundle = searchesWith('bundle_runs')[0];
        expect(perDoc.query.bool.filter).toContainEqual((createService() as any).PER_DOC_FILTER);
        expect(perBundle.query.bool.filter).toContainEqual((createService() as any).PER_BUNDLE_FILTER);
        expect(perBundle.aggs.bundle_runs.composite.sources).toEqual([
          { oid: { terms: { field: 'routing.oid', missing_bucket: true } } },
          { bundle: { terms: { field: 'f0rtika.bundle_id' } } },
          { host: { terms: { field: 'routing.hostname' } } },
          { ts: { terms: { field: 'routing.event_time' } } },
        ]);
      });
    });

    describe('getDefenseScoreLatest', () => {
      const params = makeParams({ from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z' });

      function standardRuns() {
        return [[
          // u1 on h1: unprotected on Jan 5, then protected on Jan 20 → latest protected
          pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-05T10:00:00Z', code: 101 }),
          pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 126, isProtected: true }),
          // u2 on h1: protected, then unprotected → latest unprotected
          pairBucket({ test: 'u2', host: 'h1', ts: '2025-01-03T10:00:00Z', code: 126, isProtected: true }),
          pairBucket({ test: 'u2', host: 'h1', ts: '2025-01-25T10:00:00Z', code: 101 }),
          // u3 on h2: detected only (combined, not strict)
          pairBucket({ test: 'u3', host: 'h2', ts: '2025-01-15T10:00:00Z', code: 101, defender: true }),
        ]];
      }

      it('query is conclusive-only, applies exclusions, omits outcome clauses', async () => {
        const svc = createService();
        (svc as any).getRiskAcceptanceService().buildExclusionFilter.mockResolvedValue({
          bool: { must_not: [{ term: { 'f0rtika.test_name': 'excluded-test' } }] },
        });
        routeSearch({ pairPages: standardRuns(), rawPairPages: standardRuns() });

        await svc.getDefenseScoreLatest({ ...params, result: 'unprotected', errorCodes: '101', errorNames: 'Unprotected' });

        const adjusted = searchesWith('pairs').find((r: any) => JSON.stringify(r.query).includes('excluded-test'));
        expect(adjusted).toBeDefined();
        const filters = adjusted.query.bool.filter;
        expect(filters).toContainEqual(SCORED);
        expect(filters).not.toContainEqual({ term: { 'event.ERROR': 101 } });
        expect(filters).not.toContainEqual({ terms: { 'event.ERROR': [101] } });
        expect(JSON.stringify(filters)).not.toContain('"f0rtika.error_name"');
      });

      it('outcome filters apply after the latest pick; result follows the combined verdict', async () => {
        routeSearch({ pairPages: standardRuns() });
        const svc = createService();
        // Latest results: u1 protected, u2 unprotected (101), u3 a 101 detected by Defender.
        // result=unprotected keeps pairs whose combined verdict is unprotected: u2 only.
        const unprotected = await svc.getDefenseScoreLatest({ ...params, result: 'unprotected' });
        expect(unprotected.pairCount).toBe(1);
        expect(unprotected.score).toBe(0);
        // result=protected keeps u1 and the detected u3.
        const protectedOnly = await svc.getDefenseScoreLatest({ ...params, result: 'protected' });
        expect(protectedOnly.pairCount).toBe(2);
        expect(protectedOnly.score).toBe(100);
        // errorCodes stays code-based: 101 matches u2 and u3.
        const code101 = await svc.getDefenseScoreLatest({ ...params, errorCodes: '101' });
        expect(code101.pairCount).toBe(2);
      });

      it('noConclusiveCount: pairs in the window with no conclusive result (the Outcome breakdown count)', async () => {
        routeSearch({
          pairPages: [
            standardRuns()[0],
            // Non-conclusive docs: u4 on h3 never had a verdict; u1 on h1 errored later but has one.
            [
              pairBucket({ test: 'u4', host: 'h3', ts: '2025-01-22T10:00:00Z', code: 260 }),
              pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-26T10:00:00Z', code: 999 }),
            ],
          ],
        });
        const res = await createService().getDefenseScoreLatest(params, { withNoConclusive: true });
        expect(res.pairCount).toBe(3);
        expect(res.noConclusiveCount).toBe(1);
        const notConclusive = searchesWith('pairs').find((r: any) => JSON.stringify(r.query).includes('"must_not":[{"bool":{"should":[{"terms":{"event.ERROR":[101,105,126,127]'));
        expect(notConclusive).toBeDefined();
      });

      it('noConclusiveCount is 0, with no extra query, under outcome filters', async () => {
        routeSearch({ pairPages: standardRuns() });
        const res = await createService().getDefenseScoreLatest({ ...params, result: 'protected' }, { withNoConclusive: true });
        expect(res.noConclusiveCount).toBe(0);
        expect(searchesWith('pairs')).toHaveLength(1);
      });

      it('noConclusiveCount is opt-in: absent, with no extra query, by default', async () => {
        routeSearch({ pairPages: standardRuns() });
        const res = await createService().getDefenseScoreLatest(params);
        expect(res.noConclusiveCount).toBeUndefined();
        expect(searchesWith('pairs')).toHaveLength(1);
      });

      it('maps the latest summary onto DefenseScoreResponse', async () => {
        routeSearch({ pairPages: standardRuns() });
        const res = await createService().getDefenseScoreLatest(params);
        expect(res).toMatchObject({
          basis: 'latest',
          pairCount: 3,
          totalExecutions: 3,
          score: 66.67,          // u1 + u3 combined-protected
          realScore: 33.33,      // strict: u1 only
          protectedCount: 1,     // strict
          detectedCount: 1,      // combined − strict
          unprotectedCount: 1,
          rawScore: 66.67,
          riskAcceptedCount: 0,
        });
      });

      it('empty window → score null, never 0', async () => {
        routeSearch({ pairPages: [[]] });
        const res = await createService().getDefenseScoreLatest(params);
        expect(res.score).toBeNull();
        expect(res.realScore).toBeNull();
        expect(res.pairCount).toBe(0);
      });

      it('riskAcceptedCount = rawPairs − adjustedPairs and rawScore from rawRuns', async () => {
        const svc = createService();
        (svc as any).getRiskAcceptanceService().buildExclusionFilter.mockResolvedValue({
          bool: { must_not: [{ term: { 'f0rtika.test_name': 'excluded-test' } }] },
        });
        // Raw adds an unprotected pair u9 that risk acceptance excludes.
        const raw = standardRuns();
        raw[0].push(pairBucket({ test: 'u9', host: 'h3', ts: '2025-01-22T10:00:00Z', code: 101 }));
        routeSearch({ pairPages: standardRuns(), rawPairPages: raw });

        const res = await svc.getDefenseScoreLatest(params);
        expect(res.pairCount).toBe(3);
        expect(res.score).toBe(66.67);
        expect(res.rawScore).toBe(50);          // 2/4
        expect(res.riskAcceptedCount).toBe(1);
        expect(res.realTotalExecutions).toBe(4);
        expect(searchesWith('pairs')).toHaveLength(2);
      });

      it('tile equals last trend point, from one shared snapshot (pre-from runs included)', async () => {
        const runs = standardRuns();
        // Pre-from runs (the series lookback): u1 had an older result, and u4
        // was last seen before the window, so it must not count in either.
        runs[0].push(
          pairBucket({ test: 'u1', host: 'h1', ts: '2024-12-15T10:00:00Z', code: 101 }),
          pairBucket({ test: 'u4', host: 'h3', ts: '2024-12-20T10:00:00Z', code: 126, isProtected: true }),
        );
        routeSearch({ pairPages: runs });
        const svc = createService();
        const [tile, trend] = await Promise.all([svc.getDefenseScoreLatest(params), svc.getDefenseScoreTrendLatest(params)]);
        const last = trend[trend.length - 1];
        expect(last.timestamp).toBe('2025-01-31T00:00:00.000Z');
        expect(tile.score).toBe(last.score);
        expect(tile.pairCount).toBe(last.total);
        expect(tile.pairCount).toBe(3);
        expect(searchesWith('pairs')).toHaveLength(1);
      });

      it('tile and trend share the series lower bound (fromMs − freshnessMs); breakdowns query from fromMs', async () => {
        const fromMs = Date.parse('2025-01-01T00:00:00Z');
        const toMs = Date.parse('2025-01-31T00:00:00Z');
        const freshnessMs = toMs - fromMs;
        const rangeOf = (req: any) => req.query.bool.filter.find((f: any) => f.range?.['routing.event_time']).range['routing.event_time'];

        routeSearch({ pairPages: [[]] });
        await createService().getDefenseScoreLatest(params);
        expect(rangeOf(searchesWith('pairs')[0])).toEqual({
          gte: new Date(fromMs - freshnessMs).toISOString(),
          lte: new Date(toMs).toISOString(),
        });

        mockSearch.mockReset();
        routeSearch({ pairPages: [[]] });
        await createService().getDefenseScoreTrendLatest(params);
        expect(rangeOf(searchesWith('pairs')[0])).toEqual({
          gte: new Date(fromMs - freshnessMs).toISOString(),
          lte: new Date(toMs).toISOString(),
        });

        mockSearch.mockReset();
        routeSearch({ pairPages: [[]] });
        await createService().getLatestPairs(params);
        expect(rangeOf(searchesWith('pairs')[0])).toEqual({
          gte: new Date(fromMs).toISOString(),
          lte: new Date(toMs).toISOString(),
        });
      });

      it('rejects an invalid date range with a 400', async () => {
        const svc = createService();
        await expect(svc.getDefenseScoreLatest(makeParams({ from: 'garbage', to: '2025-01-31T00:00:00Z' })))
          .rejects.toMatchObject({ statusCode: 400, message: 'Invalid date range' });
        await expect(svc.getDefenseScoreLatest(makeParams({ from: '2025-02-01T00:00:00Z', to: '2025-01-31T00:00:00Z' })))
          .rejects.toMatchObject({ statusCode: 400, message: 'Invalid date range' });
        expect(mockSearch).not.toHaveBeenCalled();
      });

      it('any-stage mode counts a bundle on a host as one pair', async () => {
        routeSearch({
          pairPages: standardRuns(),
          bundlePages: [[
            bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z', combined: 0, strict: 0, codes: [101], controls: [{ techniques: ['T1'] }, { techniques: ['T2'] }] }),
            bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-28T09:00:00Z', combined: 1, strict: 1, codes: [101, 126], controls: [{ techniques: ['T1'] }, { techniques: ['T2'] }] }),
          ]],
        });
        const res = await createService().getDefenseScoreLatest({ ...params, scoringMode: 'any-stage' });
        expect(res.pairCount).toBe(4);   // 3 per-doc pairs + 1 bundle pair
        expect(res.score).toBe(75);      // u1, u3, b1
      });
    });

    describe('getDefenseScoreTrendLatest', () => {
      const params = makeParams({ from: '2025-01-01T00:00:00Z', to: '2025-01-08T00:00:00Z' });

      it('maps posture points to trend points, nulls for empty days', async () => {
        routeSearch({
          pairPages: [[
            pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-03T10:00:00Z', code: 126, isProtected: true }),
            pairBucket({ test: 'u2', host: 'h1', ts: '2025-01-05T10:00:00Z', code: 101 }),
          ]],
        });
        const trend = await createService().getDefenseScoreTrendLatest(params);
        // Day ends Dec 25 … Jan 7, plus the final as-of-to point.
        expect(trend[trend.length - 1]).toEqual({ timestamp: '2025-01-08T00:00:00.000Z', score: 50, total: 2, protected: 1 });
        const jan2 = trend.find(p => p.timestamp.startsWith('2025-01-02'));
        expect(jan2).toEqual({ timestamp: '2025-01-02T23:59:59.999Z', score: null, total: 0, protected: 0 });
        const jan4 = trend.find(p => p.timestamp.startsWith('2025-01-04'));
        expect(jan4).toMatchObject({ score: 100, total: 1, protected: 1 });
        expect(trend.every(p => !('realScore' in p))).toBe(true);
      });

      it('realScore/realTotal/realProtected come from the raw series when exclusions exist (not strictScore)', async () => {
        const svc = createService();
        (svc as any).getRiskAcceptanceService().buildExclusionFilter.mockResolvedValue({
          bool: { must_not: [{ term: { 'f0rtika.test_name': 'excluded-test' } }] },
        });
        const adjusted = [[pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-03T10:00:00Z', code: 101, defender: true })]];
        const raw = [[
          pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-03T10:00:00Z', code: 101, defender: true }),
          pairBucket({ test: 'u9', host: 'h1', ts: '2025-01-03T11:00:00Z', code: 101 }),
        ]];
        routeSearch({ pairPages: adjusted, rawPairPages: raw });

        const trend = await svc.getDefenseScoreTrendLatest(params);
        const last = trend[trend.length - 1];
        // adjusted combined 1/1 = 100 (strict would be 0); raw combined 1/2 = 50
        expect(last).toEqual({
          timestamp: '2025-01-08T00:00:00.000Z',
          score: 100, total: 1, protected: 1,
          realScore: 50, realTotal: 2, realProtected: 1,
        });
      });

      it('weekly points for ranges over 90 days', async () => {
        routeSearch({ pairPages: [[]] });
        const trend = await createService().getDefenseScoreTrendLatest(
          makeParams({ from: '2024-06-01T00:00:00Z', to: '2025-01-01T00:00:00Z' }),
        );
        const gaps = trend.slice(1).map((p, i) => Date.parse(p.timestamp) - Date.parse(trend[i].timestamp));
        expect(gaps.slice(0, -1).every(g => g === 7 * DAY)).toBe(true);
      });
    });

    describe('getLatestPairs', () => {
      it('returns the outcome-filtered latest pair per key as of window.toMs', async () => {
        routeSearch({
          pairPages: [[
            pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-05T10:00:00Z', code: 101 }),
            pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 126, isProtected: true }),
            pairBucket({ test: 'u2', host: 'h1', ts: '2025-01-25T10:00:00Z', code: 101 }),
          ]],
          meta: { u1: { name: 'Test One' }, u2: { name: 'Test Two' } },
        });
        const pairs = await createService().getLatestPairs(
          makeParams({ from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z', result: 'protected' }),
        );
        expect(pairs).toHaveLength(1);
        expect(pairs[0]).toMatchObject({ pairKey: 'org-a|u1|h1', testName: 'Test One', protected: true });
      });
    });

    describe('metadata fetch is opt-in (R5)', () => {
      const params = makeParams({ from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z' });

      it('tile and trend paths issue no test_meta query and no bundle meta aggregation', async () => {
        routeSearch({
          pairPages: [[pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 126, isProtected: true })]],
          bundlePages: [[bundleBucket({ bundle: 'b1', host: 'h1', ts: '2025-01-11T09:00:00Z', combined: 1, strict: 1, codes: [126], controls: [{ techniques: ['T1'] }] })]],
          meta: { u1: { name: 'Test One' } },
        });
        await createService().getDefenseScoreLatest({ ...params, scoringMode: 'any-stage' });
        await createService().getDefenseScoreTrendLatest({ ...params, scoringMode: 'any-stage' });
        expect(searchesWith('test_meta')).toHaveLength(0);
        const bundleCalls = searchesWith('bundle_runs');
        expect(bundleCalls.length).toBeGreaterThan(0);
        for (const c of bundleCalls) expect(c.aggs.bundle_runs.aggs.meta).toBeUndefined();
      });

      it('without metadata testName is empty and techniques are empty', async () => {
        routeSearch({ pairPages: [[pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 126, isProtected: true })]] });
        const [run] = await (createService() as any).fetchPairRuns(BASE_FILTERS, false, { withMetadata: false });
        expect(run).toMatchObject({ testName: '', techniques: [] });
        expect(run.category).toBeUndefined();
        expect(searchesWith('test_meta')).toHaveLength(0);
      });

      it('getLatestPairs fetches metadata', async () => {
        routeSearch({
          pairPages: [[pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 126, isProtected: true })]],
          meta: { u1: { name: 'Test One' } },
        });
        await createService().getLatestPairs(params);
        expect(searchesWith('test_meta')).toHaveLength(1);
      });
    });

    describe('posture snapshot cache', () => {
      const params = makeParams({ from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z' });
      const EXCLUSION = { bool: { must_not: [{ term: { 'f0rtika.test_name': 'excluded-test' } }] } };
      function runs() {
        return [[
          pairBucket({ test: 'u1', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 126, isProtected: true }),
          pairBucket({ test: 'u2', host: 'h1', ts: '2025-01-25T10:00:00Z', code: 101 }),
        ]];
      }
      /** Route every pairs search to the same runs, however many times it is asked. */
      function routeRepeat(meta?: Meta) {
        mockSearch.mockImplementation(async (req: any) => {
          if (req.aggs?.pairs) return esSearchResponse({ aggs: { pairs: { buckets: runs()[0] } } });
          if (req.aggs?.bundle_runs) return esSearchResponse({ aggs: { bundle_runs: { buckets: [] } } });
          if (req.aggs?.test_meta) {
            return esSearchResponse({
              aggs: {
                test_meta: {
                  buckets: Object.entries(meta ?? {}).map(([key, m]) => ({ key, doc: { hits: { hits: [{ _source: { f0rtika: { test_name: m.name } } }] } } })),
                },
              },
            });
          }
          if (req.aggs?.bundle_meta) return esSearchResponse({ aggs: { bundle_meta: { buckets: [] } } });
          throw new Error('unexpected search');
        });
      }

      it('concurrent tile + trend produce a single set of ES searches (any-stage)', async () => {
        routeRepeat();
        const svc = createService();
        const p = { ...params, scoringMode: 'any-stage' as const };
        const [tile, trend] = await Promise.all([svc.getDefenseScoreLatest(p), svc.getDefenseScoreTrendLatest(p)]);
        expect(searchesWith('pairs')).toHaveLength(1);
        expect(searchesWith('bundle_runs')).toHaveLength(1);
        expect(mockSearch).toHaveBeenCalledTimes(2);
        expect(tile.score).toBe(trend[trend.length - 1].score);
      });

      it('a later identical request is a hit', async () => {
        routeRepeat();
        const svc = createService();
        await svc.getDefenseScoreLatest(params);
        await svc.getDefenseScoreTrendLatest(params);
        expect(mockSearch).toHaveBeenCalledTimes(1);
      });

      it('changing the outcome filters (result / errorCodes / errorNames) is a hit', async () => {
        routeRepeat();
        const svc = createService();
        const all = await svc.getDefenseScoreLatest(params);
        const unprotected = await svc.getDefenseScoreLatest({ ...params, result: 'unprotected' });
        const byCode = await svc.getDefenseScoreLatest({ ...params, errorCodes: '126', errorNames: 'ExecutionPrevented' });
        expect(mockSearch).toHaveBeenCalledTimes(1);
        expect([all.pairCount, unprotected.pairCount, byCode.pairCount]).toEqual([2, 1, 1]);
      });

      it('changing the exclusions is a miss', async () => {
        routeRepeat();
        const svc = createService();
        await svc.getDefenseScoreLatest(params);
        (svc as any).getRiskAcceptanceService().buildExclusionFilter.mockResolvedValue(EXCLUSION);
        await svc.getDefenseScoreLatest(params);
        // first: one adjusted fetch; second: adjusted + raw
        expect(searchesWith('pairs')).toHaveLength(3);
      });

      it('changing a filter-bar clause, the org, the range or the scoring mode is a miss', async () => {
        routeRepeat();
        const svc = createService();
        await svc.getDefenseScoreLatest(params);
        await svc.getDefenseScoreLatest({ ...params, hostnames: 'h1' });
        await svc.getDefenseScoreLatest({ ...params, org: 'org-b' });
        await svc.getDefenseScoreLatest({ ...params, from: '2025-01-02T00:00:00Z' });
        await svc.getDefenseScoreLatest({ ...params, scoringMode: 'any-stage' });
        expect(searchesWith('pairs')).toHaveLength(5);
      });

      it('a rejection is not cached', async () => {
        const svc = createService();
        mockSearch.mockRejectedValueOnce(new Error('es down'));
        await expect(svc.getDefenseScoreLatest(params)).rejects.toThrow('es down');
        routeRepeat();
        const res = await svc.getDefenseScoreLatest(params);
        expect(res.pairCount).toBe(2);
        expect(mockSearch).toHaveBeenCalledTimes(2);
      });

      it('the snapshot expires 30 s after it settles', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2025-02-01T00:00:00Z'));
        try {
          routeRepeat();
          const svc = createService();
          await svc.getDefenseScoreLatest(params);
          vi.advanceTimersByTime(29_000);
          await svc.getDefenseScoreLatest(params);
          expect(mockSearch).toHaveBeenCalledTimes(1);
          vi.advanceTimersByTime(1_001);
          await svc.getDefenseScoreLatest(params);
          expect(mockSearch).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('invalidateRiskAcceptanceCache() also clears the posture cache', async () => {
        routeRepeat();
        const svc = createService();
        await svc.getDefenseScoreLatest(params);
        svc.invalidateRiskAcceptanceCache();
        await svc.getDefenseScoreLatest(params);
        expect(mockSearch).toHaveBeenCalledTimes(2);
      });

      it('getLatestPairs never fetches raw runs (withRaw: false)', async () => {
        routeRepeat({ u1: { name: 'Test One' }, u2: { name: 'Test Two' } });
        const svc = createService();
        (svc as any).getRiskAcceptanceService().buildExclusionFilter.mockResolvedValue(EXCLUSION);
        await svc.getLatestPairs(params);
        const pairs = searchesWith('pairs');
        expect(pairs).toHaveLength(1);
        expect(JSON.stringify(pairs[0].query)).toContain('excluded-test');
      });

      it('the breakdowns share one metadata snapshot, separate from the score snapshot and the technique one', async () => {
        routeRepeat({ u1: { name: 'Test One' }, u2: { name: 'Test Two' } });
        const svc = createService();
        await Promise.all([
          svc.getDefenseScoreLatest(params),
          svc.getDefenseScoreTrendLatest(params),
          svc.getTestCoverageLatest(params),
          svc.getTechniqueDistributionLatest(params),
          svc.getDefenseScoreByHostnameLatest(params),
          svc.getDefenseScoreByCategoryWithSubcategoriesLatest(params),
        ]);
        const pairs = searchesWith('pairs');
        // series snapshot + metadata snapshot + the technique view's own (it leaves EDR-killed runs out)
        expect(pairs).toHaveLength(3);
        expect(searchesWith('test_meta')).toHaveLength(2);
        const daySources = pairs.map((r: any) => r.aggs.pairs.composite.sources.some((src: any) => 'day' in src));
        expect(daySources.sort()).toEqual([false, false, true]);
      });
    });

    describe('pairTestUuid', () => {
      it('decodes plain, bundle and cyber-hygiene control pair keys', () => {
        expect(pairTestUuid('o|abc|h')).toBe('abc');
        expect(pairTestUuid('o|bundle:b1|h')).toBe('b1');
        expect(pairTestUuid('o|b1::CH-1|h')).toBe('b1');
      });
    });

    describe('getTestResults', () => {
      const pair = (pairKey: string, ts: string, isProtected: boolean, hostname: string) => ({
        pairKey, ts: Date.parse(ts), protected: isProtected, strictProtected: isProtected,
        errorCodes: [], errorNames: [], hostname, testName: 't', techniques: [],
      });
      const stub = (pairs: unknown[]) => {
        const svc = createService();
        const spy = vi.spyOn(svc, 'getLatestPairs').mockResolvedValue(pairs as any);
        return { svc, spy };
      };

      it('counts pairs, protected pairs and hosts per bundle', async () => {
        const { svc } = stub([
          pair('o|bundle:b1|h1', '2025-01-10T00:00:00Z', true, 'h1'),
          pair('o|bundle:b1|h2', '2025-01-12T00:00:00Z', false, 'h2'),
        ]);
        const res = await svc.getTestResults({ org: 'o' });
        expect(res).toEqual([{
          testUuid: 'b1', pairCount: 2, protectedCount: 1, hostCount: 2,
          lastRunAt: '2025-01-12T00:00:00.000Z',
        }]);
      });

      it('folds cyber-hygiene control pairs into one item per bundle', async () => {
        const { svc } = stub([
          pair('o|b2::CH-1|h1', '2025-01-10T00:00:00Z', true, 'h1'),
          pair('o|b2::CH-2|h1', '2025-01-11T00:00:00Z', false, 'h1'),
        ]);
        const res = await svc.getTestResults({});
        expect(res).toHaveLength(1);
        expect(res[0]).toMatchObject({ testUuid: 'b2', pairCount: 2, protectedCount: 1, hostCount: 1 });
      });

      it('passes the usual filters through but never lets the caller move the window or scoring', async () => {
        const { svc, spy } = stub([]);
        await svc.getTestResults(makeParams({
          org: 'o1', threatActors: 'APT29', from: '2020-01-01T00:00:00Z', to: '2020-02-01T00:00:00Z',
          basis: 'executions', scoringMode: 'all-stages',
        }));
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({
          org: 'o1', threatActors: 'APT29', from: 'now-90d', to: 'now', basis: 'latest', scoringMode: 'any-stage',
        }));
      });

      it('queries the last 90 days with any-stage scoring', async () => {
        const { svc, spy } = stub([]);
        await svc.getTestResults({ org: 'o1' });
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ org: 'o1', from: 'now-90d', scoringMode: 'any-stage' }));
      });
    });

    describe('getChainDepth', () => {
      const params = makeParams({ from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z' });
      /**
       * One any-stage bundle run as ES returns it. The posture fetch keeps
       * conclusive docs only, so skipped stages (exit 0) never reach the
       * bucket: doc_count is the number of stages that ran.
       */
      function chain(r: {
        bundle: string; host: string; ts: string; stagesRun: number;
        blocked?: boolean; alertedUnblocked?: number; oid?: string;
        /** control_validator of each blocked / own-detected unblocked stage doc (sets the counts). */
        blockedValidators?: string[]; alertedValidators?: string[];
      }) {
        const strict = r.blockedValidators?.length ?? (r.blocked ? 1 : 0);
        const alerted = r.alertedValidators?.length ?? r.alertedUnblocked ?? 0;
        const stages = (validators?: string[]) =>
          validators ? { stages: { buckets: validators.map(key => ({ key, doc_count: 1 })) } } : {};
        return {
          key: { oid: r.oid ?? 'org-a', bundle: r.bundle, host: r.host, ts: Date.parse(r.ts) },
          doc_count: r.stagesRun,
          combined: { doc_count: strict + alerted },
          strict: { doc_count: strict, ...stages(r.blockedValidators) },
          alerted_unblocked: { doc_count: alerted, ...stages(r.alertedValidators) },
          // The same stages, judged on their own evidence (edrOwnDetectedClause).
          alerted_stages: { doc_count: r.alertedValidators?.length ?? 0, ...stages(r.alertedValidators) },
          codes: { buckets: (r.blocked ? [101, 126] : [101]).map(c => ({ key: c, doc_count: 1 })) },
          names: { buckets: [] },
        };
      }
      const emptyBuckets = [1, 2, 3, 4].map(stage => ({ stage, blocked: 0, alertedNotBlocked: 0, bundleNames: [] }));

      it('blocked at stage 2 (stage 3 skipped) lands in bucket 2', async () => {
        routeSearch({
          bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 2, blocked: true })]],
          bundleMeta: { b1: { name: 'Chain One', category: 'intel-driven' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.chains).toBe(1);
        expect(res.buckets).toEqual([
          { stage: 1, blocked: 0, alertedNotBlocked: 0, bundleNames: [] },
          { stage: 2, blocked: 1, alertedNotBlocked: 0, bundleNames: ['Chain One'] },
          { stage: 3, blocked: 0, alertedNotBlocked: 0, bundleNames: [] },
          { stage: 4, blocked: 0, alertedNotBlocked: 0, bundleNames: [] },
        ]);
        expect(res.endToEnd).toBe(0);
        // Skipped stages carry exit code 0, which the conclusive filter drops.
        const bundleQuery = searchesWith('bundle_runs')[0];
        expect(bundleQuery.query.bool.filter).toContainEqual(SCORED);
      });

      it('a chain with every stage unprotected ran end to end', async () => {
        routeSearch({
          bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 5 })]],
          bundleMeta: { b1: { name: 'Chain One' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res).toEqual({ chains: 1, buckets: emptyBuckets, endToEnd: 1, endToEndAlerted: 0, endToEndBundleNames: ['Chain One'], endToEndAlertedBundleNames: [], endToEndUndetectedBundleNames: ['Chain One'], agentTerminated: 0, agentTerminatedBundleNames: [], inconclusive: 0, blockedBeforeRun: 0, blockedBeforeRunBundleNames: [], stageErrors: 0 });
      });

      it('a detection-only stage does not stop the chain: end to end, alerted', async () => {
        routeSearch({
          bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 4, alertedUnblocked: 1 })]],
          bundleMeta: { b1: { name: 'Chain One' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.endToEnd).toBe(1);
        expect(res.endToEndAlerted).toBe(1);
        expect(res.buckets.every(b => b.blocked === 0)).toBe(true);
      });

      it('lists end-to-end bundles by whether an EDR alerted (a bundle can be in both)', async () => {
        routeSearch({
          bundlePages: [[
            chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 4, alertedUnblocked: 1 }),
            chain({ bundle: 'b1', host: 'h2', ts: '2025-01-20T09:00:00Z', stagesRun: 4 }),
            chain({ bundle: 'b2', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 3 }),
          ]],
          bundleMeta: { b1: { name: 'Chain One' }, b2: { name: 'Chain Two' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.endToEndAlertedBundleNames).toEqual(['Chain One']);
        expect(res.endToEndUndetectedBundleNames).toEqual(['Chain One', 'Chain Two']);
        expect(res.endToEndBundleNames).toEqual(['Chain One', 'Chain Two']);
      });

      it('a blocked chain with a detected, unblocked stage before the block counts as alertedNotBlocked', async () => {
        routeSearch({
          bundlePages: [[
            chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 3, blocked: true, alertedUnblocked: 1 }),
            chain({ bundle: 'b2', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 3, blocked: true }),
          ]],
          bundleMeta: { b1: { name: 'Chain One' }, b2: { name: 'Chain Two' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.buckets[2]).toEqual({ stage: 3, blocked: 2, alertedNotBlocked: 1, bundleNames: ['Chain One', 'Chain Two'] });
      });

      it('stage 4 and deeper share the 4+ bucket', async () => {
        routeSearch({
          bundlePages: [[
            chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 4, blocked: true }),
            chain({ bundle: 'b2', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 7, blocked: true }),
            chain({ bundle: 'b3', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 1, blocked: true }),
          ]],
          bundleMeta: { b1: { name: 'A' }, b2: { name: 'B' }, b3: { name: 'C' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.buckets[3]).toMatchObject({ stage: 4, blocked: 2, bundleNames: ['A', 'B'] });
        expect(res.buckets[0]).toMatchObject({ stage: 1, blocked: 1, bundleNames: ['C'] });
        expect(res.chains).toBe(3);
      });

      describe('chains that keep running after a block (LockBit 298cc137)', () => {
        it('a run blocked at Stage 2 with all 5 stages run lands in bucket 2, not 4+', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'lb', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 5, blockedValidators: ['Stage 2'] })]],
            bundleMeta: { lb: { name: 'LockBit' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[1]).toEqual({ stage: 2, blocked: 1, alertedNotBlocked: 0, bundleNames: ['LockBit'] });
          expect(res.buckets[3].blocked).toBe(0);
        });

        it('several blocked stages: the chain stopped at the lowest-numbered one', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'lb', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 5, blockedValidators: ['Stage 4', 'Stage 1', 'Stage 5'] })]],
            bundleMeta: { lb: { name: 'LockBit' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[0]).toMatchObject({ stage: 1, blocked: 1 });
          expect(res.buckets[3].blocked).toBe(0);
        });

        it('only a detection on a stage before the stop counts as alertedNotBlocked', async () => {
          routeSearch({
            bundlePages: [[
              chain({ bundle: 'lb', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 5, blockedValidators: ['Stage 2'], alertedValidators: ['Stage 4'] }),
              chain({ bundle: 'lb', host: 'h2', ts: '2025-01-20T09:00:00Z', stagesRun: 5, blockedValidators: ['Stage 2'], alertedValidators: ['Stage 1', 'Stage 5'] }),
            ]],
            bundleMeta: { lb: { name: 'LockBit' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[1]).toEqual({ stage: 2, blocked: 2, alertedNotBlocked: 1, bundleNames: ['LockBit'] });
        });
      });

      it('a stop-at-first-block chain gives the same bucket from stage numbers as from the stage count', async () => {
        routeSearch({
          bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 3, blockedValidators: ['Stage 3'], alertedValidators: ['Stage 1'] })]],
          bundleMeta: { b1: { name: 'Chain One' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.buckets[2]).toEqual({ stage: 3, blocked: 1, alertedNotBlocked: 1, bundleNames: ['Chain One'] });
      });

      it('falls back to the stage count when a blocked stage has no "Stage N" validator', async () => {
        routeSearch({
          bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 3, blockedValidators: ['Defender check'] })]],
          bundleMeta: { b1: { name: 'Chain One' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.buckets[2]).toMatchObject({ stage: 3, blocked: 1 });
      });

      it('scores the latest run per (org, bundle, host); bundle names are distinct per bucket', async () => {
        routeSearch({
          bundlePages: [[
            chain({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z', stagesRun: 1, blocked: true }),
            chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 5 }),
            chain({ bundle: 'b1', host: 'h2', ts: '2025-01-15T09:00:00Z', stagesRun: 5 }),
            chain({ bundle: 'b1', host: 'h1', ts: '2025-01-12T09:00:00Z', stagesRun: 2, blocked: true, oid: 'org-b' }),
          ]],
          bundleMeta: { b1: { name: 'Chain One' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res.chains).toBe(3);
        expect(res.endToEnd).toBe(2);
        expect(res.endToEndBundleNames).toEqual(['Chain One']);
        expect(res.buckets[0].blocked).toBe(0);
        expect(res.buckets[1]).toMatchObject({ blocked: 1, bundleNames: ['Chain One'] });
      });

      it('excludes standalone tests and cyber-hygiene controls (scored per doc, not chains)', async () => {
        routeSearch({
          pairPages: [[
            pairBucket({ test: 'standalone-1', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 126, isProtected: true }),
            pairBucket({ test: 'ch-bundle::CH-DEF-001', host: 'h1', ts: '2025-01-20T10:00:00Z', code: 101 }),
          ]],
          bundlePages: [[]],
          meta: { 'standalone-1': { name: 'Standalone' }, 'ch-bundle::CH-DEF-001': { name: 'Defender on', category: 'cyber-hygiene' } },
        });
        const res = await createService().getChainDepth(params);
        expect(res).toEqual({ chains: 0, buckets: emptyBuckets, endToEnd: 0, endToEndAlerted: 0, endToEndBundleNames: [], endToEndAlertedBundleNames: [], endToEndUndetectedBundleNames: [], agentTerminated: 0, agentTerminatedBundleNames: [], inconclusive: 0, blockedBeforeRun: 0, blockedBeforeRunBundleNames: [], stageErrors: 0 });
        // Chains come from the non-cyber-hygiene bundle composite only.
        const bundleQuery = searchesWith('bundle_runs')[0];
        expect(bundleQuery.query.bool.filter).toContainEqual((createService() as any).PER_BUNDLE_FILTER);
      });

      it('always uses any-stage bundle runs and follows the filter bar', async () => {
        routeSearch({ bundlePages: [[]] });
        await createService().getChainDepth({ ...params, scoringMode: 'all-stages', threatActors: 'APT29' });
        const bundleQuery = searchesWith('bundle_runs')[0];
        expect(bundleQuery).toBeDefined();
        expect(JSON.stringify(bundleQuery.query)).toContain('APT29');
      });

      it('the bundle composite counts detected-but-unblocked stages per run', async () => {
        routeSearch({ bundlePages: [[]] });
        await createService().getChainDepth(params);
        const sub = searchesWith('bundle_runs')[0].aggs.bundle_runs.aggs;
        const stages = { stages: { terms: { field: 'f0rtika.control_validator', size: 20 } } };
        expect(sub.alerted_unblocked).toEqual({
          filter: {
            bool: {
              should: [
                { term: { 'f0rtika.defender_detected': true } },
                { term: { 'f0rtika.crowdstrike_detected': true } },
                { term: { 'f0rtika.sentinelone_detected': true } },
                { term: { 'f0rtika.sophos_detected': true } },
                { term: { 'f0rtika.cortex_detected': true } },
              ],
              minimum_should_match: 1,
              must_not: [{ term: { 'f0rtika.is_protected': true } }, EDR_PREVENTED_ERROR_STAGE],
            },
          },
          aggs: stages,
        });
        expect(sub.strict).toEqual({ filter: { term: { 'f0rtika.is_protected': true } }, aggs: stages });
        // Error-coded stages the EDR stopped itself stop the chain like a block.
        expect(sub.edr_stopped).toEqual({ filter: EDR_PREVENTED_ERROR_STAGE, aggs: stages });
        // Stage numbers for "alerted before the block" come from each stage's own evidence.
        expect(sub.alerted_stages).toEqual({
          filter: {
            bool: {
              filter: [edrOwnDetectedClause()],
              must_not: [{ term: { 'f0rtika.is_protected': true } }, EDR_PREVENTED_ERROR_STAGE],
            },
          },
          aggs: stages,
        });
      });

      /** A run with a non-conclusive, non-skipped stage (999 error, 260 ASR pre-execution block…). */
      function errored(r: { bundle: string; host: string; ts: string; oid?: string; preExec?: boolean; name?: string; validators?: string[] }) {
        return {
          key: { oid: r.oid ?? 'org-a', bundle: r.bundle, host: r.host, ts: Date.parse(r.ts) },
          doc_count: r.validators?.length ?? 1,
          pre_exec: { doc_count: r.preExec ? 1 : 0 },
          bundle_name: { buckets: r.name ? [{ key: r.name, doc_count: 1 }] : [] },
          stages: { buckets: (r.validators ?? []).map(key => ({ key, doc_count: 1 })) },
        };
      }

      describe('an error stage after the block (chains that keep running after a block)', () => {
        const ts = '2025-01-20T09:00:00Z';

        it('blocked at Stage 1, Stage 3 = 999: blocked at stage 1, not a stage error', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'g', host: 'h1', ts, stagesRun: 4, blockedValidators: ['Stage 1'] })]],
            inconclusivePages: [[errored({ bundle: 'g', host: 'h1', ts, name: 'Gentlemen', validators: ['Stage 3'] })]],
            bundleMeta: { g: { name: 'Gentlemen' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[0]).toEqual({ stage: 1, blocked: 1, alertedNotBlocked: 0, bundleNames: ['Gentlemen'] });
          expect(res).toMatchObject({ chains: 1, inconclusive: 0, stageErrors: 0, blockedBeforeRun: 0 });
        });

        it('a 260 stage after the block does not void it either', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'g', host: 'h1', ts, stagesRun: 2, blockedValidators: ['Stage 2'] })]],
            inconclusivePages: [[errored({ bundle: 'g', host: 'h1', ts, preExec: true, validators: ['Stage 4'] })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[1].blocked).toBe(1);
          expect(res).toMatchObject({ inconclusive: 0, blockedBeforeRun: 0 });
        });

        it('an error stage before the block keeps the run a stage error', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'g', host: 'h1', ts, stagesRun: 3, blockedValidators: ['Stage 3'] })]],
            inconclusivePages: [[errored({ bundle: 'g', host: 'h1', ts, validators: ['Stage 2'] })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[2].blocked).toBe(0);
          expect(res).toMatchObject({ chains: 0, inconclusive: 1, stageErrors: 1 });
        });

        it('an error stage without a "Stage N" validator keeps the run a stage error', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'g', host: 'h1', ts, stagesRun: 3, blockedValidators: ['Stage 1'] })]],
            inconclusivePages: [[errored({ bundle: 'g', host: 'h1', ts, validators: ['Exfil check'] })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[0].blocked).toBe(0);
          expect(res.stageErrors).toBe(1);
        });

        it('a blocked stage without a "Stage N" validator keeps the run a stage error', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'g', host: 'h1', ts, stagesRun: 3, blockedValidators: ['Defender check'] })]],
            inconclusivePages: [[errored({ bundle: 'g', host: 'h1', ts, validators: ['Stage 3'] })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res.chains).toBe(0);
          expect(res.stageErrors).toBe(1);
        });

        it('a newer errored run still supersedes an older blocked run', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'g', host: 'h1', ts: '2025-01-10T09:00:00Z', stagesRun: 4, blockedValidators: ['Stage 1'] })]],
            inconclusivePages: [[errored({ bundle: 'g', host: 'h1', ts, validators: ['Stage 3'] })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[0].blocked).toBe(0);
          expect(res.stageErrors).toBe(1);
        });

        it('the inconclusive composite asks for the error stages\' numbers', async () => {
          routeSearch({ bundlePages: [[]] });
          await createService().getChainDepth(params);
          const req = searchesWith('bundle_inconclusive')[0];
          expect(req.aggs.bundle_inconclusive.aggs.stages).toEqual({ terms: { field: 'f0rtika.control_validator', size: 20 } });
        });
      });

      describe('blocked before running vs stage errors', () => {
        it('a stage blocked before it ran (260) counts as blockedBeforeRun, with its bundle name', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 1 })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', preExec: true, name: 'Chain One' })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res).toMatchObject({ blockedBeforeRun: 1, blockedBeforeRunBundleNames: ['Chain One'], stageErrors: 0, inconclusive: 1, chains: 0 });
        });

        it('a stage error (999) counts as stageErrors', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 1 })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', name: 'Chain One' })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res).toMatchObject({ blockedBeforeRun: 0, blockedBeforeRunBundleNames: [], stageErrors: 1, inconclusive: 1 });
        });

        it('a run with both a 260 and a 999 stage counts as blocked before running', async () => {
          const both = { ...errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', preExec: true, name: 'Chain One' }), doc_count: 2 };
          routeSearch({ bundlePages: [[]], inconclusivePages: [[both]] });
          const res = await createService().getChainDepth(params);
          expect(res).toMatchObject({ blockedBeforeRun: 1, stageErrors: 0 });
        });

        it('a newer pre-execution block supersedes an older conclusive run', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z', stagesRun: 1, blocked: true })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', preExec: true, name: 'Chain One' })]],
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[0].blocked).toBe(0);
          expect(res.blockedBeforeRun).toBe(1);
        });

        it('both counts read 0 under a result=protected filter', async () => {
          routeSearch({
            bundlePages: [[]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', preExec: true, name: 'Chain One' })]],
          });
          const res = await createService().getChainDepth({ ...params, result: 'protected' });
          expect(res).toMatchObject({ blockedBeforeRun: 0, stageErrors: 0, inconclusive: 0 });
        });

        it('the inconclusive composite asks which runs had a 260 stage', async () => {
          routeSearch({ bundlePages: [[]] });
          await createService().getChainDepth(params);
          const req = searchesWith('bundle_inconclusive')[0];
          expect(req.aggs.bundle_inconclusive.aggs.pre_exec).toEqual({ filter: { term: { 'event.ERROR': 260 } } });
        });
      });

      describe('inconclusive chains (R8)', () => {
        it('stage 1 = 101, stage 2 = 999 (error): inconclusive, not end to end', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 1 })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z' })]],
            bundleMeta: { b1: { name: 'Chain One' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res).toEqual({ chains: 0, buckets: emptyBuckets, endToEnd: 0, endToEndAlerted: 0, endToEndBundleNames: [], endToEndAlertedBundleNames: [], endToEndUndetectedBundleNames: [], agentTerminated: 0, agentTerminatedBundleNames: [], inconclusive: 1, blockedBeforeRun: 0, blockedBeforeRunBundleNames: [], stageErrors: 1 });
        });

        it('stage 1 = 101, stage 2 = 260 (ASR blocked pre-execution): inconclusive, not end to end', async () => {
          // ES side: 260 is outside the excluded codes, so the stage doc matches the
          // inconclusive composite (asserted on the query body below and against live ES).
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 1 })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z' })]],
            bundleMeta: { b1: { name: 'Chain One' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res.endToEnd).toBe(0);
          expect(res.inconclusive).toBe(1);
          const filters = searchesWith('bundle_inconclusive')[0].query.bool.filter;
          expect(JSON.stringify(filters)).not.toContain('260');
        });

        it('a newer run that errored at stage 1 supersedes the older conclusive run', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z', stagesRun: 1, blocked: true })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z' })]],
            bundleMeta: { b1: { name: 'Chain One' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[0].blocked).toBe(0);
          expect(res.chains).toBe(0);
          expect(res.inconclusive).toBe(1);
        });

        it('an older errored run does not touch a newer conclusive run', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 2, blocked: true })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z' })]],
            bundleMeta: { b1: { name: 'Chain One' } },
          });
          const res = await createService().getChainDepth(params);
          expect(res.buckets[1].blocked).toBe(1);
          expect(res.inconclusive).toBe(0);
        });

        it('counts each (org, bundle, host) once, however many errored runs it has', async () => {
          routeSearch({
            bundlePages: [[]],
            inconclusivePages: [[
              errored({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z' }),
              errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z' }),
              errored({ bundle: 'b1', host: 'h2', ts: '2025-01-20T09:00:00Z' }),
              errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', oid: 'org-b' }),
            ]],
          });
          const res = await createService().getChainDepth(params);
          expect(res.inconclusive).toBe(3);
        });

        it('the inconclusive composite uses the snapshot filters, non-CH bundles and the not-conclusive-not-skipped codes', async () => {
          routeSearch({ bundlePages: [[]] });
          const svc = createService();
          const exclusion = { bool: { must_not: [{ term: { 'f0rtika.test_name': 'excluded-test' } }] } };
          (svc as any).getRiskAcceptanceService().buildExclusionFilter.mockResolvedValue(exclusion);
          await svc.getChainDepth({ ...params, org: 'org-a', threatActors: 'APT29' });
          const req = searchesWith('bundle_inconclusive')[0];
          const filters = req.query.bool.filter;
          expect(filters).toContainEqual((createService() as any).PER_BUNDLE_FILTER);
          expect(filters).toContainEqual({ exists: { field: 'event.ERROR' } });
          expect(filters).toContainEqual({ term: { 'routing.oid': 'org-a' } });
          expect(filters).toContainEqual(exclusion);
          expect(filters).toContainEqual({ range: { 'routing.event_time': { gte: '2025-01-01T00:00:00.000Z', lte: '2025-01-31T00:00:00.000Z' } } });
          expect(JSON.stringify(filters)).toContain('APT29');
          expect(filters).not.toContainEqual(SCORED);
          // An EDR-stopped error stage settles its run, so it never makes the run inconclusive.
          expect(filters).toContainEqual({ bool: { must_not: [{ terms: { 'event.ERROR': [0, 101, 105, 126, 127, 200] } }, EDR_PREVENTED_ERROR_STAGE] } });
          expect(req.aggs.bundle_inconclusive.composite.sources).toEqual([
            { oid: { terms: { field: 'routing.oid', missing_bucket: true } } },
            { bundle: { terms: { field: 'f0rtika.bundle_id' } } },
            { host: { terms: { field: 'routing.hostname' } } },
            { ts: { terms: { field: 'routing.event_time' } } },
          ]);
          expect(req.aggs.bundle_inconclusive.composite.size).toBe(1000); // sub-aggregations: bundle-run page size
          expect(Object.keys(req.aggs.bundle_inconclusive.aggs)).toEqual(['pre_exec', 'bundle_name', 'stages']);
        });

        it('result=protected|unprotected shows no inconclusive chains; a superseded pair still stays out', async () => {
          routeSearch({
            bundlePages: [[chain({ bundle: 'b1', host: 'h1', ts: '2025-01-10T09:00:00Z', stagesRun: 3 })]],
            inconclusivePages: [[errored({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z' })]],
            bundleMeta: { b1: { name: 'Chain One' } },
          });
          const res = await createService().getChainDepth({ ...params, result: 'unprotected' });
          expect(res).toMatchObject({ chains: 0, endToEnd: 0, inconclusive: 0 });
        });

        it('a repeated request is served from the cache', async () => {
          routeSearch({ bundlePages: [[]] });
          const svc = createService();
          await svc.getChainDepth(params);
          await svc.getChainDepth(params);
          expect(searchesWith('bundle_inconclusive')).toHaveLength(1);
        });
      });

      it('applies the outcome filters after the latest pick', async () => {
        routeSearch({
          bundlePages: [[
            chain({ bundle: 'b1', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 2, blocked: true }),
            chain({ bundle: 'b2', host: 'h1', ts: '2025-01-20T09:00:00Z', stagesRun: 3 }),
          ]],
          bundleMeta: { b1: { name: 'Chain One' }, b2: { name: 'Chain Two' } },
        });
        const res = await createService().getChainDepth({ ...params, result: 'unprotected' });
        expect(res.chains).toBe(1);
        expect(res.endToEnd).toBe(1);
      });
    });

    describe('latest-basis breakdowns', () => {
      const params = makeParams({ from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z' });
      function pair(o: Partial<PairRunT> & { pairKey: string }): PairRunT {
        return {
          ts: 1, protected: false, strictProtected: false, errorCodes: [101], errorNames: [],
          hostname: 'h1', testName: 'T', techniques: [], ...o,
        };
      }
      function stub(pairs: PairRunT[]) {
        const svc = createService();
        vi.spyOn(svc, 'getLatestPairs').mockResolvedValue(pairs);
        return svc;
      }

      describe('byHostnameLatest', () => {
        it('one entry per host, counts are pairs, sorted by total desc', async () => {
          const res = await stub([
            pair({ pairKey: 'a', hostname: 'h1', protected: true }),
            pair({ pairKey: 'b', hostname: 'h1' }),
            pair({ pairKey: 'c', hostname: 'h1', protected: true }),
            pair({ pairKey: 'd', hostname: 'h2' }),
          ]).getDefenseScoreByHostnameLatest(params);
          expect(res).toEqual([
            { hostname: 'h1', score: 66.67, protected: 2, unprotected: 1, total: 3 },
            { hostname: 'h2', score: 0, protected: 0, unprotected: 1, total: 1 },
          ]);
        });
        it('honours params.limit', async () => {
          const res = await stub([
            pair({ pairKey: 'a', hostname: 'h1' }), pair({ pairKey: 'b', hostname: 'h2' }),
          ]).getDefenseScoreByHostnameLatest({ ...params, limit: 1 });
          expect(res).toHaveLength(1);
        });
      });

      describe('techniqueDistributionLatest', () => {
        it('a pair with [T1, T2] counts under both', async () => {
          const res = await stub([
            pair({ pairKey: 'a', protected: true, techniques: ['T1', 'T2'] }),
            pair({ pairKey: 'b', techniques: ['T2'] }),
          ]).getTechniqueDistributionLatest(params);
          expect(res).toEqual([
            { technique: 'T2', protected: 1, unprotected: 1 },
            { technique: 'T1', protected: 1, unprotected: 0 },
          ]);
        });
        it('pairs without techniques are omitted', async () => {
          expect(await stub([pair({ pairKey: 'a' })]).getTechniqueDistributionLatest(params)).toEqual([]);
        });
        it('scores each bundle stage by its own result, even in any-stage mode', async () => {
          // In any-stage mode a bundle is one pair whose verdict is "any stage
          // protected". Applied per technique, that marks a technique protected
          // even when its own stage got through. The technique chart therefore
          // always uses per-stage (per-control) pairs.
          const svc = stub([
            pair({ pairKey: 'o|b1::stage-1|h1', protected: true, techniques: ['T1190'] }),
            pair({ pairKey: 'o|b1::stage-3|h1', techniques: ['T1486'] }),
          ]);
          const res = await svc.getTechniqueDistributionLatest({ ...params, scoringMode: 'any-stage' });
          expect(svc.getLatestPairs).toHaveBeenCalledWith(expect.objectContaining({ scoringMode: 'all-stages' }));
          expect(res).toEqual([
            { technique: 'T1190', protected: 1, unprotected: 0 },
            { technique: 'T1486', protected: 0, unprotected: 1 },
          ]);
        });
      });

      describe('testCoverageLatest', () => {
        it('groups by testName; any-stage bundle pair groups under bundle name', async () => {
          const res = await stub([
            pair({ pairKey: 'o|u1|h1', testName: 'Test One', protected: true }),
            pair({ pairKey: 'o|u1|h2', testName: 'Test One' }),
            pair({ pairKey: 'o|bundle:b1|h1', testName: 'Bundle One', protected: true }),
            pair({ pairKey: 'o|bundle:b1|h2', testName: 'Bundle One', protected: true }),
            pair({ pairKey: 'o|bundle:b1|h3', testName: 'Bundle One' }),
          ]).getTestCoverageLatest({ ...params, scoringMode: 'any-stage' });
          expect(res).toEqual([
            { name: 'Bundle One', protected: 2, unprotected: 1 },
            { name: 'Test One', protected: 1, unprotected: 1 },
          ]);
        });
        it('omits pairs with an empty testName', async () => {
          expect(await stub([pair({ pairKey: 'a', testName: '' })]).getTestCoverageLatest(params)).toEqual([]);
        });
      });

      describe('byCategoryLatest', () => {
        it('nested subcategories sum to the category; categories with no pairs are omitted; sorted score desc / subcategory count desc', async () => {
          const res = await stub([
            pair({ pairKey: 'a', category: 'intel-driven', subcategory: 'kc', protected: true }),
            pair({ pairKey: 'b', category: 'intel-driven', subcategory: 'kc' }),
            pair({ pairKey: 'c', category: 'intel-driven', subcategory: 'lm', protected: true }),
            pair({ pairKey: 'd', category: 'cyber-hygiene', subcategory: 'cfg', protected: true }),
            pair({ pairKey: 'e' }), // no category: not emitted
          ]).getDefenseScoreByCategoryWithSubcategoriesLatest(params);
          expect(res).toEqual([
            {
              category: 'cyber-hygiene', score: 100, count: 1, protected: 1, unprotected: 0,
              subcategories: [{ subcategory: 'cfg', score: 100, count: 1, protected: 1, unprotected: 0 }],
            },
            {
              category: 'intel-driven', score: 66.67, count: 3, protected: 2, unprotected: 1,
              subcategories: [
                { subcategory: 'kc', score: 50, count: 2, protected: 1, unprotected: 1 },
                { subcategory: 'lm', score: 100, count: 1, protected: 1, unprotected: 0 },
              ],
            },
          ]);
          const intel = res[1];
          expect(intel.subcategories.reduce((n, s) => n + s.count, 0)).toBe(intel.count);
        });
      });

      describe('threatActorCoverageLatest', () => {
        it('groups pairs by actor, skips pairs without one, worst coverage first', async () => {
          const res = await stub([
            pair({ pairKey: 'o|u1|h1', threatActor: 'APT29', testName: 'Test One', protected: true, ts: Date.parse('2025-01-10T00:00:00Z') }),
            pair({ pairKey: 'o|u1|h2', threatActor: 'APT29', testName: 'Test One', ts: Date.parse('2025-01-12T00:00:00Z') }),
            pair({ pairKey: 'o|u2|h1', threatActor: 'APT29', testName: 'Test Two', protected: true, ts: Date.parse('2025-01-11T00:00:00Z') }),
            pair({ pairKey: 'o|u3|h1', threatActor: 'Lazarus', testName: 'Test Three', ts: Date.parse('2025-01-05T00:00:00Z') }),
            pair({ pairKey: 'o|u4|h1', testName: 'No Actor', protected: true }),
          ]).getThreatActorCoverageLatest(params);
          expect(res).toEqual([
            {
              threatActor: 'Lazarus', coverage: 0, testCount: 1, protectedCount: 0, totalExecutions: 1,
              pairCount: 1, lastTestedAt: '2025-01-05T00:00:00.000Z',
            },
            {
              threatActor: 'APT29', coverage: 66.67, testCount: 2, protectedCount: 2, totalExecutions: 3,
              pairCount: 3, lastTestedAt: '2025-01-12T00:00:00.000Z',
            },
          ]);
        });
        it('coverage uses the combined verdict (detected-only counts as protected)', async () => {
          const [item] = await stub([
            pair({ pairKey: 'a', threatActor: 'APT29', protected: true, strictProtected: false }),
            pair({ pairKey: 'b', threatActor: 'APT29' }),
          ]).getThreatActorCoverageLatest(params);
          expect(item).toMatchObject({ coverage: 50, protectedCount: 1 });
        });
        it('an any-stage bundle pair counts under its bundle name', async () => {
          const svc = stub([
            pair({ pairKey: 'o|bundle:b1|h1', threatActor: 'APT29', testName: 'Bundle One', protected: true }),
            pair({ pairKey: 'o|bundle:b1|h2', threatActor: 'APT29', testName: 'Bundle One' }),
          ]);
          const [item] = await svc.getThreatActorCoverageLatest({ ...params, scoringMode: 'any-stage' });
          expect(svc.getLatestPairs).toHaveBeenCalledWith(expect.objectContaining({ scoringMode: 'any-stage' }));
          expect(item).toMatchObject({ threatActor: 'APT29', testCount: 1, pairCount: 2, coverage: 50 });
        });
        it('ties on coverage: more pairs first, then name', async () => {
          const res = await stub([
            pair({ pairKey: 'a', threatActor: 'B' }),
            pair({ pairKey: 'b', threatActor: 'A' }),
            pair({ pairKey: 'c', threatActor: 'C' }),
            pair({ pairKey: 'd', threatActor: 'C' }),
          ]).getThreatActorCoverageLatest(params);
          expect(res.map(r => r.threatActor)).toEqual(['C', 'A', 'B']);
        });
        it('no pairs with an actor -> empty list', async () => {
          expect(await stub([pair({ pairKey: 'a' })]).getThreatActorCoverageLatest(params)).toEqual([]);
        });
      });

      describe('techniqueOutcomes', () => {
        it('splits each technique into blocked (strict), detected-only and got-through', async () => {
          const res = await stub([
            pair({ pairKey: 'a', techniques: ['T1059'], protected: true, strictProtected: true, ts: Date.parse('2025-01-10T00:00:00Z') }),
            pair({ pairKey: 'b', techniques: ['T1059', 'T1105'], protected: true, strictProtected: false, ts: Date.parse('2025-01-15T00:00:00Z') }),
            pair({ pairKey: 'c', techniques: ['T1059'], ts: Date.parse('2025-01-12T00:00:00Z') }),
            pair({ pairKey: 'd', techniques: [] }),
          ]).getTechniqueOutcomes(params);
          expect(res).toEqual([
            { technique: 'T1059', protected: 1, detected: 1, unprotected: 1, lastTestedAt: '2025-01-15T00:00:00.000Z' },
            { technique: 'T1105', protected: 0, detected: 1, unprotected: 0, lastTestedAt: '2025-01-15T00:00:00.000Z' },
          ]);
        });
        it('always per-stage, even in any-stage mode', async () => {
          const svc = stub([]);
          await svc.getTechniqueOutcomes({ ...params, scoringMode: 'any-stage' });
          expect(svc.getLatestPairs).toHaveBeenCalledWith(expect.objectContaining({ scoringMode: 'all-stages' }));
        });
        it('returns every technique (no top-N cap)', async () => {
          const pairs = Array.from({ length: 60 }, (_, i) =>
            pair({ pairKey: `p${i}`, techniques: [`T${1000 + i}`] }));
          const res = await stub(pairs).getTechniqueOutcomes(params);
          expect(res).toHaveLength(60);
        });
      });

      it('breakdowns call getLatestPairs with the request params', async () => {
        const svc = stub([]);
        await svc.getTestCoverageLatest({ ...params, scoringMode: 'any-stage' });
        expect(svc.getLatestPairs).toHaveBeenCalledWith(expect.objectContaining({ scoringMode: 'any-stage' }));
      });
    });
  });
});
