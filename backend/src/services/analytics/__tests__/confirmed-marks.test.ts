import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AnalyticsSettings, AnalyticsQueryParams, ExtendedAnalyticsQueryParams } from '../../../types/analytics.js';
import type { OutcomeRun } from '../outcomeBreakdown.js';

// What says that a person's confirmation is in a number or behind a result:
// the count of overrides in effect on a period's results, and the mark on a
// test x endpoint pair whose outcome rests on a confirmation. Neither is a
// rule: the outcomes themselves are confirmed-evidence-scoring.test.ts's.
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
const { restsOnConfirmation } = await import('../outcomeBreakdown.js');

import { useIndex as useIndexOn } from './helpers/inMemoryEs.js';
import type { Doc } from './helpers/inMemoryEs.js';

const useIndex = (docs: Doc[]) => useIndexOn(mockSearch, docs);

const CHAIN = 'c3f1a2b4-0000-4000-8000-000000000001';
const CHAIN_NAME = 'LockBit 3.0 Double Extortion';
const PLAIN = 'c3f1a2b4-0000-4000-8000-000000000002';
const T0 = '2025-01-10T09:00:00Z';

const override = (id: number) => ({ 'f0rtika.confirmed_override_id': id });
/** A person confirmed that a control stopped this stage. */
const STOPPED = { 'f0rtika.confirmed_detected': true, 'f0rtika.confirmed_stage_detected': true, 'f0rtika.confirmed_prevented': true, 'f0rtika.confirmed_stage_prevented': true };
const ALERTED = { 'f0rtika.confirmed_detected': true };
const SEEN = { 'f0rtika.crowdstrike_detected': true };
const EDR_STOPPED = {
  ...SEEN, 'f0rtika.crowdstrike_stage_detected': true, 'f0rtika.crowdstrike_prevented': true,
  'f0rtika.crowdstrike_prevention_action': 'process_killed', 'f0rtika.crowdstrike_stage_prevented': true,
};
/** An EDR alert that named the run and carried an action, attributed to no stage: the run-wide flags only. */
const WIDE_ACTION = { ...SEEN, 'f0rtika.crowdstrike_prevented': true, 'f0rtika.crowdstrike_prevention_action': 'process_killed' };
const NOT_PREVENTED = { 'f0rtika.confirmed_not_prevented': true };
const NOT_DETECTED = { ...NOT_PREVENTED, 'f0rtika.confirmed_not_detected': true };

function stage(host: string, n: number, code: number, flags: Record<string, unknown> = {}, at = T0): Doc {
  return {
    'routing.oid': 'org-a', 'routing.hostname': host, 'routing.event_time': at, 'f0rtika.category': 'intel-driven',
    'f0rtika.test_uuid': `${CHAIN}::LB-00${n}`, 'f0rtika.test_name': `${CHAIN_NAME} - Stage ${n}`,
    'f0rtika.bundle_id': CHAIN, 'f0rtika.bundle_name': CHAIN_NAME, 'f0rtika.is_bundle_control': true,
    'f0rtika.control_id': `LB-00${n}`, 'f0rtika.control_validator': `Stage ${n}`, 'f0rtika.techniques': ['T1486'],
    'event.ERROR': code, 'f0rtika.is_protected': code === 126 || code === 105 || code === 127, ...flags,
  };
}
/** Stages 1-2 ran (101), stage 3 ended with `code`; `all` is on every document of the run, `third` on stage 3 only. */
const chain = (host: string, code: number, third: Record<string, unknown> = {}, all: Record<string, unknown> = {}): Doc[] =>
  [stage(host, 1, 101, all), stage(host, 2, 101, all), stage(host, 3, code, { ...all, ...third })];
const plain = (host: string, code: number, flags: Record<string, unknown> = {}): Doc => ({
  'routing.oid': 'org-a', 'routing.hostname': host, 'routing.event_time': T0, 'f0rtika.category': 'intel-driven',
  'f0rtika.test_uuid': PLAIN, 'f0rtika.test_name': 'Credential dump', 'f0rtika.techniques': ['T1003'],
  'event.ERROR': code, 'f0rtika.is_protected': code === 126 || code === 105 || code === 127, ...flags,
});

function createService() {
  const settings: AnalyticsSettings = { connectionType: 'direct', node: 'http://localhost:9200', apiKey: 'test-key', indexPattern: 'achilles-results-*', configured: true };
  return new ElasticsearchService(settings);
}

