import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AnalyticsSettings, AnalyticsQueryParams, ExtendedAnalyticsQueryParams } from '../../../types/analytics.js';

// A person's confirmation of what a run reading proposed, written on the run's
// result documents as `f0rtika.confirmed_*`, is counted where an EDR's own
// evidence is: an error-coded stage a person confirmed as stopped is a scored,
// Prevented result, exactly as one the EDR's own alert says it stopped
// (edr-prevented-error-stage-scoring.test.ts is this file's twin, and the
// numbers are the same). Only while the release lets a person confirm:
// the switch is the real one here, and it is off.
// These tests run the real queries against the in-memory ES.


const mockSearch = vi.fn();

vi.mock('@elastic/elasticsearch', () => ({
  Client: vi.fn().mockImplementation(function (this: any) {
    this.search = mockSearch;
  }),
}));

vi.mock('../../risk-acceptance/risk-acceptance.service.js', () => ({
  RiskAcceptanceService: vi.fn().mockImplementation(function (this: any) {
    this.buildExclusionFilter = vi.fn().mockResolvedValue(null);
    this.invalidateCache = vi.fn();
  }),
}));

const { ElasticsearchService } = await import('../elasticsearch.js');

import { useIndex as useIndexOn } from './helpers/inMemoryEs.js';
import type { Doc } from './helpers/inMemoryEs.js';

const useIndex = (docs: Doc[]) => useIndexOn(mockSearch, docs);

const LOCKBIT = 'c3f1a2b4-0000-4000-8000-000000000001';
const LOCKBIT_NAME = 'LockBit 3.0 Double Extortion';

/** A person confirmed that a control stopped this stage. */
const STOPPED = {
  'f0rtika.confirmed_detected': true,
  'f0rtika.confirmed_stage_detected': true,
  'f0rtika.confirmed_prevented': true,
  'f0rtika.confirmed_stage_prevented': true,
};
/** A person confirmed that an alert was about the run: on every document of the run, like an EDR's wide flag. */
const ALERTED = { 'f0rtika.confirmed_detected': true };

function stage(at: string, n: number, code: number, flags: Record<string, unknown> = {}): Doc {
  return {
    'routing.oid': 'org-a',
    'routing.hostname': 'h1',
    'routing.event_time': at,
    'f0rtika.category': 'intel-driven',
    'f0rtika.test_uuid': `${LOCKBIT}::LB-00${n}`,
    'f0rtika.test_name': `${LOCKBIT_NAME} - Stage ${n}`,
    'f0rtika.bundle_id': LOCKBIT,
    'f0rtika.bundle_name': LOCKBIT_NAME,
    'f0rtika.is_bundle_control': true,
    'f0rtika.control_id': `LB-00${n}`,
    'f0rtika.control_validator': `Stage ${n}`,
    'f0rtika.techniques': ['T1486'],
    'event.ERROR': code,
    'f0rtika.is_protected': code === 126 || code === 105 || code === 127,
    ...flags,
  };
}

/** Stages 1-2 ran unnoticed (101); stage 3 ended with `code` and `flags`. */
const run = (at: string, code: number, flags: Record<string, unknown> = {}): Doc[] =>
  [stage(at, 1, 101), stage(at, 2, 101), stage(at, 3, code, flags)];

function createService() {
  const settings: AnalyticsSettings = {
    connectionType: 'direct',
    node: 'http://localhost:9200',
    apiKey: 'test-key',
    indexPattern: 'achilles-results-*',
    configured: true,
  };
  return new ElasticsearchService(settings);
}

