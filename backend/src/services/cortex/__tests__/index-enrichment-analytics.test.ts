import { describe, it, expect, vi, beforeEach } from 'vitest';

// Cortex XDR reuses the shared enrichment pass and analytics queries with its
// own index and flag prefix. These tests pin that wiring and the mapping.

const mockGetSettings = vi.fn();
const mockSearch = vi.fn();
const indices = { exists: vi.fn(), create: vi.fn(), putMapping: vi.fn() };
vi.mock('../../analytics/settings.js', () => ({ SettingsService: class { getSettings = mockGetSettings; } }));
vi.mock('../../analytics/client.js', () => ({ createEsClient: () => ({ search: mockSearch, indices }) }));
const API_URL = 'https://api-example.xdr.us.paloaltonetworks.com';
vi.mock('../../integrations/settings.js', () => ({
  IntegrationsSettingsService: class { getCortexCredentials = () => ({ api_url: API_URL }); },
}));

const revision = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock('../defaults.js', async (importActual) => {
  const actual = await importActual<typeof import('../defaults.js')>();
  return { ...actual, get CORTEX_RULE_REVISION() { return revision.value ?? actual.CORTEX_RULE_REVISION; } };
});

const {
  CORTEX_INDEX, CORTEX_INDEX_MAPPING, CORTEX_POSTURE_INDEX, CORTEX_POSTURE_MAPPING, ensureCortexIndex, ensureCortexPostureIndex,
} = await import('../index-management.js');
const { SENTINELONE_INDEX_MAPPING } = await import('../../sentinelone/index-management.js');
const { cortexTenantKey, transformCortexAlert } = await import('../normalize.js');
const { CortexEnrichmentService } = await import('../enrichment.service.js');
const { CortexAnalyticsService } = await import('../analytics.service.js');

const props: Record<string, object> = CORTEX_INDEX_MAPPING.mappings.properties;

beforeEach(() => {
  vi.clearAllMocks();
  revision.value = undefined;
  mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200', indexPattern: 'achilles-results-*' });
});

describe('Cortex index mapping', () => {
  it('maps exactly the fields a stored alert document has, plus the correlation object', () => {
    const doc = transformCortexAlert({ alert_id: '1', host_name: 'WIN-HOST-01' });
    expect(Object.keys(props).sort()).toEqual([...Object.keys(doc ?? {}), 'tenant', 'f0rtika'].sort());
  });

  it('maps the tenant as a keyword: auto-resolve selects by it', () => {
    expect(props.tenant).toEqual({ type: 'keyword' });
  });

  it('maps the mark of an attempted write as a date', () => {
    expect(props.f0rtika).toMatchObject({ properties: { auto_resolve_attempted_at: { type: 'date' } } });
  });

  it('maps dates as date, and every field it shares with SentinelOne the same way', () => {
    for (const field of ['timestamp', 'created_at', 'updated_at', 'resolved_at']) expect(props[field], field).toEqual({ type: 'date' });
    const s1: Record<string, object> = SENTINELONE_INDEX_MAPPING.mappings.properties;
    const shared = Object.keys(props).filter((f) => f in s1 && f !== 'f0rtika');
    expect(shared).toEqual(expect.arrayContaining(['evidence_hostnames', 'evidence_filenames', 'evidence_filepaths', 'mitre_techniques', 'prevention_action']));
    for (const field of shared) expect(props[field], field).toEqual(s1[field]);
  });
});

describe('ensureCortexIndex', () => {
  it('creates a missing index with the mapping', async () => {
    indices.exists.mockResolvedValue(false);
    await ensureCortexIndex();
    expect(indices.create).toHaveBeenCalledWith(expect.objectContaining({ index: 'achilles-cortex', mappings: CORTEX_INDEX_MAPPING.mappings }));
  });

  it('updates the mapping of an existing index without trying to create it', async () => {
    indices.exists.mockResolvedValue(true);
    indices.putMapping.mockResolvedValue({ acknowledged: true });
    await ensureCortexIndex();
    expect(indices.create).not.toHaveBeenCalled();
    expect(indices.putMapping).toHaveBeenCalledWith({ index: CORTEX_INDEX, properties: props });
  });

  it('tolerates a create race and rethrows anything else', async () => {
    indices.exists.mockResolvedValue(false);
    indices.create.mockRejectedValueOnce({ statusCode: 400 });
    await expect(ensureCortexIndex()).resolves.toBeUndefined();
    indices.create.mockRejectedValueOnce(new Error('cluster down'));
    await expect(ensureCortexIndex()).rejects.toThrow('cluster down');
  });

  it('throws when Elasticsearch is not configured', async () => {
    mockGetSettings.mockReturnValue({ configured: false });
    await expect(ensureCortexIndex()).rejects.toThrow('not configured');
  });
});

