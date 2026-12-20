// Run readings: the background pass. Every few minutes it looks at the attack
// test runs that finished lately and, for each whose evidence it has not read
// yet (or has changed since), asks the model for a reading and stores it.
//
// What it never does: write to a task, a result document or anything the
// verdict rules and the score read. A reading that is refused, fails or is
// never made leaves the run exactly as the rules judged it.
//
// A run is first read FIRST_READING_DELAY_MS after it finished and its evidence
// is looked at again, at growing intervals, until READING_WINDOW_MS. "Evidence
// changed" is `weighedHash`: the pack is rebuilt on every look, and only a
// pack the judge has not settled is sent.
//
// What bounds the cost, in order: the daily limit, MAX_READINGS_PER_RUN, and
// MAX_FAILURES on the same evidence.

import { IntegrationsSettingsService } from '../integrations/settings.js';
import { parseAnswer } from './answer.js';
import { BATCH_ID_PATTERN } from './anthropicProvider.js';
import { collectReadingInput, liveSources } from './collector.js';
import type { EvidenceSources } from './collector.js';
import { FIRST_READING_DELAY_MS, MAX_READINGS_PER_RUN, READING_RETENTION_DAYS, READING_WINDOW_MS } from './config.js';
import type { RunReadingsSettings } from './config.js';
import { evidenceShown } from './evidenceShown.js';
import { MAX_STAGE_ITEMS, buildEvidencePack, weighedHash } from './evidencePack.js';
import { checkProposal } from './proposalCheck.js';
import { providerFor } from './provider.js';
import type { ProviderFactory, ProviderOutcome, ReadingProvider } from './provider.js';
import { JUDGE_VERSION } from './rubric.js';
import {
  answeredCount, askedSince, closeAttempt, dueRuns, enqueueFinishedRuns, forgetRun, getMeta, inTransaction, insertReading,
  loadRunTask, markSubmitted, pendingBatchIds, postpone, pruneReadings, runsOfBatch, scheduleNextCheck, setMeta,
} from './store.js';
import type { PendingSend, QueueRow } from './store.js';
import type { EvidencePack, ReadingInput, RuleState } from './types.js';

export const PASS_INTERVAL_MS = 5 * 60_000;
/** Runs looked at in one pass: each look is two Elasticsearch requests. With LOOK_BUDGET_MS, what a pass can take in. */
const LOOKS_PER_PASS = 200;
/** Time one pass spends looking, by the wall clock: a slow evidence store shortens the pass, it does not stretch it. */
const LOOK_BUDGET_MS = 120_000;
/** Readings one pass asks for one by one (not in a batch): at DIRECT_CONCURRENCY they must fit between two passes. */
const DIRECT_SENDS_PER_PASS = 40;
const ENQUEUE_PER_PASS = 500;
/** Readings asked for directly at one time. */
const DIRECT_CONCURRENCY = 3;
const FIRST_RECHECK_MS = 30 * 60_000;
const MAX_RECHECK_MS = 12 * 60 * 60_000;
const RETRY_MS = 30 * 60_000;
/** The wait before the last attempt: long enough to outlast most provider outages. */
const LAST_RETRY_MS = 4 * 60 * 60_000;
/** Attempts on the same evidence before the pass stops asking. */
const MAX_FAILURES = 3;
export { MAX_READINGS_PER_RUN };
/** A batch still unanswered after this long is given up (the provider ends one at 24 hours). */
const BATCH_GIVE_UP_MS = 26 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

export interface PassResult {
  /** Why nothing ran, when nothing did. */
  skipped?: 'off' | 'stopped';
  enqueued: number;
  looked: number;
  unchanged: number;
  read: number;
  refused: number;
  failed: number;
  submitted: number;
  /** Runs left for later because the daily limit was reached. */
  deferred: number;
  /** Set when the pass stopped early; shown on the Settings card. */
  error: string | null;
}

export interface PassDeps {
  now?: () => number;
  settings?: () => RunReadingsSettings | null;
  provider?: ProviderFactory;
  sources?: EvidenceSources;
}

