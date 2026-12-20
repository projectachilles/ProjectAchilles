import { describe, it, expect, vi } from 'vitest';
import {
  judgeTask, buildFindings, summaryLine, pairKey, isConclusive, LIMITS,
  type RunPair, type PreviousResult, type Streak, type RunState, type ConclusiveState, type FinishedFindings, type Advice,
} from '../finishedFindings.js';
import type { EdrDocs } from '../../outcomes/edr.js';
import type { TaskResult } from '../../../types/agent.js';

const noEdr: EdrDocs = { status: 'ok', docs: new Map() };
const result = (r: Record<string, unknown>) => r as unknown as TaskResult;

let seq = 0;
function pair(o: Partial<RunPair> = {}): RunPair {
  seq++;
  const testUuid = o.testUuid ?? 'test-a';
  const hostname = o.hostname ?? `WS-${String(seq).padStart(3, '0')}`;
  return {
    chainId: `c${seq}`, pairKey: pairKey(testUuid, hostname), testUuid, testName: 'Ransomware chain', hostname,
    category: 'intel-driven', state: 'unprotected', reason: '', edr: null, techniques: [], unstoppedStages: null,
    hygiene: null, accepted: false, ...o,
  };
}
const prev = (state: ConclusiveState, at = '2026-12-01T10:00:00Z'): PreviousResult => ({ state, at, hygiene: null });
const run = (pairs: RunPair[], previous: Array<[RunPair, PreviousResult]> = [], streaks: Array<[RunPair, Streak]> = [], readAdvice: (uuid: string, techniques: string[]) => Advice | null = () => null) =>
  buildFindings({
    pairs,
    previous: new Map(previous.map(([p, r]) => [p.pairKey, r])),
    streaks: new Map(streaks.map(([p, s]) => [p.pairKey, s])),
    readAdvice,
  });

describe('judgeTask', () => {
  it('a failed task with edr_terminated is protected', () => {
    const j = judgeTask({ id: 't', status: 'failed', category: 'intel-driven', result: result({ exit_code: -1, edr_terminated: { vendors: ['defender'] } }) }, noEdr);
    expect(j.state).toBe('protected');
    expect(j.verdict?.reason).toMatch(/Stopped by/);
  });
  it('a completed task goes through cellVerdict (exit 101 with a detected flag in its doc is detected)', () => {
    const edr: EdrDocs = { status: 'ok', docs: new Map([['t1', { event: { ERROR: 101 }, f0rtika: { defender_detected: true } }]]) };
    expect(judgeTask({ id: 't1', status: 'completed', category: 'intel-driven', result: result({ exit_code: 101 }) }, edr).state).toBe('detected');
    expect(judgeTask({ id: 't2', status: 'completed', category: 'intel-driven', result: result({ exit_code: 101 }) }, noEdr).state).toBe('unprotected');
    expect(judgeTask({ id: 't3', status: 'completed', category: 'intel-driven', result: result({ exit_code: 126 }) }, noEdr).state).toBe('protected');
  });
  it('an expired or failed task without edr_terminated is notRun; a completed task with exit 999 is error', () => {
    expect(judgeTask({ id: 'a', status: 'expired', category: null, result: null }, noEdr)).toEqual({ state: 'notRun', verdict: null });
    expect(judgeTask({ id: 'b', status: 'failed', category: null, result: result({ exit_code: 1 }) }, noEdr).state).toBe('notRun');
    expect(judgeTask({ id: 'c', status: 'completed', category: null, result: result({ exit_code: 999 }) }, noEdr).state).toBe('error');
  });
  it('a completed task with no result is an error, with no verdict', () => {
    expect(judgeTask({ id: 'd', status: 'completed', category: 'intel-driven', result: null }, noEdr)).toEqual({ state: 'error', verdict: null });
  });
  it('isConclusive is true for the four conclusive states only', () => {
    const all: RunState[] = ['protected', 'prevented', 'detected', 'unprotected', 'error', 'notRun'];
    expect(all.filter(isConclusive)).toEqual(['protected', 'prevented', 'detected', 'unprotected']);
  });
});