describe('ensureCortexPostureIndex', () => {
  it('creates a missing index, and updates the mapping of an existing one', async () => {
    indices.exists.mockResolvedValueOnce(false);
    await ensureCortexPostureIndex();
    expect(indices.create).toHaveBeenCalledWith(expect.objectContaining({ index: 'achilles-cortex-posture', mappings: CORTEX_POSTURE_MAPPING.mappings }));
    indices.exists.mockResolvedValueOnce(true);
    indices.putMapping.mockResolvedValue({ acknowledged: true });
    await ensureCortexPostureIndex();
    expect(indices.create).toHaveBeenCalledTimes(1);
    expect(indices.putMapping).toHaveBeenCalledWith({ index: CORTEX_POSTURE_INDEX, properties: CORTEX_POSTURE_MAPPING.mappings.properties });
  });
});

describe('Cortex services', () => {
  it('the enrichment pass at revision 1 selects nothing by rule revision', async () => {
    const search = vi.fn().mockResolvedValue({ hits: { hits: [] } });
    await new CortexEnrichmentService({ search } as never, 'achilles-results-*').runEnrichmentPass();
    expect(search).toHaveBeenCalledTimes(1);
    const query = JSON.stringify(search.mock.calls[0][0].query);
    expect(query).toContain('f0rtika.cortex_detected');
    expect(query).not.toContain('rule_revision');
  });

  it('a raised CORTEX_RULE_REVISION reaches the pass: Cortex results flagged under another one are selected', async () => {
    revision.value = 2;
    const search = vi.fn().mockResolvedValue({ hits: { hits: [] }, aggregations: { oldest: { value: 1 } } });
    await new CortexEnrichmentService({ search } as never, 'achilles-results-*').runEnrichmentPass();
    const scan = search.mock.calls.map(([req]) => req).find((req) => req.index === 'achilles-results-*');
    expect(scan.query.bool.filter.at(-1).bool.should).toContainEqual({
      bool: {
        should: [{ term: { 'f0rtika.cortex_detected': true } }, { term: { 'f0rtika.cortex_stage_detected': true } }],
        minimum_should_match: 1,
        must_not: [{ term: { 'f0rtika.cortex_rule_revision': 2 } }],
      },
    });
  });

  it('analytics read alerts from achilles-cortex', async () => {
    mockSearch.mockResolvedValue({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    await new CortexAnalyticsService().getAlerts({});
    expect(mockSearch.mock.calls[0][0].index).toBe('achilles-cortex');
  });

  it('the alert list names the source type where the document has one, and only there', async () => {
    mockSearch.mockResolvedValue({
      hits: { total: { value: 3 }, hits: [
        { _source: { alert_id: '1', source_type: 'agent' } },
        { _source: { alert_id: '2', source_type: 'other' } },
        { _source: { alert_id: '3' } },
      ] },
      aggregations: {},
    });
    const { data } = await new CortexAnalyticsService().getAlerts({});
    expect(data.map((a) => a.source_type)).toEqual(['agent', 'other', undefined]);
    expect(data[2]).not.toHaveProperty('source_type');
    expect(mockSearch.mock.calls[0][0]).not.toHaveProperty('_source'); // whole documents: no list to extend
  });

  it('the score comparison shows this tenant\'s protection score as the posture series', async () => {
    const at = '2026-12-20T10:00:00.000Z';
    mockSearch.mockImplementation(async ({ index }: { index: string }) => (index === CORTEX_POSTURE_INDEX
      ? { hits: { hits: [
        { _source: { timestamp: at, protection: { score: 75 } } },
        { _source: { timestamp: '2026-12-21T10:00:00.000Z', protection: { score: null } } },
      ] } }
      : { hits: { total: { value: 0 }, hits: [] }, aggregations: { daily: { buckets: [] }, by_day: { buckets: [] } } }));
    const scores = await new CortexAnalyticsService().getScoreComparison(30);
    expect(JSON.stringify(scores)).toContain('"ztaScore":75');
    const req = mockSearch.mock.calls.map((c) => c[0]).find((r) => r.index === CORTEX_POSTURE_INDEX);
    expect(req.query.bool.filter).toEqual([
      { term: { doc_type: 'protection_score' } }, { term: { tenant: cortexTenantKey(API_URL) } }, { range: { timestamp: { gte: 'now-30d' } } },
    ]);
  });
});