const emptyResult = (): PassResult => ({ enqueued: 0, looked: 0, unchanged: 0, read: 0, refused: 0, failed: 0, submitted: 0, deferred: 0, error: null });

/** What a reading was made on: the judge, the model and the evidence that is weighed. A change in any is a new reading. */
export function readingIdentity(model: string, pack: EvidencePack): string {
  return `${JUDGE_VERSION}:${model}:${weighedHash(pack)}`;
}

/** When a run's evidence is next looked at: 30 min, 1 h, 2 h, … up to 12 h apart, and once more as the window closes. */
export function nextCheckIso(row: Pick<QueueRow, 'finished_at' | 'checks'>, nowMs: number): string {
  const end = Date.parse(row.finished_at) + READING_WINDOW_MS;
  const delay = Math.min(FIRST_RECHECK_MS * 2 ** Math.min(row.checks, 10), MAX_RECHECK_MS);
  return new Date(Math.min(nowMs + delay, Math.max(end, nowMs + 60_000))).toISOString();
}

/**
 * What the EDRs had reported on the documents the pack was built from, kept
 * with the reading. None when the EDR's side could not be read, and none for
 * a run with more stages than the pack gives an item to: flags on a stage
 * nobody was shown must not count as shown.
 */
function shownWith(input: ReadingInput): string | null {
  if (input.edrStatus !== 'ok') return null;
  if (Object.keys(input.edrDocs).length > MAX_STAGE_ITEMS) return null;
  return evidenceShown(input.edrDocs);
}

const windowClosed = (row: Pick<QueueRow, 'finished_at'>, nowMs: number) => nowMs >= Date.parse(row.finished_at) + READING_WINDOW_MS;
const windowEndIso = (row: Pick<QueueRow, 'finished_at'>) => new Date(Date.parse(row.finished_at) + READING_WINDOW_MS).toISOString();

interface Attempt {
  row: QueueRow;
  identity: string;
  pack: string;
  names: string;
  /** What the EDRs had reported on the result documents the pack was built from; null without the EDR's side. */
  evidence: string | null;
  ruleState: RuleState;
  model: string;
  batch: boolean;
}

/**
 * Store one attempt's outcome and schedule the run's next look. The proposal
 * check runs here, on the pack that was sent, never on anything the model said
 * about the pack.
 */
function record(a: Attempt, outcome: Exclude<ProviderOutcome, { status: 'credentials' }>, settings: RunReadingsSettings, nowMs: number, tally: PassResult): void {
  const pack = JSON.parse(a.pack) as EvidencePack;
  let status: 'read' | 'refused' | 'failed';
  let detail: string | null = null;
  let answer: string | null = null;
  let checked: string | null = null;
  if (outcome.status === 'answered') {
    const parsed = parseAnswer(outcome.text);
    if (parsed) {
      status = 'read';
      answer = JSON.stringify(parsed);
      checked = JSON.stringify(checkProposal(pack, parsed));
    } else {
      status = 'failed';
      detail = 'answer not in the format';
    }
  } else if (outcome.status === 'refused') {
    status = 'refused';
    detail = outcome.category;
  } else {
    status = 'failed';
    detail = outcome.error;
  }

  // A reading and a refusal settle this evidence; so does a third failure, so
  // that a request the provider keeps failing is not asked for ever.
  const failures = status === 'failed' ? a.row.failures + 1 : 0;
  const settled = status !== 'failed' || failures >= MAX_FAILURES;
  // One write: a reading stored without its run's state moved on would be asked for, and paid for, again.
  inTransaction(() => {
    insertReading({
      task_id: a.row.task_id,
      org_id: a.row.org_id,
      identity: a.identity,
      judge_version: JUDGE_VERSION,
      provider: settings.provider,
      model: a.model,
      served_by: outcome.servedBy,
      status,
      detail,
      rule_state: a.ruleState,
      answer,
      checked,
      pack: a.pack,
      names: a.names,
      evidence: a.evidence,
      usage: outcome.usage,
      batch: a.batch,
      created_at: new Date(nowMs).toISOString(),
    });
    if (settled && windowClosed(a.row, nowMs)) {
      forgetRun(a.row.task_id);
      return;
    }
    // A run at its cap is kept, unlooked at, until its window closes: dropped now, the next pass would add it again.
    const capped = answeredCount(a.row.task_id) >= MAX_READINGS_PER_RUN;
    closeAttempt(a.row.task_id, {
      settledIdentity: settled ? a.identity : null,
      failures: settled ? 0 : failures,
      nextIso: !settled ? new Date(nowMs + (failures >= MAX_FAILURES - 1 ? LAST_RETRY_MS : RETRY_MS)).toISOString()
        : capped ? windowEndIso(a.row)
          : nextCheckIso(a.row, nowMs),
    });
  });
  tally[status] += 1;
}

