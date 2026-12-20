// Gathers what a Finished email's findings need: the run's pairs judged, each pair's previous
// result and unprotected streak read from SQLite and judged by the same rule, risk acceptances
// and advice. All of it runs inside sendFinished's time budget: it checks `budget` whenever it
// yields or an Elasticsearch answer arrives, and any throw sends the counts-only email instead. SQL stays in notices.repo.ts.

import * as repo from './notices.repo.js';
import { buildFindings, isConclusive, judgeTask, pairKey } from './finishedFindings.js';
import type { FinishedFindings, PreviousResult, RunPair, RunState, Streak } from './finishedFindings.js';
import { createAdviceReader } from './guidanceLookup.js';
import { fetchEdrDocs } from '../outcomes/edr.js';
import type { EdrDocs, EdrStatus } from '../outcomes/edr.js';
import { controlsOf, hygieneView, resultDocIds } from '../outcomes/verdict.js';
import type { Verdict } from '../outcomes/verdict.js';
import { findAcceptanceFor } from '../risk-acceptance/acceptanceCoverage.js';
import type { AcceptanceLookup } from '../risk-acceptance/acceptanceCoverage.js';
import { RiskAcceptanceService } from '../risk-acceptance/risk-acceptance.service.js';
import { getSharedEsClient } from '../analytics/sharedClient.js';
import { SettingsService } from '../analytics/settings.js';
import type { NoticeRow } from './types.js';
import type { TaskResult } from '../../types/agent.js';
import type { StageOutcome } from '../../types/reports.js';

/** Earlier tasks read per pair to find its previous conclusive result. */
const PREVIOUS_LOOKBACK = 5;
/** Earlier tasks read per pair to date an unprotected streak ("since"). */
const SINCE_LOOKBACK = 30;
/** Pairs per email whose streak is walked; the rest get no streak. */
const SINCE_MAX_PAIRS = 200;
/** Work done between two yields to the event loop (and deadline checks), in ms. */
const YIELD_AFTER_MS = 50;

const HYGIENE = 'cyber-hygiene';

export interface LatestAttempt {
  row: repo.TaskOutcomeRow;
  result: TaskResult | null;
}

/** Set as soon as the first Elasticsearch answer (the run's and round 1's documents) arrives. */
export interface RunFindingsProgress {
  edr: EdrDocs | null;
}

/** sendFinished's time budget: `expired` is set by its timer, `deadline` is epoch ms. */
export interface FindingsBudget {
  deadline: number;
  expired: boolean;
}

export interface RunFindingsInput {
  notice: NoticeRow;
  rows: repo.TaskOutcomeRow[];
  latest: LatestAttempt[];
  /** The run's own document ids (completed latest attempts). */
  currentIds: string[];
  /** The work stops at its next check once the budget has fired or its deadline has passed. */
  budget: FindingsBudget;
  progress: RunFindingsProgress;
}

export interface RunFindings {
  findings: FinishedFindings;
  /** The answer the run was judged on; the six counts use it too. */
  edr: EdrDocs;
}

/** One earlier task, parsed, with the offset it was read at. */
interface Candidate {
  row: repo.EarlierResultRow;
  result: TaskResult | null;
  offset: number;
}

/** A pair of the run: its key, where to read its history, and its chains (one per retry chain). */
interface PairGroup {
  key: string;
  ref: repo.PairRef | null;
  chains: Array<{ attempt: LatestAttempt; judged: { state: RunState; verdict: Verdict | null } | null }>;
}

function parseJson<T>(s: string | null): T | null {
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
}