type Params = AnalyticsQueryParams & Partial<ExtendedAnalyticsQueryParams>;
const WINDOW = { from: '2025-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z' };
const ANY_STAGE: Params = { ...WINDOW, basis: 'latest', scoringMode: 'any-stage' };
const ALL_STAGES: Params = { ...ANY_STAGE, scoringMode: 'all-stages' };

beforeEach(() => {
  gate.on = true;
  mockSearch.mockReset();
});

describe('the count of overrides in effect on a period\'s results', () => {
  it('counts overrides, not documents, and how many of them set evidence aside', async () => {
    useIndex([
      // One override on a three-stage run: its id is on every document.
      ...chain('h1', 999, STOPPED, override(7)),
      // A lowering on another run: the set-aside fields are on every document too.
      ...chain('h2', 999, EDR_STOPPED, { ...SEEN, ...NOT_PREVENTED, ...override(9) }),
      plain('h3', 101, { ...ALERTED, ...override(12) }),
      plain('h4', 101),
    ]);
    expect(await createService().getOverridesInEffect(WINDOW)).toEqual({ overrides: 3, setAside: 1 });
  });

  it('is held to the period and the filters asked for', async () => {
    useIndex([plain('h1', 101, { ...ALERTED, ...override(1) }), { ...plain('h2', 101, { ...ALERTED, ...override(2) }), 'routing.event_time': '2025-03-01T00:00:00Z' }]);
    const svc = createService();
    expect(await svc.getOverridesInEffect(WINDOW)).toEqual({ overrides: 1, setAside: 0 });
    expect(await svc.getOverridesInEffect({ ...WINDOW, hostnames: 'h9' })).toBeNull();
  });

  it('on the latest basis is held to the score\'s own period, and not to its outcome filters', async () => {
    const old = { ...plain('h1', 101, { ...ALERTED, ...override(1) }), 'routing.event_time': '2022-06-01T00:00:00Z' };
    useIndex([old, ...chain('h2', 999, STOPPED, override(2))]);
    const svc = createService();
    const allTime = { from: '2000-01-01T00:00:00Z', to: '2025-01-31T00:00:00Z' };
    // "All time": the latest-basis score reads the last 365 days, so the override of 2022 is not in what it shows.
    expect(await svc.getOverridesInEffect({ ...allTime, basis: 'latest' })).toEqual({ overrides: 1, setAside: 0 });
    expect(await svc.getOverridesInEffect(allTime)).toEqual({ overrides: 2, setAside: 0 });
    // That score filters each pair by outcome after its latest result is picked: the confirmed chain is in a
    // score filtered to protected results, and a search over results by exit code would leave it out.
    expect(await svc.getOverridesInEffect({ ...WINDOW, basis: 'latest', result: 'protected' })).toEqual({ overrides: 1, setAside: 0 });
    expect(await svc.getOverridesInEffect({ ...WINDOW, basis: 'latest', hostnames: 'h9' })).toBeNull();
  });

  it('is nothing at all where no override is in effect', async () => {
    useIndex([...chain('h1', 999, EDR_STOPPED, SEEN), plain('h2', 101)]);
    expect(await createService().getOverridesInEffect(WINDOW)).toBeNull();
  });

  it('asks Elasticsearch nothing while confirming is off', async () => {
    gate.on = false;
    useIndex([plain('h1', 101, { ...ALERTED, ...override(1) })]);
    expect(await createService().getOverridesInEffect(WINDOW)).toBeNull();
    expect(mockSearch).not.toHaveBeenCalled();
  });
});

