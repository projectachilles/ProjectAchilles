import { describe, it, expect, vi } from 'vitest';
import type { AnalyticsSettings } from '../../../types/analytics.js';

// The execution row carries the task that produced it, taken from the result
// document's id, so a run's detail can ask for what is kept by task (its
// reading). A document that is no task's carries none.

const mockSearch = vi.fn();
const mockCount = vi.fn();

vi.mock('@elastic/elasticsearch', () => ({
  Client: vi.fn().mockImplementation(function (this: any) {
    this.search = mockSearch;
    this.count = mockCount;
  }),
}));

vi.mock('../../risk-acceptance/risk-acceptance.service.js', () => ({
  RiskAcceptanceService: vi.fn().mockImplementation(function (this: any) {
    this.buildExclusionFilter = vi.fn().mockResolvedValue(null);
    this.invalidateCache = vi.fn();
  }),
}));

const { ElasticsearchService, taskIdOfHit } = await import('../elasticsearch.js');

const settings: AnalyticsSettings = {
  connectionType: 'direct', node: 'http://localhost:9200', apiKey: 'test-key', indexPattern: 'achilles-results-*', configured: true,
};

const TASK = '3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c';
const TEST = '5d0e6a41-7c1b-4e0f-9a52-3b1c8d2f6e10';

async function rowOf(_id: unknown, source: Record<string, unknown>) {
  mockCount.mockResolvedValue({ count: 1 });
  mockSearch.mockResolvedValue({ hits: { hits: [{ _id, _source: source }] } });
  const res = await new ElasticsearchService(settings).getPaginatedExecutions({ page: 1, pageSize: 10 } as any);
  return res.data[0];
}

describe('the task id of an execution row', () => {
  it('is the document id of a standalone result', async () => {
    expect((await rowOf(TASK, { 'f0rtika.test_uuid': TEST, 'event.ERROR': 101 })).task_id).toBe(TASK);
  });

  it('is the part before the control of a stage\'s result', async () => {
    const row = await rowOf(`${TASK}::T1572`, { 'f0rtika.test_uuid': `${TEST}::T1572`, 'f0rtika.bundle_id': TEST, 'f0rtika.is_bundle_control': true, 'event.ERROR': 999 });
    expect(row.task_id).toBe(TASK);
  });

  it('is absent, not empty, for a document that is no task\'s', async () => {
    // A seeded document has an id Elasticsearch made up.
    expect(await rowOf('kX9bZpEBq3vT0aWcQ1dR', { 'f0rtika.test_uuid': TEST, 'event.ERROR': 101 })).not.toHaveProperty('task_id');
    // A legacy bundle document is `<bundle id>::<control id>`.
    expect(await rowOf(`${TEST}::T1572`, { 'f0rtika.test_uuid': `${TEST}::T1572`, 'f0rtika.bundle_id': TEST, 'event.ERROR': 999 })).not.toHaveProperty('task_id');
    expect(await rowOf(undefined, { 'f0rtika.test_uuid': TEST, 'event.ERROR': 101 })).not.toHaveProperty('task_id');
  });
});

describe('taskIdOfHit', () => {
  it('takes a UUID that is not the test\'s own', () => {
    expect(taskIdOfHit(TASK, TEST)).toBe(TASK);
    expect(taskIdOfHit(`${TASK}::CH-DEF-001`, TEST)).toBe(TASK);
    expect(taskIdOfHit(TASK, undefined)).toBe(TASK);
  });

  it('refuses the test\'s own id in any case, an id that is no UUID, and a non-string', () => {
    expect(taskIdOfHit(`${TEST.toUpperCase()}::T1`, TEST)).toBeNull();
    expect(taskIdOfHit(`${TEST}::T1`, `${TEST}::T1`)).toBeNull();
    expect(taskIdOfHit('task-001', TEST)).toBeNull();
    expect(taskIdOfHit('', TEST)).toBeNull();
    expect(taskIdOfHit(42, TEST)).toBeNull();
    expect(taskIdOfHit(`${TASK}/../x`, TEST)).toBeNull();
  });
});