/** ISO form of an ISO or SQLite `YYYY-MM-DD HH:MM:SS` (UTC) timestamp; null when unreadable. */
function isoOf(s: string | null): string | null {
  if (!s) return null;
  const normalised = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const ms = Date.parse(normalised);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** When an earlier result happened: its completion, else its creation. Unreadable times pass through as stored. */
function resultTime(row: repo.EarlierResultRow): string {
  return isoOf(row.completed_at) ?? isoOf(row.created_at) ?? row.created_at;
}

function stopIfLate(budget: FindingsBudget): void {
  if (budget.expired || Date.now() > budget.deadline) throw new Error('the time budget ran out');
}

/** Called after each handled pair; once YIELD_AFTER_MS of work have passed it yields to the event loop and checks the deadline. */
function makeTicker(budget: FindingsBudget): () => Promise<void> {
  let last = Date.now();
  return async () => {
    if (Date.now() - last < YIELD_AFTER_MS) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    last = Date.now();
    stopIfLate(budget);
  };
}

function docIdsOf(c: { id: string; status: string; category: string | null; result: TaskResult | null }): string[] {
  if (c.status !== 'completed' || !c.result) return [];
  return resultDocIds(c.id, c.category, controlsOf(c.result.bundle_results?.controls));
}

function judgeEarlier(c: Candidate, edr: EdrDocs) {
  return judgeTask({ id: c.row.id, status: c.row.status, category: c.row.category, result: c.result }, edr);
}

function readCandidate(ref: repo.PairRef, noticeId: string, before: string, offset: number): Candidate | null {
  const [row] = repo.listEarlierResults(ref, noticeId, before, 1, offset);
  return row ? { row, result: parseJson<TaskResult>(row.result), offset } : null;
}

/** Raw controls of a result, by control id, for names and techniques. */
function rawControls(result: TaskResult | null): Map<string, { name: string; techniques: string[] }> {
  const out = new Map<string, { name: string; techniques: string[] }>();
  const raw: unknown = result?.bundle_results?.controls;
  if (!Array.isArray(raw)) return out;
  for (const c of raw as Array<Record<string, unknown>>) {
    if (!c || typeof c.control_id !== 'string') continue;
    out.set(c.control_id, {
      name: typeof c.control_name === 'string' ? c.control_name : '',
      techniques: stringList(c.techniques),
    });
  }
  return out;
}

interface Stage {
  id: string;
  name: string;
  techniques: string[];
  /** The verdict's outcome for this stage; null when the task has no verdict. */
  outcome: StageOutcome | null;
}

/** Stages of a multi-stage result in stage order, with each one's outcome; null for a single-binary result. */
function stagesOf(result: TaskResult | null, category: string | null, verdict: Verdict | null): Stage[] | null {
  if (category === HYGIENE) return null;
  const controls = controlsOf(result?.bundle_results?.controls);
  if (!controls) return null;
  const raw = rawControls(result);
  return controls.map((c, i) => ({
    id: c.control_id,
    name: raw.get(c.control_id)?.name ?? '',
    techniques: raw.get(c.control_id)?.techniques ?? [],
    outcome: verdict?.stages[i]?.outcome ?? null,
  }));
}

function hostnameOf(attempt: LatestAttempt): string {
  const reported = attempt.result?.hostname;
  if (typeof reported === 'string' && reported.trim()) return reported;
  return attempt.row.agent_hostname || attempt.row.agent_id;
}

/** Longest reason drawn, in characters; a longer one is cut and ends with "…". */
const REASON_MAX = 160;

/** Whitespace collapsed to single spaces, at most REASON_MAX characters. */
function shortReason(text: string): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length <= REASON_MAX ? chars.join('') : `${chars.slice(0, REASON_MAX - 1).join('').trimEnd()}…`;
}

/**
 * A pair's reason for the No result section. A not-run pair is drawn under "Not run.", so the
 * stored reasons' own leading "Not run:" is dropped there. Exported for its test.
 */
export function reasonOf(state: RunState, verdict: Verdict | null, result: TaskResult | null): string {
  if (verdict) return shortReason(verdict.reason);
  if (typeof result?.error === 'string' && result.error.trim()) {
    const reason = shortReason(result.error);
    if (state !== 'notRun') return reason;
    const rest = reason.replace(/^not run:\s*/i, '');
    return rest ? `${rest[0].toUpperCase()}${rest.slice(1)}` : 'Did not run';
  }
  return state === 'error' ? 'No result.' : 'Did not run';
}

/** How many stages ran, when every stage that ran was unprotected; null otherwise or for a single-binary result. */
function unstoppedStages(stages: Stage[] | null): number | null {
  if (!stages) return null;
  const ran = stages.filter((s) => s.outcome !== 'skipped');
  return ran.length > 0 && ran.every((s) => s.outcome === 'unprotected') ? ran.length : null;
}

/**
 * The covering acceptances for the run's unprotected non-hygiene pairs, in one lookup. Empty
 * (nothing accepted) when Elasticsearch is not configured or the lookup fails.
 */
async function acceptanceLookup(names: string[], orgId: string | null): Promise<AcceptanceLookup> {
  if (names.length === 0) return {};
  const svc = new SettingsService();
  if (!svc.isConfigured()) return {};
  try {
    // Read only: the email never creates the acceptances index; a missing one reads as none.
    return await new RiskAcceptanceService(getSharedEsClient(svc.getSettings()))
      .getAcceptancesForControls(names, orgId ?? undefined, { createIndex: false });
  } catch (err) {
    console.warn('[Notices] Risk acceptance lookup failed; no result is treated as accepted:', err instanceof Error ? err.message : err);
    return {};
  }
}