type Params = AnalyticsQueryParams & Partial<ExtendedAnalyticsQueryParams>;
const ANY_STAGE: Params = { from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z', basis: 'latest', scoringMode: 'any-stage' };
const ALL_STAGES: Params = { ...ANY_STAGE, scoringMode: 'all-stages' };
const T0 = '2025-01-10T09:00:00Z';

describe('a person\'s confirmation in scoring (confirming not released)', () => {
  beforeEach(() => {
    mockSearch.mockReset();
  });

  // No such field can be written while confirming is off. Were one there all the same, nothing would read it.
  it('counts the fields for nothing: score, breakdown, chain depth and error rate are those of the bare run', async () => {
    for (const flags of [STOPPED, ALERTED]) {
      const svc = createService();
      useIndex(run(T0, 999, flags));
      expect((await svc.getDefenseScoreLatest(ALL_STAGES)).pairCount).toBe(2);
      expect(await svc.getOutcomeBreakdown(ANY_STAGE)).toMatchObject({ pairCount: 1, prevented: 0, detected: 0, silent: 1 });
      expect(await svc.getDefenseScore({ from: ANY_STAGE.from, to: ANY_STAGE.to })).toMatchObject({ totalExecutions: 2, score: 0, protectedCount: 0, detectedCount: 0 });
      expect(await svc.getChainDepth(ANY_STAGE)).toMatchObject({ chains: 0, inconclusive: 1 });
      expect(await svc.getErrorRate({ from: ANY_STAGE.from, to: ANY_STAGE.to })).toMatchObject({ errorCount: 1, conclusiveCount: 2 });
    }
  });

  it('sets nothing aside either: an EDR\'s evidence counts whatever a set-aside field says', async () => {
    const EDR_STOPPED = {
      'f0rtika.crowdstrike_detected': true, 'f0rtika.crowdstrike_stage_detected': true, 'f0rtika.crowdstrike_prevented': true,
      'f0rtika.crowdstrike_prevention_action': 'process_killed', 'f0rtika.crowdstrike_stage_prevented': true,
    };
    const ASIDE = { 'f0rtika.confirmed_not_prevented': true, 'f0rtika.confirmed_not_detected': true };
    const facts = async (flags: Record<string, unknown>) => {
      const svc = createService();
      useIndex([stage(T0, 1, 101, flags === EDR_STOPPED ? {} : ASIDE), stage(T0, 2, 101, flags === EDR_STOPPED ? {} : ASIDE), stage(T0, 3, 999, flags)]);
      return [
        (await svc.getDefenseScoreLatest(ANY_STAGE)).score,
        (await svc.getDefenseScoreLatest(ALL_STAGES)).pairCount,
        await svc.getOutcomeBreakdown(ANY_STAGE),
        (await svc.getChainDepth(ANY_STAGE)).buckets[2],
      ];
    };
    expect(await facts({ ...EDR_STOPPED, ...ASIDE })).toEqual(await facts(EDR_STOPPED));
    expect((await facts({ ...EDR_STOPPED, ...ASIDE }))[2]).toMatchObject({ prevented: 1, detected: 0, silent: 0 });

    const vendors = await import('../../outcomes/vendors.js');
    expect(vendors.setAsideFields()).toEqual([]);
    expect(vendors.setAsideFields('detection')).toEqual([]);
    const clause = { term: { 'f0rtika.defender_detected': true } };
    expect(vendors.unlessSetAside(clause, 'detection')).toBe(clause);
    expect(vendors.edrDetectedTerms()).toEqual(vendors.EDR_VENDOR_KEYS.map((v) => ({ term: { [`f0rtika.${v}_detected`]: true } })));
    expect(vendors.edrPreventedTerms()).toEqual(vendors.EDR_VENDOR_KEYS.map((v) => ({ term: { [`f0rtika.${v}_prevented`]: true } })));
    expect(vendors.edrPreventionFields()).toEqual(vendors.edrFlagSourceFields(['prevented']));
    const doc = { 'f0rtika.defender_detected': true, 'f0rtika.defender_prevented': true, ...ASIDE } as Record<string, unknown>;
    expect([vendors.hasOwnEdrDetection((f) => doc[f] === true), vendors.hasEdrPrevention((f) => doc[f] === true)]).toEqual([true, true]);
    const { classifyStage, rollupEdrFlags } = await import('../../reports/stageOutcome.js');
    const nested = { event: { ERROR: 999 }, f0rtika: { is_bundle_control: true, defender_stage_detected: true, defender_stage_prevented: true, confirmed_not_prevented: true, confirmed_not_detected: true } };
    expect(classifyStage(nested)).toBe('prevented');
    expect(Object.keys(rollupEdrFlags([nested])).filter((k) => k.startsWith('confirmed'))).toEqual([]);
    const { cellVerdict } = await import('../../outcomes/verdict.js');
    const verdict = cellVerdict({ taskId: 't', exitCode: 999, error: null, stderrTail: null, category: 'intel-driven', controls: null, edr: { status: 'ok', docs: new Map([['t', { event: { ERROR: 999 }, f0rtika: { defender_detected: true, defender_prevented: true, confirmed_not_prevented: true, confirmed_not_detected: true } }]]) } });
    expect(verdict.state).toBe('prevented');
    expect(verdict.confirmed).toBeUndefined();
    expect(verdict.reason).not.toContain('person');
  });

  it('has no mapping for them and reads none of them back', async () => {
    const { RESULTS_INDEX_MAPPING } = await import('../index-management.service.js');
    expect(Object.keys(RESULTS_INDEX_MAPPING.mappings.properties.f0rtika.properties).filter((k) => k.startsWith('confirmed'))).toEqual([]);
    const vendors = await import('../../outcomes/vendors.js');
    expect(vendors.evidenceSourceKeys()).toBe(vendors.EDR_VENDOR_KEYS);
    expect(vendors.edrFlagSourceFields().filter((f) => f.includes('confirmed'))).toEqual([]);
    const { SOURCE_FIELDS } = await import('../../outcomes/edr.js');
    expect(SOURCE_FIELDS.filter((f) => f.includes('confirmed'))).toEqual([]);
  });

  it('builds no query that names them', async () => {
    useIndex(run(T0, 999, STOPPED));
    const svc = createService();
    await svc.getDefenseScoreLatest(ALL_STAGES);
    await svc.getOutcomeBreakdown(ANY_STAGE);
    await svc.getDefenseScore({ from: ANY_STAGE.from, to: ANY_STAGE.to });
    await svc.getChainDepth(ANY_STAGE);
    expect(mockSearch.mock.calls.length).toBeGreaterThan(3);
    expect(JSON.stringify(mockSearch.mock.calls)).not.toContain('confirmed_');
  });
});