function attemptOf(row: QueueRow): Attempt | null {
  if (!row.pending_identity || !row.pending_pack || !row.pending_names || !row.pending_rule_state || !row.pending_model) return null;
  return {
    row, identity: row.pending_identity, pack: row.pending_pack, names: row.pending_names, evidence: row.pending_evidence ?? null,
    ruleState: row.pending_rule_state as RuleState, model: row.pending_model, batch: true,
  };
}

const lost = (error: string): Exclude<ProviderOutcome, { status: 'credentials' }> =>
  ({ status: 'failed', error, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, servedBy: null });

/** Collect the batches sent on earlier passes. Returns an error text when the key was refused. */
async function collectBatches(provider: ReadingProvider, settings: RunReadingsSettings, nowMs: number, tally: PassResult): Promise<string | null> {
  for (const batchId of pendingBatchIds()) {
    const rows = runsOfBatch(batchId);
    const state = await provider.collectBatch(batchId);
    if (state.state === 'credentials') return state.error;
    const submittedMs = Math.min(...rows.map((r) => (r.submitted_at ? Date.parse(r.submitted_at) : nowMs)));
    const overdue = nowMs - submittedMs > BATCH_GIVE_UP_MS;
    if ((state.state === 'running' || state.state === 'unreachable') && !overdue) continue;
    for (const row of rows) {
      const attempt = attemptOf(row);
      if (!attempt) {
        closeAttempt(row.task_id, { settledIdentity: null, failures: row.failures, nextIso: new Date(nowMs).toISOString() });
        continue;
      }
      const outcome = state.state === 'ended' ? state.outcomes.get(row.task_id) : undefined;
      if (outcome?.status === 'credentials') return outcome.error;
      try {
        record(attempt, outcome ?? lost(state.state === 'lost' ? state.error : state.state === 'ended' ? 'the batch held no answer for this run' : 'the batch was never answered'), settings, nowMs, tally);
      } catch (err) {
        // One run's row must not hold the others back. It keeps its batch and is collected again.
        tally.error = RUN_ERROR;
        console.error(`[readings] Could not store the reading of run ${row.task_id}:`, err instanceof Error ? err.message : err);
      }
    }
  }
  return null;
}

const RUN_ERROR = 'A run could not be processed (see the backend log)';

/** Hourly: readings past the retention. Done whether readings are on or off, so switching them off does not keep the stored packs for ever. */
function housekeeping(nowMs: number): void {
  const lastPrune = Date.parse(getMeta('last_prune_at') ?? '');
  if (Number.isFinite(lastPrune) && nowMs - lastPrune < PRUNE_EVERY_MS) return;
  pruneReadings(new Date(nowMs - READING_RETENTION_DAYS * DAY_MS).toISOString());
  setMeta('last_prune_at', new Date(nowMs).toISOString());
}

/**
 * The time before which no run is read. From the settings when the card
 * switched readings on; otherwise (an install set up through the environment)
 * the first pass that found them on, remembered until a pass finds them off.
 */
function readSince(settings: RunReadingsSettings, nowMs: number): number {
  let onSince = getMeta('on_since');
  if (!onSince) {
    onSince = new Date(nowMs).toISOString();
    setMeta('on_since', onSince);
  }
  const enabledMs = settings.enabled_at ? Date.parse(settings.enabled_at) : NaN;
  return Number.isFinite(enabledMs) ? enabledMs : Date.parse(onSince);
}

