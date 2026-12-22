import { describe, it, expect, vi } from 'vitest';
import type { AnalyticsSettings } from '../../../types/analytics.js';

// The execution row carries a person's confirmation on the result, so the
// console can label the row as the server filters it. Only where there is
// one, and only while the release counts one.

const gate = vi.hoisted(() => ({ on: true }));
vi.mock('../../readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../readings/config.js')>()),
  confirmationAvailable: () => gate.on,
  overridesHonoured: () => gate.on,
}));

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

const { ElasticsearchService } = await import('../elasticsearch.js');

const settings: AnalyticsSettings = {
  connectionType: 'direct', node: 'http://localhost:9200', apiKey: 'test-key', indexPattern: 'achilles-results-*', configured: true,
};
const TASK = '3f2a9c1e-5b7d-4e8a-9c0b-1d2e3f4a5b6c';
const TEST = '5d0e6a41-7c1b-4e0f-9a52-3b1c8d2f6e10';

async function rowOf(source: Record<string, unknown>): Promise<Record<string, unknown>> {
  mockCount.mockResolvedValue({ count: 1 });
  mockSearch.mockResolvedValue({ hits: { hits: [{ _id: TASK, _source: { 'f0rtika.test_uuid': TEST, 'event.ERROR': 999, ...source } }] } });
  const res = await new ElasticsearchService(settings).getPaginatedExecutions({ page: 1, pageSize: 10 } as any);
  return res.data[0] as unknown as Record<string, unknown>;
}
const confirmedKeys = (row: Record<string, unknown>) => Object.keys(row).filter((k) => k.startsWith('confirmed')).sort();

describe('a person\'s confirmation on an execution row', () => {
  const STOPPED = {
    'f0rtika.confirmed_detected': true, 'f0rtika.confirmed_stage_detected': true, 'f0rtika.confirmed_prevented': true,
    'f0rtika.confirmed_stage_prevented': true, 'f0rtika.confirmed_override_id': 7,
  };

  it('is on the row where the result has one', async () => {
    gate.on = true;
    const row = await rowOf(STOPPED);
    expect(row).toMatchObject({ confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true });
    expect(await rowOf({ 'f0rtika.confirmed_detected': true })).toMatchObject({ confirmed_detected: true });
  });

  it('is absent, not false, where there is none: a row without one is what it always was', async () => {
    gate.on = true;
    expect(confirmedKeys(await rowOf({}))).toEqual([]);
    // A field taken off by a revocation is null on the document.
    expect(confirmedKeys(await rowOf({ 'f0rtika.confirmed_detected': null, 'f0rtika.confirmed_prevented': false }))).toEqual([]);
  });

  it('says what a person set aside, and keeps the EDR\'s flags as the EDR wrote them', async () => {
    gate.on = true;
    const EDR = { 'f0rtika.defender_detected': true, 'f0rtika.defender_stage_detected': true, 'f0rtika.defender_stage_prevented': true, 'f0rtika.defender_prevention_action': 'blocked' };
    const row = await rowOf({ ...EDR, 'f0rtika.confirmed_not_prevented': true, 'f0rtika.confirmed_not_detected': true, 'f0rtika.confirmed_override_id': 9 });
    expect(row).toMatchObject({ defender_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked', confirmed_not_prevented: true, confirmed_not_detected: true });
    expect(confirmedKeys(await rowOf({ ...EDR, 'f0rtika.confirmed_not_prevented': true }))).toEqual(['confirmed_not_prevented']);
    expect(confirmedKeys(await rowOf({ ...EDR, 'f0rtika.confirmed_not_prevented': false, 'f0rtika.confirmed_not_detected': null }))).toEqual([]);
  });

  it('is not read at all while confirming is off', async () => {
    gate.on = false;
    expect(confirmedKeys(await rowOf(STOPPED))).toEqual([]);
    expect(confirmedKeys(await rowOf({ 'f0rtika.confirmed_not_prevented': true, 'f0rtika.confirmed_not_detected': true }))).toEqual([]);
  });
});
