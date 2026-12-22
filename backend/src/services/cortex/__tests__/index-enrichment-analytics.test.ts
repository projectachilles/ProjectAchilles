import { describe, it, expect, vi, beforeEach } from 'vitest';

// Cortex XDR reuses the shared enrichment pass and analytics queries with its
// own index and flag prefix. These tests pin that wiring and the mapping.

const mockGetSettings = vi.fn();
const mockSearch = vi.fn();
const indices = { exists: vi.fn(), create: vi.fn(), putMapping: vi.fn() };
vi.mock('../../analytics/settings.js', () => ({ SettingsService: class { getSettings = mockGetSettings; } }));
vi.mock('../../analytics/client.js', () => ({ createEsClient: () => ({ search: mockSearch, indices }) }));

const { CORTEX_INDEX, CORTEX_INDEX_MAPPING, ensureCortexIndex } = await import('../index-management.js');
const { SENTINELONE_INDEX_MAPPING } = await import('../../sentinelone/index-management.js');
const { transformCortexAlert } = await import('../normalize.js');
const { CortexEnrichmentService } = await import('../enrichment.service.js');
const { CortexAnalyticsService } = await import('../analytics.service.js');

const props: Record<string, object> = CORTEX_INDEX_MAPPING.mappings.properties;

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSettings.mockReturnValue({ configured: true, connectionType: 'direct', node: 'http://localhost:9200', indexPattern: 'achilles-results-*' });
});

describe('Cortex index mapping', () => {
  it('maps exactly the fields an alert document has, plus the correlation object', () => {
    const doc = transformCortexAlert({ alert_id: '1', host_name: 'WIN-HOST-01' });
    expect(Object.keys(props).sort()).toEqual([...Object.keys(doc ?? {}), 'f0rtika'].sort());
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

describe('Cortex services', () => {
  it('the enrichment pass at revision 1 selects nothing by rule revision', async () => {
    const search = vi.fn().mockResolvedValue({ hits: { hits: [] } });
    await new CortexEnrichmentService({ search } as never, 'achilles-results-*').runEnrichmentPass();
    expect(search).toHaveBeenCalledTimes(1);
    const query = JSON.stringify(search.mock.calls[0][0].query);
    expect(query).toContain('f0rtika.cortex_detected');
    expect(query).not.toContain('rule_revision');
  });

  it('analytics read alerts from achilles-cortex', async () => {
    mockSearch.mockResolvedValue({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    await new CortexAnalyticsService().getAlerts({});
    expect(mockSearch.mock.calls[0][0].index).toBe('achilles-cortex');
  });
});