describe('buildFindings', () => {
  it('sorts one pair into each row of the table', () => {
    const hyg = pair({ testUuid: 'h', category: 'cyber-hygiene', state: 'unprotected', hygiene: { compliant: 1, evaluated: 2, failed: [{ id: 'c1', name: 'Firewall' }], compliantIds: ['c2'] } });
    const acc = pair({ testUuid: 'acc', accepted: true });
    const newly = pair({ testUuid: 'new' });
    const still = pair({ testUuid: 'still' });
    const first = pair({ testUuid: 'first' });
    const fixedP = pair({ testUuid: 'fix', state: 'protected' });
    const quiet = pair({ testUuid: 'quiet', state: 'prevented' });
    const err = pair({ testUuid: 'err', state: 'error' });
    const f = run([hyg, acc, newly, still, first, fixedP, quiet, err],
      [[newly, prev('protected')], [still, prev('unprotected')], [fixedP, prev('unprotected')]]);
    expect(f.hygiene.pairs).toBe(1);
    expect(f.hygieneUnprotected).toBe(1);
    expect(f.acceptedRisk).toBe(1);
    expect(f.newlyUnprotected.items.map((i) => i.testUuid)).toEqual(['new']);
    expect(f.stillUnprotected.items.map((i) => i.testUuid)).toEqual(['still']);
    expect(f.firstResult.items.map((i) => i.testUuid)).toEqual(['first']);
    expect(f.fixed.items.map((i) => i.testUuid)).toEqual(['fix']);
    expect(f.noResult.items.map((i) => i.testUuid)).toEqual(['err']);
    expect(f.tests).toBe(8);
    expect(f.hosts).toBe(8);
  });

  it('reconciles: unprotected = newly + still + first + accepted + hygiene unprotected', () => {
    let s = 12345;
    const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
    const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
    const states: RunState[] = ['protected', 'prevented', 'detected', 'unprotected', 'error', 'notRun'];
    const prevStates: Array<ConclusiveState | null> = ['protected', 'prevented', 'detected', 'unprotected', null];
    const pairs: RunPair[] = [];
    const previous: Array<[RunPair, PreviousResult]> = [];
    for (let i = 0; i < 300; i++) {
      const p = pair({ testUuid: `t${Math.floor(rnd() * 20)}`, hostname: `H${i % 40}`, state: pick(states), category: pick(['intel-driven', 'cyber-hygiene', null]), accepted: rnd() < 0.3 });
      pairs.push(p);
      const ps = pick(prevStates);
      if (ps) previous.push([p, prev(ps)]);
    }
    const f = run(pairs, previous);
    const u = pairs.filter((p) => p.state === 'unprotected').length;
    expect(u).toBeGreaterThan(0);
    expect(f.newlyUnprotected.pairs + f.stillUnprotected.pairs + f.firstResult.pairs + f.acceptedRisk + f.hygieneUnprotected).toBe(u);
  });

  it('counts an accepted cyber-hygiene pair as hygiene, never as accepted risk', () => {
    const p = pair({ testUuid: 'h', category: 'cyber-hygiene', state: 'unprotected', accepted: true });
    const f = run([p]);
    expect(f.hygieneUnprotected).toBe(1);
    expect(f.acceptedRisk).toBe(0);
  });

  it('orders a section by host count, most first, then by test name', () => {
    const ps = [
      pair({ testUuid: 'b', testName: 'Bravo', hostname: 'H1' }),
      pair({ testUuid: 'c', testName: 'Charlie', hostname: 'H1' }),
      pair({ testUuid: 'c', testName: 'Charlie', hostname: 'H2' }),
      pair({ testUuid: 'a', testName: 'Alpha', hostname: 'H1' }),
      pair({ testUuid: 'd', testName: 'Delta', hostname: 'H1' }),
      pair({ testUuid: 'd', testName: 'Delta', hostname: 'H2' }),
      pair({ testUuid: 'd', testName: 'Delta', hostname: 'H3' }),
    ];
    expect(run(ps).firstResult.items.map((i) => i.testName)).toEqual(['Delta', 'Charlie', 'Alpha', 'Bravo']);
  });

  it('counts both chains when the same test ran twice on one host in the run', () => {
    const a = pair({ testUuid: 'dup', hostname: 'WS-014' });
    const b = pair({ testUuid: 'dup', hostname: 'WS-014' });
    const f = run([a, b], [[a, prev('protected')]]);
    expect(f.newlyUnprotected.pairs).toBe(2);
    expect(f.newlyUnprotected.items).toHaveLength(1);
    expect(f.newlyUnprotected.items[0].hostCount).toBe(1);
  });

  it('an error or notRun now is never fixed and never newly unprotected, whatever came before', () => {
    const e = pair({ testUuid: 'e', state: 'error' });
    const n = pair({ testUuid: 'n', state: 'notRun' });
    const f = run([e, n], [[e, prev('unprotected')], [n, prev('protected')]]);
    expect(f.fixed.pairs + f.newlyUnprotected.pairs).toBe(0);
    expect(f.noResult.pairs).toBe(2);
    expect(f.noResult.items.map((i) => i.state).sort()).toEqual(['error', 'notRun']);
  });

  it('groups by test, lists 4 hosts A to Z and counts the rest', () => {
    const ps = ['WS-09', 'WS-02', 'SRV-03', 'WS-05', 'WS-01', 'WS-07'].map((h) => pair({ testUuid: 'g', hostname: h, techniques: ['T1486', 'T1490'] }));
    const f = run(ps);
    expect(f.firstResult.items).toHaveLength(1);
    expect(f.firstResult.items[0].hosts).toEqual(['SRV-03', 'WS-01', 'WS-02', 'WS-05']);
    expect(f.firstResult.items[0].hostCount).toBe(6);
    expect(f.firstResult.items[0].techniques).toEqual(['T1486', 'T1490']);
    expect(f.firstResult.pairs).toBe(6);
  });

  it('shows 5 tests with advice and 10 rows elsewhere, and says how many more', () => {
    const newly = Array.from({ length: 7 }, (_, i) => pair({ testUuid: `n${i}`, testName: `N${i}` }));
    const first = Array.from({ length: 13 }, (_, i) => pair({ testUuid: `f${i}`, testName: `F${String(i).padStart(2, '0')}` }));
    const f = run([...newly, ...first], newly.map((p) => [p, prev('protected')]));
    expect(f.newlyUnprotected.items).toHaveLength(LIMITS.adviceItems);
    expect(f.newlyUnprotected.more).toBe(2);
    expect(f.newlyUnprotected.pairs).toBe(7);
    expect(f.firstResult.items).toHaveLength(LIMITS.rows);
    expect(f.firstResult.more).toBe(3);
    expect(f.firstResult.pairs).toBe(13);
  });

  it('asks for advice only for the newly unprotected tests it shows', () => {
    const newly = Array.from({ length: 7 }, (_, i) => pair({ testUuid: `n${i}`, testName: `N${i}`, techniques: [`T${i}`] }));
    const first = pair({ testUuid: 'first' });
    const readAdvice = vi.fn((uuid: string) => ({ techniqueId: 'T1', excerpt: `advice ${uuid}` }));
    const f = run([...newly, first], newly.map((p) => [p, prev('protected')]), [], readAdvice);
    expect(readAdvice).toHaveBeenCalledTimes(5);
    expect(readAdvice.mock.calls.map((c) => c[0])).toEqual(f.newlyUnprotected.items.map((i) => i.testUuid));
    expect(readAdvice).toHaveBeenCalledWith('n0', ['T0']);
    expect(f.newlyUnprotected.items[0].advice?.excerpt).toBe('advice n0');
  });

  it('takes the most common previous state and the latest date for a newly unprotected test', () => {
    const a = pair({ testUuid: 'm', hostname: 'A' });
    const b = pair({ testUuid: 'm', hostname: 'B' });
    const c = pair({ testUuid: 'm', hostname: 'C' });
    const f = run([a, b, c], [[a, prev('detected', '2026-12-05T00:00:00Z')], [b, prev('prevented', '2026-12-01T00:00:00Z')], [c, prev('prevented', '2026-12-03T00:00:00Z')]]);
    const item = f.newlyUnprotected.items[0];
    expect(item.previousState).toBe('prevented');
    expect(item.previousHostCount).toBe(2);
    expect(item.previousAt).toBe('2026-12-03T00:00:00Z');
    // A tie goes to protected, then prevented, then detected.
    const d = pair({ testUuid: 'tie', hostname: 'D' });
    const e = pair({ testUuid: 'tie', hostname: 'E' });
    const g = run([d, e], [[d, prev('detected')], [e, prev('protected')]]);
    expect(g.newlyUnprotected.items[0].previousState).toBe('protected');
  });

  describe('an earlier result that a person\'s confirmation decided', () => {
    const confirmed = (state: ConclusiveState, at?: string): PreviousResult => ({ ...prev(state, at), confirmed: true });

    it('is counted on a newly unprotected test, among the hosts that had the state shown', () => {
      const a = pair({ testUuid: 'm', hostname: 'A' });
      const b = pair({ testUuid: 'm', hostname: 'B' });
      const c = pair({ testUuid: 'm', hostname: 'C' });
      // Two hosts were Prevented, one of them by a confirmation; the Detected host's confirmation is not of the state shown.
      const f = run([a, b, c], [[a, confirmed('prevented')], [b, prev('prevented')], [c, confirmed('detected')]]);
      expect(f.newlyUnprotected.items[0]).toMatchObject({ previousState: 'prevented', previousHostCount: 2, previousConfirmed: 1 });
      const all = run([a, b], [[a, confirmed('prevented')], [b, confirmed('prevented')]]);
      expect(all.newlyUnprotected.items[0]).toMatchObject({ previousHostCount: 2, previousConfirmed: 2 });
    });

    it('is counted on a still unprotected and on a fixed test, once per host', () => {
      const a = pair({ testUuid: 's', hostname: 'A' });
      const a2 = pair({ testUuid: 's', hostname: 'A', chainId: 'again' });
      const b = pair({ testUuid: 's', hostname: 'B' });
      const still = run([a, a2, b], [[a, confirmed('unprotected')], [b, prev('unprotected')]]);
      expect(still.stillUnprotected.items[0]).toMatchObject({ hostCount: 2, previousConfirmed: 1 });
      const x = pair({ testUuid: 'f', hostname: 'X', state: 'prevented' });
      const y = pair({ testUuid: 'f', hostname: 'Y', state: 'prevented' });
      const fixed = run([x, y], [[x, confirmed('unprotected')], [y, confirmed('unprotected')]]);
      expect(fixed.fixed.items[0]).toMatchObject({ hostCount: 2, previousConfirmed: 2 });
    });

    it('leaves no field on any item when no earlier result was confirmed: the email is then what it was', () => {
      const n = pair({ testUuid: 'n', hostname: 'N' });
      const s = pair({ testUuid: 's', hostname: 'S' });
      const x = pair({ testUuid: 'f', hostname: 'X', state: 'prevented' });
      const f = run([n, s, x], [[n, prev('prevented')], [s, prev('unprotected')], [x, prev('unprotected')]]);
      for (const item of [f.newlyUnprotected.items[0], f.stillUnprotected.items[0], f.fixed.items[0]]) {
        expect('previousConfirmed' in item).toBe(false);
      }
    });
  });

  it('takes the earliest since across hosts and marks it bounded when any host was', () => {
    const a = pair({ testUuid: 's', hostname: 'A' });
    const b = pair({ testUuid: 's', hostname: 'B' });
    const c = pair({ testUuid: 's', hostname: 'C' });
    const f = run([a, b, c],
      [[a, prev('unprotected', '2026-11-20T00:00:00Z')], [b, prev('unprotected')], [c, prev('unprotected', '2026-11-25T00:00:00Z')]],
      [[a, { since: '2026-11-10T00:00:00Z', bounded: false }], [b, { since: '2026-11-12T00:00:00Z', bounded: true }]]);
    const item = f.stillUnprotected.items[0];
    expect(item.since).toBe('2026-11-10T00:00:00Z');
    expect(item.sinceBounded).toBe(true);
    // c has no streak: its previous result's date, bounded.
    const g = run([c], [[c, prev('unprotected', '2026-11-25T00:00:00Z')]]);
    expect(g.stillUnprotected.items[0]).toMatchObject({ since: '2026-11-25T00:00:00Z', sinceBounded: true });
  });

  const failed = (ids: string[]) => ids.map((id) => ({ id, name: `Control ${id}` }));
  const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `c${from + i}`);

  it('lists a compliant hygiene host only when a control newly failed, with 5 names and the rest counted', () => {
    const quiet = pair({ testUuid: 'h', category: 'cyber-hygiene', state: 'protected', hostname: 'SRV-03', hygiene: { compliant: 8, evaluated: 10, failed: failed(['c1', 'c2']), compliantIds: ids(3, 10) } });
    const worse = pair({ testUuid: 'h', category: 'cyber-hygiene', state: 'protected', hostname: 'WS-014', hygiene: { compliant: 2, evaluated: 10, failed: failed(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']), compliantIds: ids(9, 10) } });
    const prevView = { compliant: 8, evaluated: 10, failed: failed(['c1', 'c2']), compliantIds: ids(3, 10) };
    const f = run([quiet, worse], [[quiet, { ...prev('protected'), hygiene: prevView }], [worse, { ...prev('protected'), hygiene: prevView }]]);
    expect(f.hygiene.items).toHaveLength(1);
    expect(f.hygiene.items[0]).toMatchObject({
      hostname: 'WS-014', unprotected: false, compliant: 2, evaluated: 10, previous: { compliant: 8, evaluated: 10 },
      newlyFailed: ['Control c3', 'Control c4', 'Control c5', 'Control c6', 'Control c7'], newlyFailedMore: 1,
    });
    expect(f.hygieneUnprotected).toBe(0);
    // Without a previous result nothing counts as newly failed.
    expect(run([worse]).hygiene.pairs).toBe(0);
  });

  it('counts a control as newly failed only when it was compliant in the previous result', () => {
    // c3 was compliant, c4 was not evaluated, c5 did not exist: only c3 newly failed.
    const now = pair({ testUuid: 'h', category: 'cyber-hygiene', state: 'protected', hostname: 'WS-014', hygiene: { compliant: 1, evaluated: 4, failed: failed(['c1', 'c3', 'c4', 'c5']), compliantIds: ['c2'] } });
    const before = { compliant: 2, evaluated: 3, failed: failed(['c1']), compliantIds: ['c2', 'c3'] };
    const f = run([now], [[now, { ...prev('protected'), hygiene: before }]]);
    expect(f.hygiene.items[0].newlyFailed).toEqual(['Control c3']);
  });

  it('counts the hygiene results that got worse: a newly failed control, or unprotected after a result that was not', () => {
    const view = (compliantIds: string[], failedIds: string[]) => ({ compliant: compliantIds.length, evaluated: compliantIds.length + failedIds.length, failed: failed(failedIds), compliantIds });
    const hyg = (o: Partial<RunPair>) => pair({ testUuid: 'h', category: 'cyber-hygiene', ...o });
    const newlyFailed = hyg({ state: 'protected', hygiene: view(['c1'], ['c2']) });
    const turned = hyg({ state: 'unprotected', hygiene: view(['c1'], ['c2']) });
    const stayed = hyg({ state: 'unprotected', hygiene: view(['c1'], ['c2']) });
    const first = hyg({ state: 'unprotected', hygiene: view(['c1'], ['c2']) });
    const steady = hyg({ state: 'protected', hygiene: view(['c1'], ['c2']) });
    const f = run([newlyFailed, turned, stayed, first, steady], [
      [newlyFailed, { ...prev('protected'), hygiene: view(['c1', 'c2'], []) }],
      [turned, { ...prev('protected'), hygiene: view(['c1'], ['c2']) }],
      [stayed, { ...prev('unprotected'), hygiene: view(['c1'], ['c2']) }],
      [steady, { ...prev('protected'), hygiene: view(['c1'], ['c2']) }],
    ]);
    expect(f.hygieneWorse).toBe(2);
    // The one with no earlier result is counted on its own, never as worse.
    expect(f.hygieneFirst).toBe(1);
    expect(f.pairs).toBe(5);
  });

  it('does not count a defended first hygiene result as a first unprotected one', () => {
    const view = { compliant: 1, evaluated: 2, failed: failed(['c2']), compliantIds: ['c1'] };
    const f = run([pair({ testUuid: 'h', category: 'cyber-hygiene', state: 'protected', hygiene: view })]);
    expect(f.hygieneFirst).toBe(0);
  });

  it('says how many stages ran only when every host ran the same number of stages and none was stopped', () => {
    const item = (counts: Array<number | null>) => {
      const ps = counts.map((n, i) => pair({ testUuid: 'm', hostname: `H${i}`, unstoppedStages: n }));
      return run(ps, ps.map((p) => [p, prev('protected')])).newlyUnprotected.items[0];
    };
    expect(item([3, 3]).stagesRan).toBe(3);
    expect(item([6, 2]).stagesRan).toBeNull();
    expect(item([3, null]).stagesRan).toBeNull();
    expect(item([null]).stagesRan).toBeNull();
  });

  it('lists No result by test and state, each with its most common reason', () => {
    const p = (hostname: string, state: RunState, reason: string) => pair({ testUuid: 'r', hostname, state, reason });
    const f = run([
      p('LAP-07', 'notRun', 'Did not run'),
      p('WS-009', 'error', 'Exit 999: did not complete, cause not established.'),
      p('WS-011', 'error', 'No result.'),
      p('WS-012', 'error', 'No result.'),
    ]);
    expect(f.noResult.pairs).toBe(4);
    expect(f.noResult.items.map((i) => [i.state, i.hosts, i.reason])).toEqual([
      ['error', ['WS-009', 'WS-011', 'WS-012'], 'No result.'],
      ['notRun', ['LAP-07'], 'Did not run'],
    ]);
    // A tie goes to the reason that came first.
    const g = run([p('A', 'error', 'first reason'), p('B', 'error', 'second reason')]);
    expect(g.noResult.items[0].reason).toBe('first reason');
  });

  it('counts detected-only runs', () => {
    const a = pair({ state: 'detected' });
    const b = pair({ state: 'detected' });
    const c = pair({ state: 'protected' });
    const fixedDetected = pair({ state: 'detected' });
    const f = run([a, b, c, fixedDetected], [[fixedDetected, prev('unprotected')]]);
    expect(f.detectedOnly).toBe(3);
    expect(f.fixed.pairs).toBe(1);
  });
});

describe('summaryLine', () => {
  const sec = <T,>(pairs: number): { pairs: number; items: T[]; more: number } => ({ pairs, items: [], more: 0 });
  const findings = (o: { newly?: number; still?: number; first?: number; fixed?: number; accepted?: number; hyg?: number; hygWorse?: number; hygFirst?: number; none?: number; pairs?: number } = {}): FinishedFindings => ({
    tests: 1, hosts: 1, pairs: o.pairs ?? 10,
    newlyUnprotected: sec(o.newly ?? 0), stillUnprotected: sec(o.still ?? 0), firstResult: sec(o.first ?? 0),
    fixed: sec(o.fixed ?? 0), noResult: sec(o.none ?? 0), hygiene: sec(0),
    acceptedRisk: o.accepted ?? 0, hygieneUnprotected: o.hyg ?? 0, hygieneWorse: o.hygWorse ?? 0, hygieneFirst: o.hygFirst ?? 0, detectedOnly: 0,
  });
  it('matches the pinned example', () => expect(summaryLine(findings({ newly: 2, still: 5, fixed: 3 }))).toBe('2 results got worse since the previous run. 5 known gaps remain and 3 were fixed.'));
  it('uses the singular forms', () => {
    expect(summaryLine(findings({ newly: 1, still: 1, fixed: 1, first: 1 }))).toBe('1 result got worse since the previous run. 1 known gap remains and 1 was fixed. 1 first result was unprotected.');
    expect(summaryLine(findings({ first: 2 }))).toBe('2 first results were unprotected.');
    expect(summaryLine(findings({ fixed: 4 }))).toBe('4 were fixed.');
    expect(summaryLine(findings({ still: 3 }))).toBe('3 known gaps remain.');
  });
  it('says no test was left unprotected when none is', () => expect(summaryLine(findings())).toBe('No test was left unprotected in this run.'));
  it('says there is nothing new to act on when only accepted risks or known hygiene gaps are left', () => {
    expect(summaryLine(findings({ accepted: 2 }))).toBe('Nothing new to act on: every unprotected result is an accepted risk.');
    expect(summaryLine(findings({ hyg: 1 }))).toBe('Nothing new to act on: every unprotected result is a known cyber hygiene gap.');
    expect(summaryLine(findings({ accepted: 1, hyg: 3 }))).toBe('Nothing new to act on: every unprotected result is an accepted risk or a known cyber hygiene gap.');
  });
  it('says how many first cyber hygiene results were unprotected, never that nothing is new', () => {
    expect(summaryLine(findings({ hyg: 1, hygFirst: 1 }))).toBe('1 first cyber hygiene result was unprotected.');
    expect(summaryLine(findings({ hyg: 3, hygFirst: 2 }))).toBe('2 first cyber hygiene results were unprotected.');
    expect(summaryLine(findings({ first: 1, hyg: 2, hygFirst: 1, hygWorse: 1 })))
      .toBe('1 first result was unprotected. 1 first cyber hygiene result was unprotected. 1 cyber hygiene result got worse.');
  });
  it('says how many hygiene results got worse, after the other clauses or alone', () => {
    expect(summaryLine(findings({ hyg: 1, hygWorse: 1 }))).toBe('1 cyber hygiene result got worse.');
    expect(summaryLine(findings({ hygWorse: 2 }))).toBe('2 cyber hygiene results got worse.');
    expect(summaryLine(findings({ newly: 1, still: 2, hygWorse: 2 }))).toBe('1 result got worse since the previous run. 2 known gaps remain. 2 cyber hygiene results got worse.');
  });
  it('says no test produced a result when every pair is an error or did not run', () => {
    expect(summaryLine(findings({ none: 3, pairs: 3 }))).toBe('No test produced a result in this run.');
    expect(summaryLine(findings({ none: 2, pairs: 3 }))).toBe('No test was left unprotected in this run.');
  });
});
