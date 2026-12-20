// What a Finished email says changed: sorts a run's (test, host) pairs into the email's
// sections by comparing each with the pair's previous result. Pure: no I/O. One rule judges
// both the current and the earlier results (`judgeTask`), so they can never disagree.

import { cellVerdict, controlsOf, edrTerminatedVerdict } from '../outcomes/verdict.js';
import type { HygieneView, Verdict, VerdictState } from '../outcomes/verdict.js';
import type { EdrDocs } from '../outcomes/edr.js';
import { classifyOutcome } from './render.js';
import type { TaskResult, TaskStatus } from '../../types/agent.js';

export type DefendedState = 'protected' | 'prevented' | 'detected';
export type ConclusiveState = DefendedState | 'unprotected';
export type RunState = VerdictState | 'notRun';

const DEFENDED_ORDER: readonly DefendedState[] = ['protected', 'prevented', 'detected'];

export function isConclusive(s: RunState): s is ConclusiveState {
  return s === 'protected' || s === 'prevented' || s === 'detected' || s === 'unprotected';
}

const isDefended = (s: RunState): s is DefendedState => s === 'protected' || s === 'prevented' || s === 'detected';

/** The one place a task becomes a state. Mirrors the three branches sendFinished has today. */
export function judgeTask(
  t: { id: string; status: string; category: string | null; result: TaskResult | null },
  edr: EdrDocs,
): { state: RunState; verdict: Verdict | null } {
  const result = t.result;
  if (t.status === 'failed' && result?.edr_terminated?.vendors?.length) {
    const verdict = edrTerminatedVerdict(result.edr_terminated);
    return { state: verdict.state, verdict };
  }
  if (t.status === 'completed' && result) {
    const verdict = cellVerdict({
      taskId: t.id,
      exitCode: typeof result.exit_code === 'number' ? result.exit_code : null,
      error: null,
      stderrTail: null,
      category: t.category,
      controls: controlsOf(result.bundle_results?.controls),
      edr,
    });
    return { state: verdict.state, verdict };
  }
  return { state: classifyOutcome({ status: t.status as TaskStatus, result }), verdict: null };
}

export interface RunPair {
  chainId: string;
  pairKey: string;
  testUuid: string;
  testName: string;
  hostname: string;
  category: string | null;
  state: RunState;
  reason: string;
  edr: string | null;
  techniques: string[];
  /** Multi-stage: how many stages ran when every one of them ran unprotected; null when one was stopped or errored, or for a single-binary test. */
  unstoppedStages: number | null;
  hygiene: HygieneView | null;
  accepted: boolean;
}
export interface PreviousResult {
  state: ConclusiveState; at: string; hygiene: HygieneView | null;
  /** The earlier result reads as it does because a person confirmed a reading's proposal (the verdict's `confirmed`). Absent otherwise. */
  confirmed?: true;
}
export interface Streak { since: string; bounded: boolean }
export interface Advice { techniqueId: string | null; excerpt: string | null }

export interface ItemBase { testUuid: string; testName: string; hosts: string[]; hostCount: number; techniques: string[] }
export interface NewItem extends ItemBase {
  previousState: DefendedState; previousAt: string; previousHostCount: number;
  /** Of the `previousHostCount` hosts, how many had that state by a person's confirmation. Absent when none. */
  previousConfirmed?: number;
  /** N when on every host the same N stages ran and none was stopped; else null. */
  stagesRan: number | null;
  advice: Advice | null;
}
export interface StillItem extends ItemBase {
  since: string | null; sinceBounded: boolean;
  /** Hosts whose previous result was Unprotected by a person's confirmation (an EDR's evidence set aside). Absent when none. */
  previousConfirmed?: number;
}
export interface FixedItem extends ItemBase {
  state: DefendedState; edr: string | null;
  /** Hosts whose previous result was Unprotected by a person's confirmation. Absent when none. */
  previousConfirmed?: number;
}
export interface NoResultItem extends ItemBase { state: 'error' | 'notRun'; reason: string }
export interface HygieneItem {
  testName: string; hostname: string; unprotected: boolean;
  compliant: number; evaluated: number;
  previous: { compliant: number; evaluated: number } | null;
  newlyFailed: string[]; newlyFailedMore: number;
}
/** pairs: how many pairs belong to the section; items: what is shown; more: items not shown. */
export interface Section<T> { pairs: number; items: T[]; more: number }
export interface FinishedFindings {
  /** pairs: every pair of the run (a test ran twice on one host counts twice). */
  tests: number; hosts: number; pairs: number;
  newlyUnprotected: Section<NewItem>; stillUnprotected: Section<StillItem>; firstResult: Section<ItemBase>;
  fixed: Section<FixedItem>; noResult: Section<NoResultItem>; hygiene: Section<HygieneItem>;
  acceptedRisk: number; hygieneUnprotected: number; detectedOnly: number;
  /** Cyber-hygiene results that got worse: a control newly failed, or unprotected after a result that was not. */
  hygieneWorse: number;
  /** Cyber-hygiene results that are unprotected with no earlier result to compare with. */
  hygieneFirst: number;
}