describe('the mark on a pair whose outcome rests on a confirmation', () => {
  const pairOf = async (docs: Doc[], params: Params, key: string) => {
    useIndex(docs);
    const pairs = await createService().getLatestPairs(params) as OutcomeRun[];
    const pair = pairs.find((p) => p.pairKey.endsWith(key));
    return pair ? pair.confirmed ?? false : 'no pair';
  };
  const chainPair = (docs: Doc[]) => pairOf(docs, ANY_STAGE, '|h1');
  const stagePair = (docs: Doc[], n = 3) => pairOf(docs, ALL_STAGES, `::LB-00${n}|h1`);

  it('a chain a person confirmed as stopped is marked; one an EDR stopped is not', async () => {
    expect(await chainPair(chain('h1', 999, STOPPED))).toBe(true);
    expect(await chainPair(chain('h1', 999, EDR_STOPPED, SEEN))).toBe(false);
    expect(await chainPair(chain('h1', 999))).toBe(false);
  });

  it('is not marked where an EDR\'s own evidence gives the same outcome', async () => {
    expect(await chainPair(chain('h1', 999, { ...STOPPED, ...EDR_STOPPED }, SEEN))).toBe(false);
  });

  it('a chain whose alert a person confirmed is marked: without it the chain is silent', async () => {
    expect(await chainPair(chain('h1', 101, {}, ALERTED))).toBe(true);
    // An EDR's own alert on the run already makes it Detected.
    expect(await chainPair(chain('h1', 101, {}, { ...ALERTED, ...SEEN }))).toBe(false);
  });

  it('a confirmed stage that carries the EDR\'s run-wide flags is still what the outcome rests on', async () => {
    // The ordinary shape of "the alert had an action, the rules did not give it to the stage, a person did":
    // without the confirmation stage 3 is an unscored error and the chain reads Detected.
    expect(await chainPair(chain('h1', 999, { ...STOPPED, ...WIDE_ACTION }, SEEN))).toBe(true);
    expect(await chainPair(chain('h1', 999, WIDE_ACTION, SEEN))).toBe(false);
    // Per stage, the pair exists only through the confirmation, stage alert or not.
    expect(await stagePair(chain('h1', 999, { ...STOPPED, ...WIDE_ACTION }, SEEN))).toBe(true);
    expect(await stagePair(chain('h1', 999, {
      ...STOPPED, ...WIDE_ACTION, 'f0rtika.crowdstrike_stage_detected': true, 'f0rtika.crowdstrike_stage_prevented': false,
    }, SEEN))).toBe(true);
    // An older document, with no stage prevention flag: the stage alert and its action are the EDR's own.
    expect(await stagePair(chain('h1', 999, { ...STOPPED, ...WIDE_ACTION, 'f0rtika.crowdstrike_stage_detected': true }, SEEN))).toBe(false);
  });

  it('never marks a chain the test itself saw blocked', async () => {
    expect(await chainPair(chain('h1', 126, {}, { ...ALERTED, ...NOT_DETECTED }))).toBe(false);
    // Also with an EDR's alert on it and that alert set aside: blocked with or without it.
    expect(await chainPair(chain('h1', 126, {}, { ...SEEN, ...NOT_DETECTED }))).toBe(false);
    expect(await chainPair(chain('h1', 126, {}, { ...SEEN, ...NOT_PREVENTED }))).toBe(false);
  });

  it('a lowering is marked on a run the EDRs reported on', async () => {
    // Prevented by the EDR; with its action set aside the chain reads Detected. Stage 3 is then an unscored
    // error, so the scored stages alone (1 and 2, alerted on) read Detected with or without the set-aside:
    // the set-aside on them is what says a person's confirmation is why.
    expect(await chainPair(chain('h1', 999, EDR_STOPPED, { ...SEEN, ...NOT_PREVENTED }))).toBe(true);
    // All of it set aside: the chain reads Unprotected.
    expect(await chainPair(chain('h1', 999, EDR_STOPPED, { ...SEEN, ...NOT_DETECTED }))).toBe(true);
    // Fields left on a run with no EDR evidence take nothing away, and say nothing.
    expect(await chainPair(chain('h1', 999, {}, NOT_DETECTED))).toBe(false);
    expect(await chainPair(chain('h1', 101, {}, NOT_PREVENTED))).toBe(false);
  });

  it('per stage: the stage a person confirmed is marked, its siblings are not', async () => {
    const docs = chain('h1', 999, STOPPED);
    expect([await stagePair(docs, 3), await stagePair(docs, 1)]).toEqual([true, false]);
    // A wide flag names the run, never a stage: no stage reads differently for it.
    expect(await stagePair(chain('h1', 101, {}, ALERTED), 3)).toBe(false);
  });

  it('a standalone result reads its own flags', async () => {
    expect(await pairOf([plain('h1', 101, ALERTED)], ALL_STAGES, '|h1')).toBe(true);
    expect(await pairOf([plain('h1', 101, { ...ALERTED, ...SEEN })], ALL_STAGES, '|h1')).toBe(false);
    expect(await pairOf([plain('h1', 101, { ...SEEN, ...NOT_DETECTED })], ALL_STAGES, '|h1')).toBe(true);
    expect(await pairOf([plain('h1', 105, { ...SEEN, ...NOT_DETECTED })], ALL_STAGES, '|h1')).toBe(false);
    // An error the EDR's alert named with an action, which a person confirmed as stopped: scored through the
    // confirmation alone, in either scoring mode.
    for (const mode of [ANY_STAGE, ALL_STAGES]) {
      expect(await pairOf([plain('h1', 999, { ...STOPPED, ...WIDE_ACTION })], mode, '|h1')).toBe(true);
      expect(await pairOf([plain('h1', 999, { ...STOPPED, ...EDR_STOPPED })], mode, '|h1')).toBe(false);
    }
  });

  it('is on the coverage matrix cell, and only where true', async () => {
    useIndex([...chain('h1', 999, STOPPED), ...chain('h2', 999, EDR_STOPPED, SEEN), plain('h1', 101)]);
    const res = await createService().getCoverageMatrix(WINDOW, { rows: 'tests' });
    const row = (res as { tests: Array<{ testUuid: string; cells: Array<Record<string, unknown>> | null }> }).tests.find((t) => t.testUuid === CHAIN)!;
    const hosts = (res as { hosts: Array<{ hostname: string }> }).hosts.map((h) => h.hostname);
    const cell = (host: string) => row.cells!.find((c) => hosts[c.i as number] === host)!;
    expect(cell('h1')).toMatchObject({ verdict: 'protected', confirmed: true });
    expect(cell('h2')).toMatchObject({ verdict: 'protected' });
    expect('confirmed' in cell('h2')).toBe(false);
  });

  it('a cell left with no verdict by a lowering says so; an ordinary error does not', async () => {
    const cellsOf = async (docs: Doc[], uuid: string) => {
      useIndex(docs);
      const res = await createService().getCoverageMatrix(WINDOW, { rows: 'tests' }) as unknown as
        { tests: Array<{ testUuid: string; cells: Array<Record<string, unknown>> | null }> };
      return res.tests.find((t) => t.testUuid === uuid)!.cells!;
    };
    // The EDR stopped stage 1 and the rest never ran; its stop set aside, no stage of the run is scored.
    const stoppedFirst = (all: Record<string, unknown>) =>
      [stage('h1', 1, 999, { ...EDR_STOPPED, ...all }), stage('h1', 2, 0, all), stage('h1', 3, 0, all)];
    expect(await cellsOf(stoppedFirst(NOT_PREVENTED), CHAIN)).toEqual([expect.objectContaining({ verdict: 'no_verdict', confirmed: true })]);
    expect(await cellsOf(stoppedFirst({}), CHAIN)).toEqual([expect.not.objectContaining({ confirmed: true })]);
    // A run that errored with an alert on it, and one whose alert a person confirmed: no verdict either way.
    for (const flags of [WIDE_ACTION, { ...WIDE_ACTION, ...ALERTED }, { ...WIDE_ACTION, ...NOT_DETECTED }]) {
      const [chainCell] = await cellsOf([stage('h1', 1, 999, flags), stage('h1', 2, 0, flags)], CHAIN);
      expect(chainCell).toEqual(expect.objectContaining({ verdict: 'no_verdict' }));
      expect('confirmed' in chainCell).toBe(false);
      const [plainCell] = await cellsOf([plain('h1', 999, flags)], PLAIN);
      expect(plainCell).toEqual(expect.objectContaining({ verdict: 'no_verdict' }));
      expect('confirmed' in plainCell).toBe(false);
    }
    // A standalone result the EDR stopped, with that stop set aside.
    expect(await cellsOf([plain('h1', 999, { ...EDR_STOPPED, ...NOT_PREVENTED })], PLAIN)).toEqual([expect.objectContaining({ verdict: 'no_verdict', confirmed: true })]);
  });

  it('reads no EDR action back per result: older indices hold it as text, which Elasticsearch refuses to read', async () => {
    useIndex([plain('h1', 999, { ...STOPPED, ...WIDE_ACTION }), ...chain('h2', 999, { ...STOPPED, ...WIDE_ACTION }, SEEN)]);
    const svc = createService();
    await svc.getLatestPairs(ANY_STAGE);
    await svc.getLatestPairs(ALL_STAGES);
    await svc.getCoverageMatrix(WINDOW, { rows: 'tests' });
    const read = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v === null || typeof v !== 'object') return;
      const metrics = (v as { top_metrics?: { metrics?: Array<{ field: string }> } }).top_metrics?.metrics;
      if (metrics) metrics.forEach((m) => read.add(m.field));
      Object.values(v).forEach(walk);
    };
    walk(mockSearch.mock.calls);
    expect(read.size).toBeGreaterThan(5);
    expect([...read].filter((f) => f.endsWith('_prevention_action'))).toEqual([]);
  });

  it('the day\'s first result is judged by its own scoring, not the latest one\'s', async () => {
    // Score movement reads each day's first and last result of a pair. Morning: confirmed as stopped.
    // Evening: the EDR's own stop. Only the morning's result rests on a confirmation.
    const morning = { ...plain('h1', 999, { ...STOPPED, ...WIDE_ACTION }), 'routing.event_time': '2025-01-10T06:00:00Z' };
    const evening = { ...plain('h1', 999, EDR_STOPPED), 'routing.event_time': '2025-01-10T18:00:00Z' };
    const fetch = (docs: Doc[]) => {
      useIndex(docs);
      const svc = createService() as unknown as { fetchDocPairRuns(filters: unknown[], opts: { firstOfDay: boolean }): Promise<OutcomeRun[]> };
      return svc.fetchDocPairRuns([], { firstOfDay: true }).then((runs) => [...runs].sort((a, b) => a.ts - b.ts).map((r) => r.confirmed ?? false));
    };
    expect(await fetch([morning, evening])).toEqual([true, false]);
    // And the other way round.
    expect(await fetch([{ ...morning, 'routing.event_time': '2025-01-10T20:00:00Z' }, evening])).toEqual([false, true]);
    // Two results the EDR stopped itself: neither rests on a confirmation.
    expect(await fetch([{ ...evening, 'routing.event_time': '2025-01-10T06:00:00Z' }, evening])).toEqual([false, false]);
  });

  it('with confirming off no run is marked and no request asks what the EDRs alone report', async () => {
    gate.on = false;
    useIndex(chain('h1', 999, STOPPED));
    const svc = createService();
    const pairs = [...await svc.getLatestPairs(ANY_STAGE), ...await svc.getLatestPairs(ALL_STAGES)] as OutcomeRun[];
    expect(pairs.some((p) => 'confirmed' in p)).toBe(false);
    expect(JSON.stringify(mockSearch.mock.calls)).not.toMatch(/combined_edr|prevented_edr|set_aside_edr|scored_by_rules|scored_by_edrs|lowered_out|confirmed_override_id/);
    // Nor is a pair asked which of its results the EDRs alone would score (a server with confirming on does ask).
    const asksScoring = () => /scored_by_rules|scored_by_edrs/.test(JSON.stringify(mockSearch.mock.calls));
    expect(asksScoring()).toBe(false);
    gate.on = true;
    mockSearch.mockClear();
    await createService().getLatestPairs(ALL_STAGES);
    expect(asksScoring()).toBe(true);
  });
});

describe('restsOnConfirmation', () => {
  const run = (over: Partial<OutcomeRun>): OutcomeRun => ({
    pairKey: 'k', ts: 0, protected: false, strictProtected: false, errorCodes: [101], errorNames: [], hostname: 'h', testName: '', techniques: [], ...over,
  });
  it('compares the outcome with what the EDRs alone give', () => {
    expect(restsOnConfirmation(run({ protected: true }), { detected: false, prevented: false })).toBe(true);
    expect(restsOnConfirmation(run({ protected: true }), { detected: true, prevented: false })).toBe(false);
    expect(restsOnConfirmation(run({ protected: true, edrPrevented: true }), { detected: true, prevented: false })).toBe(true);
    expect(restsOnConfirmation(run({ protected: false }), { detected: true, prevented: true })).toBe(true);
    // A prevention with no detection is silent either way, as in the score.
    expect(restsOnConfirmation(run({ protected: false }), { detected: false, prevented: true })).toBe(false);
    // What the test itself reported is out of reach.
    expect(restsOnConfirmation(run({ protected: true, strictProtected: true }), { detected: false, prevented: false })).toBe(false);
  });
});