export async function buildRunFindings(input: RunFindingsInput): Promise<RunFindings> {
  const { notice, rows, latest, currentIds, budget, progress } = input;
  const tick = makeTicker(budget);
  // "Before this run": the earliest creation among the notice's tasks (created_at has one form).
  const before = rows.reduce((min, r) => (r.created_at < min ? r.created_at : min), rows[0].created_at);

  // Pairs: one test on one host (by agent id), within the organization of its task row.
  const groups = new Map<string, PairGroup>();
  for (const attempt of latest) {
    const { row } = attempt;
    const key = pairKey(row.test_uuid ?? '', row.agent_id);
    let g = groups.get(key);
    if (!g) {
      g = { key, ref: row.test_uuid ? { testUuid: row.test_uuid, agentId: row.agent_id, orgId: row.org_id } : null, chains: [] };
      groups.set(key, g);
    }
    g.chains.push({ attempt, judged: null });
  }

  // Round 1: the newest earlier task of every pair whose run can reach a verdict. Whether it
  // does can hang on its EDR documents, which this same lookup brings, so every pair with a
  // completed (or EDR-killed) attempt is read; the others are Not run whatever the EDR says.
  const candidates = new Map<string, Candidate | null>();
  for (const g of groups.values()) {
    const canConclude = g.chains.some(({ attempt: { row, result } }) =>
      row.status === 'completed' || (row.status === 'failed' && !!result?.edr_terminated?.vendors?.length));
    if (g.ref && canConclude) candidates.set(g.key, readCandidate(g.ref, notice.id, before, 0));
    await tick();
  }
  const round1Ids = [...candidates.values()].flatMap((c) =>
    c ? docIdsOf({ id: c.row.id, status: c.row.status, category: c.row.category, result: c.result }) : []);

  // One lookup for both sides, so the run and its previous results are judged on the same answer.
  const firstIds = [...currentIds, ...round1Ids];
  const first = await fetchEdrDocs(firstIds);
  progress.edr = first;
  stopIfLate(budget);
  // The status every judgment of this email uses. A lookup with no ids asks Elasticsearch
  // nothing (it answers ok), so then the first lookup that does ask decides.
  let decided: EdrStatus | null = firstIds.length > 0 ? first.status : null;
  const later = async (ids: string[]): Promise<EdrDocs> => {
    // Not ok when it was decided: every judgment uses that status, with no further call.
    if (decided !== null && decided !== 'ok') return { status: decided, docs: new Map() };
    if (ids.length === 0) return { status: 'ok', docs: new Map() };
    const answer = await fetchEdrDocs(ids);
    stopIfLate(budget);
    // Only ok or not configured may decide: an unavailable answer would judge the earlier
    // results on exit codes while the email says nothing of it.
    if (decided === null && answer.status !== 'unavailable') {
      decided = answer.status;
      return answer;
    }
    // Ok before and not now, or unavailable: the two sides would be judged on different answers.
    if (answer.status !== 'ok') throw new Error(`the EDR lookup for earlier results answered ${answer.status}`);
    return answer;
  };

  // The run, judged.
  for (const g of groups.values()) {
    for (const chain of g.chains) {
      const { row, result } = chain.attempt;
      chain.judged = judgeTask({ id: row.id, status: row.status, category: row.category, result }, first);
    }
  }

  // Previous results, in rounds: a pair whose candidate is not conclusive reads one further back.
  const previous = new Map<string, PreviousResult>();
  const previousOffset = new Map<string, number>();
  let pending = [...groups.values()].filter((g) =>
    candidates.has(g.key) && g.chains.some(({ judged, attempt }) =>
      isConclusive(judged!.state) || attempt.row.category === HYGIENE));
  let edr = first;
  for (let round = 1; pending.length > 0; round++) {
    const next: PairGroup[] = [];
    for (const g of pending) {
      const c = candidates.get(g.key);
      if (!c) continue;
      const { state, verdict } = judgeEarlier(c, edr);
      if (isConclusive(state)) {
        const hygiene = c.row.category === HYGIENE ? hygieneView(c.result?.bundle_results?.controls) : null;
        // The email names this result ("Was Prevented on …"): when a person's confirmation is why it
        // reads so, it says that too. The verdict carries it only on a server that counts confirmations.
        previous.set(g.key, { state, at: resultTime(c.row), hygiene, ...(verdict?.confirmed ? { confirmed: true as const } : {}) });
        previousOffset.set(g.key, c.offset);
      } else if (round < PREVIOUS_LOOKBACK) {
        next.push(g);
      }
    }
    if (next.length === 0) break;
    for (const g of next) {
      candidates.set(g.key, readCandidate(g.ref!, notice.id, before, candidates.get(g.key)!.offset + 1));
      await tick();
    }
    edr = await later(next.flatMap((g) => {
      const c = candidates.get(g.key);
      return c ? docIdsOf({ id: c.row.id, status: c.row.status, category: c.row.category, result: c.result }) : [];
    }));
    pending = next;
  }

  // The run's pairs, as the findings module takes them, each with its stages and payload test name.
  const entries: Array<{ pair: RunPair; stages: Stage[] | null; testName: string | null }> = [];
  for (const g of groups.values()) {
    for (const { attempt, judged } of g.chains) {
      const { row, result } = attempt;
      const { state, verdict } = judged!;
      const stages = stagesOf(result, row.category, verdict);
      const testUuid = row.test_uuid ?? '';
      const pair: RunPair = {
        chainId: row.original_task_id || row.id,
        pairKey: g.key,
        testUuid,
        testName: row.test_name || testUuid,
        hostname: hostnameOf(attempt),
        category: row.category,
        state,
        reason: reasonOf(state, verdict, result),
        edr: verdict?.edr ?? null,
        // Multi-stage: the stages that ran unblocked when the pair is unprotected, else all, in stage order.
        techniques: stages
          ? [...new Set((state === 'unprotected' ? stages.filter((s) => s.outcome === 'unprotected') : stages).flatMap((s) => s.techniques))]
          : stringList(parseJson<unknown>(row.techniques)),
        unstoppedStages: unstoppedStages(stages),
        hygiene: row.category === HYGIENE ? hygieneView(result?.bundle_results?.controls) : null,
        accepted: false,
      };
      entries.push({ pair, stages, testName: row.test_name });
    }
  }
  const pairs = entries.map((e) => e.pair);

  // Risk acceptances: one lookup, never after Elasticsearch answered anything but ok.
  const open = entries.filter(({ pair }) => pair.state === 'unprotected' && pair.category !== HYGIENE);
  if (open.length > 0 && (decided === null || decided === 'ok')) {
    const names = new Set<string>();
    for (const { stages, testName } of open) {
      if (testName) names.add(testName);
      for (const s of stages ?? []) if (s.outcome === 'unprotected' && s.name) names.add(s.name);
    }
    const lookup = await acceptanceLookup([...names], notice.org_id);
    stopIfLate(budget);
    for (const { pair, stages, testName } of open) {
      const hostname = pair.hostname;
      if (stages) {
        // Every stage that ran unblocked is covered, under its control name with or without its id.
        const unprotected = stages.filter((s) => s.outcome === 'unprotected');
        pair.accepted = unprotected.length > 0 && unprotected.every((s) => !!s.name && !!(
          findAcceptanceFor({ test_name: s.name, control_id: s.id, hostname }, lookup)
          ?? findAcceptanceFor({ test_name: s.name, hostname }, lookup)));
      } else {
        pair.accepted = !!testName && !!findAcceptanceFor({ test_name: testName, hostname }, lookup);
      }
    }
  }

  // Streaks: how far back a still-unprotected pair has been unprotected.
  const stillKeys = [...new Set(pairs
    .filter((p) => p.state === 'unprotected' && p.category !== HYGIENE && !p.accepted && previous.get(p.pairKey)?.state === 'unprotected')
    .map((p) => p.pairKey))].slice(0, SINCE_MAX_PAIRS);
  const walks = new Map<string, Candidate[]>();
  for (const key of stillKeys) {
    const from = previousOffset.get(key)! + 1;
    const limit = SINCE_LOOKBACK - from;
    const read = limit > 0 ? repo.listEarlierResults(groups.get(key)!.ref!, notice.id, before, limit, from) : [];
    walks.set(key, read.map((row, i) => ({ row, result: parseJson<TaskResult>(row.result), offset: from + i })));
    await tick();
  }
  const streakEdr = await later([...walks.values()].flat().flatMap((c) =>
    docIdsOf({ id: c.row.id, status: c.row.status, category: c.row.category, result: c.result })));
  const streaks = new Map<string, Streak>();
  for (const [key, walk] of walks) {
    // An unprotected row moves "since" back, an inconclusive one is skipped, a defended one ends the walk.
    let since = previous.get(key)!.at;
    let ended = false;
    for (const c of walk) {
      const { state } = judgeEarlier(c, streakEdr);
      if (state === 'unprotected') since = resultTime(c.row);
      else if (isConclusive(state)) {
        ended = true;
        break;
      }
    }
    // Every row the look-back allows was unprotected or inconclusive: the streak may go back further.
    const limit = SINCE_LOOKBACK - (previousOffset.get(key)! + 1);
    streaks.set(key, { since, bounded: !ended && walk.length === limit });
  }

  const findings = buildFindings({ pairs, previous, streaks, readAdvice: createAdviceReader() });
  return { findings, edr: first };
}
