import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AnalyticsSettings, AnalyticsQueryParams, ExtendedAnalyticsQueryParams } from '../../../types/analytics.js';
import type { OutcomeRun } from '../outcomeBreakdown.js';

// A person's confirmation of what a run reading proposed, written on the run's
// result documents as `f0rtika.confirmed_*`, is counted where an EDR's own
// evidence is: an error-coded stage a person confirmed as stopped is a scored,
// Prevented result, exactly as one the EDR's own alert says it stopped
// (edr-prevented-error-stage-scoring.test.ts is this file's twin, and the
// numbers are the same). Only while the release lets a person confirm:
// the switch is mocked on here.
// These tests run the real queries against the in-memory ES.

const gate = vi.hoisted(() => ({ on: true }));
vi.mock('../../readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../readings/config.js')>()),
  confirmationAvailable: () => gate.on,
  overridesHonoured: () => gate.on,
}));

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

describe('a person\'s confirmation in scoring (confirming released)', () => {
  beforeEach(() => {
    mockSearch.mockReset();
  });

  describe('a stage confirmed as stopped by a control', () => {
    it('any-stage: the chain is a protected pair', async () => {
      useIndex(run(T0, 999, STOPPED));
      const res = await createService().getDefenseScoreLatest(ANY_STAGE);
      expect([res.pairCount, res.score]).toEqual([1, 100]);
    });

    it('all-stages: the stage is its own protected pair, never the endpoint\'s own block', async () => {
      useIndex(run(T0, 999, STOPPED));
      const res = await createService().getDefenseScoreLatest(ALL_STAGES);
      expect([res.pairCount, res.score, res.protectedCount, res.detectedCount]).toEqual([3, 33.33, 0, 1]);
      const pairs = await createService().getLatestPairs(ALL_STAGES);
      expect(pairs.find((p) => p.pairKey === `org-a|${LOCKBIT}::LB-003|h1`)).toMatchObject({ protected: true, strictProtected: false });
    });

    it('the outcome breakdown puts the chain under Prevented', async () => {
      useIndex(run(T0, 999, STOPPED));
      const res = await createService().getOutcomeBreakdown(ANY_STAGE);
      expect(res).toMatchObject({ pairCount: 1, prevented: 1, detected: 0, silent: 0, noConclusive: 0 });
    });

    it('executions basis counts it as a protected execution', async () => {
      useIndex(run(T0, 999, STOPPED));
      const res = await createService().getDefenseScore({ from: ANY_STAGE.from, to: ANY_STAGE.to });
      expect(res).toMatchObject({ totalExecutions: 3, score: 33.33, protectedCount: 0, detectedCount: 1 });
    });

    it('chain depth stops the chain at that stage', async () => {
      useIndex(run(T0, 999, STOPPED));
      const res = await createService().getChainDepth(ANY_STAGE);
      expect(res).toMatchObject({ chains: 1, endToEnd: 0, inconclusive: 0 });
      expect(res.buckets[2]).toEqual({ stage: 3, blocked: 1, alertedNotBlocked: 0, bundleNames: [LOCKBIT_NAME] });
    });

    it('the error rate counts it as a conclusive result, not a test error', async () => {
      useIndex([...run(T0, 999, STOPPED), stage(T0, 4, 999)]);
      const res = await createService().getErrorRate({ from: ANY_STAGE.from, to: ANY_STAGE.to });
      expect(res).toMatchObject({ errorCount: 1, conclusiveCount: 3 });
    });

    it('per stage, never makes a stage that ran to the end Prevented', async () => {
      // The chain-level views read the wide `_prevented` flag, for an EDR as for a confirmation, so the
      // write is what keeps it off a stage that exited 101 (overrideProjection.test.ts). The per-stage rule says it too.
      useIndex(run(T0, 101, STOPPED));
      const pairs = await createService().getLatestPairs(ALL_STAGES);
      expect(pairs.find((p) => p.pairKey === `org-a|${LOCKBIT}::LB-003|h1`)).toMatchObject({ protected: true, strictProtected: false });
      const { classifyStage } = await import('../../reports/stageOutcome.js');
      expect(classifyStage({ event: { ERROR: 101 }, f0rtika: { is_bundle_control: true, confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true } })).toBe('detected');
    });
  });

  describe('an alert confirmed as about the run', () => {
    const alerted = (at: string): Doc[] => [stage(at, 1, 101, ALERTED), stage(at, 2, 101, ALERTED), stage(at, 3, 101, ALERTED)];

    it('the chain reads Detected, and counts on the combined side', async () => {
      useIndex(alerted(T0));
      const svc = createService();
      expect(await svc.getOutcomeBreakdown(ANY_STAGE)).toMatchObject({ pairCount: 1, prevented: 0, detected: 1, silent: 0 });
      const res = await svc.getDefenseScoreLatest(ANY_STAGE);
      expect([res.pairCount, res.score]).toEqual([1, 100]);
    });

    it('gives no stage credit of its own: a wide flag names the run, not a stage', async () => {
      useIndex(alerted(T0));
      const res = await createService().getDefenseScoreLatest(ALL_STAGES);
      expect([res.pairCount, res.score]).toEqual([3, 0]);
    });
  });

  // A confirmed proposal that takes protection away. The EDR's flags stay on the documents as the EDR wrote
  // them; the set-aside fields, on every document of the run, keep them out of every count.
  describe('evidence a person set aside', () => {
    const SEEN = { 'f0rtika.crowdstrike_detected': true };
    const EDR_STOPPED = {
      ...SEEN,
      'f0rtika.crowdstrike_stage_detected': true,
      'f0rtika.crowdstrike_prevented': true,
      'f0rtika.crowdstrike_prevention_action': 'process_killed',
      'f0rtika.crowdstrike_stage_prevented': true,
    };
    const NOT_PREVENTED = { 'f0rtika.confirmed_not_prevented': true };
    const NOT_DETECTED = { ...NOT_PREVENTED, 'f0rtika.confirmed_not_detected': true };
    /** Stages 1-2 ran (101) and the EDR's alert named the run; the EDR stopped stage 3 (999). */
    const stopped = (aside: Record<string, unknown> = {}): Doc[] =>
      [stage(T0, 1, 101, { ...SEEN, ...aside }), stage(T0, 2, 101, { ...SEEN, ...aside }), stage(T0, 3, 999, { ...EDR_STOPPED, ...aside })];
    const facts = async (docs: Doc[]) => {
      useIndex(docs);
      const svc = createService();
      const any = await svc.getDefenseScoreLatest(ANY_STAGE);
      const all = await svc.getDefenseScoreLatest(ALL_STAGES);
      const breakdown = await svc.getOutcomeBreakdown(ANY_STAGE);
      const executions = await svc.getDefenseScore({ from: ANY_STAGE.from, to: ANY_STAGE.to });
      const depth = await svc.getChainDepth(ANY_STAGE);
      const errors = await svc.getErrorRate({ from: ANY_STAGE.from, to: ANY_STAGE.to });
      return {
        anyStage: [any.pairCount, any.score],
        allStages: [all.pairCount, all.score],
        breakdown: [breakdown.prevented, breakdown.detected, breakdown.silent],
        executions: [executions.totalExecutions, executions.score, executions.detectedCount],
        depth: [depth.chains, depth.endToEnd, depth.inconclusive, depth.buckets[2]?.blocked ?? 0],
        errors: [errors.errorCount, errors.conclusiveCount],
      };
    };

    it('the rules alone: the chain is Prevented at stage 3', async () => {
      expect(await facts(stopped())).toEqual({
        anyStage: [1, 100], allStages: [3, 33.33], breakdown: [1, 0, 0], executions: [3, 33.33, 1], depth: [1, 0, 0, 1], errors: [0, 3],
      });
    });

    it('prevention set aside: the chain is Detected, and stage 3 is an unscored error again', async () => {
      expect(await facts(stopped(NOT_PREVENTED))).toEqual({
        anyStage: [1, 100], allStages: [2, 0], breakdown: [0, 1, 0], executions: [2, 0, 0], depth: [0, 0, 1, 0], errors: [1, 2],
      });
    });

    it('a standalone result: the latest pair reads the set-aside with the flags it fetches', async () => {
      // One document is one pair here, read through top_metrics: only the fields the reader names come back.
      const standalone = (flags: Record<string, unknown>): Doc[] => [{
        'routing.oid': 'org-a', 'routing.hostname': 'h1', 'routing.event_time': T0, 'f0rtika.category': 'intel-driven',
        'f0rtika.test_uuid': LOCKBIT, 'f0rtika.test_name': LOCKBIT_NAME, 'f0rtika.techniques': ['T1486'], 'event.ERROR': 101, 'f0rtika.is_protected': false,
        'f0rtika.crowdstrike_detected': true, 'f0rtika.crowdstrike_prevented': true, ...flags,
      }];
      const pair = async (flags: Record<string, unknown>) => {
        useIndex(standalone(flags));
        const [p] = await createService().getLatestPairs(ALL_STAGES);
        return [p.protected, (p as OutcomeRun).edrPrevented];
      };
      expect(await pair({})).toEqual([true, true]);
      expect(await pair(NOT_PREVENTED)).toEqual([true, false]);
      expect(await pair(NOT_DETECTED)).toEqual([false, false]);
    });

    it('all evidence set aside: the chain is silent, as if no alert had matched', async () => {
      expect(await facts(stopped(NOT_DETECTED))).toEqual(await facts(run(T0, 999)));
      expect(await facts(stopped(NOT_DETECTED))).toEqual({
        anyStage: [1, 0], allStages: [2, 0], breakdown: [0, 0, 1], executions: [2, 0, 0], depth: [0, 0, 1, 0], errors: [1, 2],
      });
    });
  });
});