async function inParallel<T>(items: T[], limit: number, work: (item: T) => Promise<boolean>): Promise<void> {
  let next = 0;
  let stop = false;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!stop && next < items.length) {
      const item = items[next++];
      if (!(await work(item))) stop = true;
    }
  }));
}

async function onePass(deps: PassDeps): Promise<PassResult> {
  const now = deps.now ?? Date.now;
  const tally = emptyResult();
  const startMs = now();
  const settings = (deps.settings ?? (() => new IntegrationsSettingsService().getRunReadingsSettings()))();
  housekeeping(startMs);
  if (!settings?.enabled || !settings.configured || !settings.api_key) {
    if (getMeta('on_since')) setMeta('on_since', '');
    return { ...tally, skipped: 'off' };
  }
  const sinceMs = readSince(settings, startMs);
  const provider = await (deps.provider ?? providerFor)(settings);
  const sources = deps.sources ?? liveSources;

  // 1. Answers to what earlier passes sent.
  const refused = await collectBatches(provider, settings, startMs, tally);
  if (refused) return { ...tally, skipped: 'stopped', error: refused };

  // 2. Runs that finished since the last pass. Never one from before readings were switched on.
  const fromMs = Math.max(startMs - READING_WINDOW_MS + FIRST_RECHECK_MS, sinceMs);
  tally.enqueued = enqueueFinishedRuns(fromMs, startMs - FIRST_READING_DELAY_MS, new Date(startMs).toISOString(), ENQUEUE_PER_PASS);

  // 3. Look at the runs that are due, and keep those whose evidence is new.
  const dayAgo = new Date(startMs - DAY_MS).toISOString();
  let budget = Math.max(0, settings.daily_limit - askedSince(dayAgo));
  const toSend: Attempt[] = [];
  const lookingSince = performance.now();
  for (const row of dueRuns(new Date(startMs).toISOString(), LOOKS_PER_PASS)) {
    if (performance.now() - lookingSince > LOOK_BUDGET_MS) break;
    if (!settings.batch && toSend.length >= DIRECT_SENDS_PER_PASS) break;
    try {
      // Watched since before readings were switched off and on again: no longer a run to read.
      if (Date.parse(row.finished_at) < sinceMs) { forgetRun(row.task_id); continue; }
      const task = loadRunTask(row.task_id);
      if (!task) { forgetRun(row.task_id); continue; }
      const closed = windowClosed(row, startMs);
      // A run that is not to be looked at again is kept until its window closes: dropped now, the next pass would add it again.
      const later = (iso: string) => { if (closed) forgetRun(row.task_id); else postpone(row.task_id, iso); };
      // Its output already removed by the retention (never a second reading on less), or at its cap.
      if (task.result?.compacted_at || answeredCount(row.task_id) >= MAX_READINGS_PER_RUN) { later(windowEndIso(row)); continue; }
      const collected = await collectReadingInput(task, sources);
      if (!collected.ok && collected.reason === 'evidence_unavailable') {
        // The store is down for every run alike: stop looking, and come back to all of them.
        tally.error = 'The evidence store did not answer';
        break;
      }
      tally.looked += 1;
      if (collected.ok && collected.input.edrStatus === 'ok' && task.status === 'completed' && task.es_ingested !== 1
        && Object.keys(collected.input.edrDocs).length === 0) {
        // The result is not in the evidence store yet (its ingestion is still being retried): the EDR's
        // side of the run cannot be read, so this would be a reading on part of the evidence.
        later(new Date(startMs + RETRY_MS).toISOString());
        continue;
      }
      const built = collected.ok ? buildEvidencePack(collected.input) : null;
      if (!built) {
        // Not a run a reading weighs. Kept until its window closes, so the next pass does not add it again.
        later(windowEndIso(row));
        continue;
      }
      const identity = readingIdentity(settings.model, built.pack);
      if (identity === row.settled_identity) {
        tally.unchanged += 1;
        if (closed) forgetRun(row.task_id);
        else scheduleNextCheck(row.task_id, nextCheckIso(row, startMs));
        continue;
      }
      if (budget <= 0) {
        tally.deferred += 1;
        later(new Date(startMs + RETRY_MS).toISOString());
        continue;
      }
      budget -= 1;
      toSend.push({
        row, identity, pack: JSON.stringify(built.pack), names: JSON.stringify(built.names),
        evidence: collected.ok ? shownWith(collected.input) : null,
        ruleState: built.pack.rule.state, model: settings.model,
        batch: settings.batch && BATCH_ID_PATTERN.test(row.task_id),
      });
    } catch (err) {
      // One run's row must not hold the others back: it is looked at again later.
      tally.error = RUN_ERROR;
      console.error(`[readings] Could not look at run ${row.task_id}:`, err instanceof Error ? err.message : err);
      try { postpone(row.task_id, new Date(startMs + RETRY_MS).toISOString()); } catch { /* the next pass meets it again */ }
    }
  }

  // 4. Ask. In a batch the answers come on a later pass.
  const batched = toSend.filter((a) => a.batch);
  if (batched.length > 0) {
    const sent = await provider.submitBatch(batched.map((a) => ({ id: a.row.task_id, pack: JSON.parse(a.pack) as EvidencePack })));
    if (sent.ok) {
      const sends: PendingSend[] = batched.map((a) => ({ task_id: a.row.task_id, identity: a.identity, pack: a.pack, names: a.names, evidence: a.evidence, rule_state: a.ruleState, model: a.model }));
      markSubmitted(sent.batchId, sends, new Date(now()).toISOString());
      tally.submitted = batched.length;
    } else if (sent.credentials) {
      return { ...tally, skipped: 'stopped', error: sent.error };
    } else {
      // Nothing was sent. Each run has a failed attempt all the same, so a batch the provider keeps
      // refusing is given up after MAX_FAILURES like any other request, not sent again for ever.
      tally.error = `The batch could not be sent: ${sent.error}`;
      for (const a of batched) record(a, lost(`the batch could not be sent: ${sent.error}`), settings, startMs, tally);
    }
  }
  let keyRefused: string | null = null;
  await inParallel(toSend.filter((a) => !a.batch), DIRECT_CONCURRENCY, async (a) => {
    const outcome = await provider.read(JSON.parse(a.pack) as EvidencePack);
    if (outcome.status === 'credentials') { keyRefused = outcome.error; return false; }
    try {
      record(a, outcome, settings, now(), tally);
    } catch (err) {
      tally.error = RUN_ERROR;
      console.error(`[readings] Could not store the reading of run ${a.row.task_id}:`, err instanceof Error ? err.message : err);
    }
    return true;
  });
  if (keyRefused) return { ...tally, skipped: 'stopped', error: keyRefused };
  return tally;
}

let running: Promise<PassResult> | null = null;

/**
 * One pass, never two at a time, and never a throw: a pass that breaks is a
 * line in the log and an error on the Settings card. Runs in the process that
 * runs the background jobs only.
 */
export function runReadingsPass(deps: PassDeps = {}): Promise<PassResult> {
  if (running) return running;
  running = (async () => {
    let result: PassResult;
    try {
      result = await onePass(deps);
    } catch (err) {
      console.error('[readings] Pass failed:', err instanceof Error ? err.message : err);
      result = { ...emptyResult(), skipped: 'stopped', error: 'The pass stopped on an error (see the backend log)' };
    }
    if (result.skipped !== 'off') {
      try {
        const at = new Date((deps.now ?? Date.now)()).toISOString();
        setMeta('last_pass', JSON.stringify({ at, ...result }));
      } catch { /* the pass's own record is not worth failing for */ }
    }
    return result;
  })().finally(() => { running = null; });
  return running;
}

export interface LastPass extends PassResult { at: string }

export function lastPass(): LastPass | null {
  try {
    const raw = getMeta('last_pass');
    return raw ? (JSON.parse(raw) as LastPass) : null;
  } catch {
    return null;
  }
}