export const LIMITS = { adviceItems: 5, rows: 10, hosts: 4, techniques: 3, controls: 5 } as const;

export function pairKey(testUuid: string, agentId: string): string {
  return `${testUuid}::${agentId}`;
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function time(s: string): number {
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? 0 : ms;
}

/** The most common value; ties go to the one that comes first in `order`. */
function mostCommon<T extends string>(values: T[], order: readonly T[]): T {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = order[0];
  let bestCount = -1;
  for (const v of order) {
    const c = counts.get(v) ?? 0;
    if (c > bestCount) { best = v; bestCount = c; }
  }
  return best;
}

function groupByTest(pairs: RunPair[], key: (p: RunPair) => string = (p) => p.testUuid): RunPair[][] {
  const groups = new Map<string, RunPair[]>();
  for (const p of pairs) {
    const k = key(p);
    const g = groups.get(k);
    if (g) g.push(p); else groups.set(k, [p]);
  }
  return [...groups.values()];
}

function unionTechniques(group: RunPair[]): string[] {
  const techniques: string[] = [];
  for (const p of group) for (const t of p.techniques) if (!techniques.includes(t)) techniques.push(t);
  return techniques;
}

function base(group: RunPair[]): ItemBase {
  const hosts = [...new Set(group.map((p) => p.hostname))].sort(byName);
  return {
    testUuid: group[0].testUuid, testName: group[0].testName,
    hosts: hosts.slice(0, LIMITS.hosts), hostCount: hosts.length, techniques: unionTechniques(group),
  };
}

/**
 * How many of a group's hosts have a previous result that a person's confirmation decided, as the
 * field an item carries: absent when none, so an email with no confirmation in it is what it was.
 */
function previousConfirmedOf(group: RunPair[], previous: Map<string, PreviousResult>): { previousConfirmed?: number } {
  const hosts = new Set(group.filter((p) => previous.get(p.pairKey)?.confirmed).map((p) => p.hostname));
  return hosts.size > 0 ? { previousConfirmed: hosts.size } : {};
}

const byBreadth = (a: ItemBase, b: ItemBase) => b.hostCount - a.hostCount || byName(a.testName, b.testName);

function section<T>(pairs: number, sorted: T[], limit: number): Section<T> {
  return { pairs, items: sorted.slice(0, limit), more: Math.max(0, sorted.length - limit) };
}

function hygieneItem(p: RunPair, prev: PreviousResult | undefined, unprotected: boolean): HygieneItem | null {
  const view = p.hygiene;
  const prevView = prev?.hygiene ?? null;
  // Newly failed: compliant in the previous result and failed now.
  const before = new Set(prevView?.compliantIds ?? []);
  const newly = prevView && view ? view.failed.filter((f) => before.has(f.id)).map((f) => f.name) : [];
  if (!unprotected && newly.length === 0) return null;
  return {
    testName: p.testName,
    hostname: p.hostname,
    unprotected,
    compliant: view?.compliant ?? 0,
    evaluated: view?.evaluated ?? 0,
    previous: prevView ? { compliant: prevView.compliant, evaluated: prevView.evaluated } : null,
    newlyFailed: newly.slice(0, LIMITS.controls),
    newlyFailedMore: Math.max(0, newly.length - LIMITS.controls),
  };
}

export function buildFindings(input: {
  pairs: RunPair[];
  previous: Map<string, PreviousResult>;
  streaks: Map<string, Streak>;
  readAdvice: (testUuid: string, techniques: string[]) => Advice | null;
}): FinishedFindings {
  const { pairs, previous, streaks } = input;
  const newly: RunPair[] = [];
  const still: RunPair[] = [];
  const first: RunPair[] = [];
  const fixed: RunPair[] = [];
  const none: RunPair[] = [];
  const hygiene: HygieneItem[] = [];
  let acceptedRisk = 0;
  let hygieneUnprotected = 0;
  let hygieneWorse = 0;
  let hygieneFirst = 0;
  let detectedOnly = 0;
  const addHygiene = (h: HygieneItem | null, prev: PreviousResult | undefined) => {
    if (!h) return;
    hygiene.push(h);
    const newlyFailed = h.newlyFailed.length + h.newlyFailedMore > 0;
    if (newlyFailed || (h.unprotected && prev !== undefined && prev.state !== 'unprotected')) hygieneWorse++;
    else if (h.unprotected && prev === undefined) hygieneFirst++;
  };

  for (const p of pairs) {
    const prev = previous.get(p.pairKey);
    const isHygiene = p.category === 'cyber-hygiene';
    if (p.state === 'unprotected') {
      if (isHygiene) {
        hygieneUnprotected++;
        addHygiene(hygieneItem(p, prev, true), prev);
      } else if (p.accepted) acceptedRisk++;
      else if (!prev) first.push(p);
      else if (prev.state === 'unprotected') still.push(p);
      else newly.push(p);
    } else if (isDefended(p.state)) {
      if (p.state === 'detected') detectedOnly++;
      if (isHygiene) addHygiene(hygieneItem(p, prev, false), prev);
      else if (prev?.state === 'unprotected') fixed.push(p);
    } else {
      none.push(p);
    }
  }

  const newGroups = groupByTest(newly);
  const newItems: NewItem[] = newGroups.map((g) => {
    const hostPrev = new Map<string, PreviousResult>();
    for (const p of g) {
      const pr = previous.get(p.pairKey);
      if (pr) hostPrev.set(p.hostname, pr);
    }
    const previousState = mostCommon([...hostPrev.values()].map((r) => r.state as DefendedState), DEFENDED_ORDER);
    const matching = [...hostPrev.values()].filter((r) => r.state === previousState);
    const previousAt = matching.reduce((latest, r) => (time(r.at) > time(latest) ? r.at : latest), matching[0].at);
    // Only when it holds on every host: the same number of stages ran, and none was stopped.
    const n = g[0].unstoppedStages;
    const confirmed = matching.filter((r) => r.confirmed).length;
    return {
      ...base(g), previousState, previousAt, previousHostCount: matching.length,
      ...(confirmed > 0 ? { previousConfirmed: confirmed } : {}),
      stagesRan: n !== null && g.every((p) => p.unstoppedStages === n) ? n : null, advice: null,
    };
  }).sort(byBreadth);
  const newSection = section(newly.length, newItems, LIMITS.adviceItems);
  for (const item of newSection.items) {
    const group = newGroups.find((g) => g[0].testUuid === item.testUuid)!;
    item.advice = input.readAdvice(item.testUuid, unionTechniques(group));
  }

  const stillItems: StillItem[] = groupByTest(still).map((g) => {
    const entries = g.map((p): Streak | null => {
      const s = streaks.get(p.pairKey);
      if (s) return s;
      const pr = previous.get(p.pairKey);
      return pr ? { since: pr.at, bounded: true } : null;
    }).filter((e): e is Streak => e !== null);
    const earliest = entries.reduce<Streak | null>((e, c) => (e === null || time(c.since) < time(e.since) ? c : e), null);
    return { ...base(g), since: earliest?.since ?? null, sinceBounded: entries.some((e) => e.bounded), ...previousConfirmedOf(g, previous) };
  }).sort(byBreadth);

  const firstItems: ItemBase[] = groupByTest(first).map(base).sort(byBreadth);

  const fixedItems: FixedItem[] = groupByTest(fixed).map((g) => ({
    ...base(g),
    state: mostCommon(g.map((p) => p.state as DefendedState), DEFENDED_ORDER),
    edr: g.find((p) => p.edr)?.edr ?? null,
    ...previousConfirmedOf(g, previous),
  })).sort(byBreadth);

  // One line per test and state; its reason is the most common one (ties: the first).
  const noneItems: NoResultItem[] = groupByTest(none, (p) => `${p.state}:${p.testUuid}`).map((g) => {
    const reasons = g.map((p) => p.reason);
    return { ...base(g), state: g[0].state as 'error' | 'notRun', reason: mostCommon(reasons, [...new Set(reasons)]) };
  }).sort(byBreadth);

  hygiene.sort((a, b) =>
    Number(b.unprotected) - Number(a.unprotected)
    || (b.newlyFailed.length + b.newlyFailedMore) - (a.newlyFailed.length + a.newlyFailedMore)
    || byName(a.hostname, b.hostname));

  return {
    tests: new Set(pairs.map((p) => p.testUuid)).size,
    hosts: new Set(pairs.map((p) => p.hostname)).size,
    pairs: pairs.length,
    newlyUnprotected: newSection,
    stillUnprotected: section(still.length, stillItems, LIMITS.rows),
    firstResult: section(first.length, firstItems, LIMITS.rows),
    fixed: section(fixed.length, fixedItems, LIMITS.rows),
    noResult: section(none.length, noneItems, LIMITS.rows),
    hygiene: section(hygiene.length, hygiene, LIMITS.rows),
    acceptedRisk, hygieneUnprotected, detectedOnly, hygieneWorse, hygieneFirst,
  };
}

export function summaryLine(f: FinishedFindings): string {
  const worse = f.newlyUnprotected.pairs;
  const gaps = f.stillUnprotected.pairs;
  const fixed = f.fixed.pairs;
  const firsts = f.firstResult.pairs;
  const out: string[] = [];
  if (worse > 0) out.push(`${worse} ${worse === 1 ? 'result got' : 'results got'} worse since the previous run.`);
  const middle: string[] = [];
  if (gaps > 0) middle.push(`${gaps} ${gaps === 1 ? 'known gap remains' : 'known gaps remain'}`);
  if (fixed > 0) middle.push(`${fixed} ${fixed === 1 ? 'was' : 'were'} fixed`);
  if (middle.length > 0) {
    const s = middle.join(' and ');
    out.push(`${s[0].toUpperCase()}${s.slice(1)}.`);
  }
  if (firsts > 0) out.push(`${firsts} ${firsts === 1 ? 'first result was' : 'first results were'} unprotected.`);
  const hygieneFirst = f.hygieneFirst;
  if (hygieneFirst > 0) out.push(`${hygieneFirst} first cyber hygiene ${hygieneFirst === 1 ? 'result was' : 'results were'} unprotected.`);
  const hygieneWorse = f.hygieneWorse;
  if (hygieneWorse > 0) out.push(`${hygieneWorse} cyber hygiene ${hygieneWorse === 1 ? 'result got' : 'results got'} worse.`);
  if (out.length === 0) {
    if (f.noResult.pairs > 0 && f.noResult.pairs === f.pairs) out.push('No test produced a result in this run.');
    else if (f.acceptedRisk + f.hygieneUnprotected > 0) {
      // Every unprotected pair left here is one of these two: a new, a still, a first or a worse one
      // would have written a sentence above.
      const kinds: string[] = [];
      if (f.acceptedRisk > 0) kinds.push('an accepted risk');
      if (f.hygieneUnprotected > 0) kinds.push('a known cyber hygiene gap');
      out.push(`Nothing new to act on: every unprotected result is ${kinds.join(' or ')}.`);
    } else out.push('No test was left unprotected in this run.');
  }
  return out.join(' ');
}
