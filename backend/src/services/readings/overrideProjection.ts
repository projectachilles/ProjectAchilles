// A confirmed override on its run's result documents: written, kept, taken off.
//
// The override itself is a row in SQLite (store.ts). The verdict rules and the
// score read Elasticsearch, so the override reaches them as fields on the
// run's result documents (confirmedFields.ts decides which). This module does
// the reading and writing:
//
//   liveCheck                   before a confirmation: the run's documents are
//                               the run's result, the rules alone give the
//                               verdict the proposal starts from, and with the
//                               fields they give the verdict it proposes
//   applyProjection             write the fields
//   clearProjection             take them off (a revocation)
//   confirmedFieldsAtIngestion  put them back when the run's result is
//                               ingested again, and only on the same result
//   reconcileOverrideProjections  finish what a failed write left, look back
//                               at each write, and clear fields no override
//                               in effect accounts for
//
// Two rules hold throughout. An override is in effect only on the result it
// was confirmed on (the same documents with the same exit codes): on any
// other, it is on record and `stale`. And every doubt ends with no fields: a
// run then reads as the rules alone read it.

import type { Client } from '@elastic/elasticsearch';
import type { Task } from '../../types/agent.js';
import { resultDocsOf } from '../agent/resultDocs.js';
import { SettingsService } from '../analytics/settings.js';
import { getSharedEsClient } from '../analytics/sharedClient.js';
import { judgeTask } from '../notices/finishedFindings.js';
import { fetchEdrDocs } from '../outcomes/edr.js';
import { EVIDENCE_FIELDS, EVIDENCE_SINCE_READING, NO_EVIDENCE_LIST, evidenceOn, notShown, parseEvidenceShown } from './evidenceShown.js';
import { getSourceField } from '../reports/stageOutcome.js';
import { overridesHonoured } from './config.js';
import {
  CLEARED, CONFIRMED_FIELD_MAPPINGS, CONFIRMED_FLAG_FIELDS, CONFIRMED_ID_FIELD, projectOverride, withConfirmation, withoutConfirmation,
} from './confirmedFields.js';
import type { ConfirmedValues, RunDoc } from './confirmedFields.js';
import {
  activeOverrideOf, deferProjection, markProjectionVerified, overrideById, overrideStanding, overridesToProject, overridesToVerify, setProjectionState,
} from './store.js';
import type { OverrideRow, ProjectionState } from './store.js';
import type { RuleState } from './types.js';

const ID_FIELD = `f0rtika.${CONFIRMED_ID_FIELD}`;
const TIMEOUT_MS = 10_000;
/** How long after a write the documents are looked at again: an ingestion that raced it has landed by then. */
export const VERIFY_AFTER_MS = 10 * 60 * 1000;
/** How long after a look a written override's documents are looked at again. */
export const VERIFY_AGAIN_MS = 6 * 60 * 60 * 1000;
/**
 * A lowering is looked at again this often for its first days: it sets the
 * evidence the person was shown aside, and the enrichment passes go on adding
 * evidence to a run for 72 hours.
 */
export const VERIFY_LOWERING_AGAIN_MS = 30 * 60 * 1000;
export const VERIFY_LOWERING_FOR_MS = 4 * 24 * 60 * 60 * 1000;
const PASS_LIMIT = 50;
/** Distinct override ids the sweep reads in one page, and pages in one pass: it goes on from there on the next. */
const SWEEP_IDS = 1000;
const SWEEP_PAGES = 5;

const ruleState = (state: string): RuleState =>
  (state === 'protected' || state === 'prevented' || state === 'detected' || state === 'unprotected' ? state : 'none');

/**
 * A document an override was confirmed on. For a lowering it also keeps what
 * the EDRs had reported on the document then (`evidenceOn`): that evidence is
 * what the person set aside, and no other.
 */
export interface ConfirmedDoc extends RunDoc { evidence?: string[] }

/** The run's documents the override was confirmed on, as stored on its row. */
export function storedDocs(row: Pick<OverrideRow, 'projection_docs'>): ConfirmedDoc[] | null {
  try {
    const parsed: unknown = JSON.parse(row.projection_docs ?? 'null');
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const docs: ConfirmedDoc[] = [];
    for (const d of parsed as Array<Record<string, unknown>>) {
      if (!d || typeof d.id !== 'string' || !(d.controlId === null || typeof d.controlId === 'string')) return null;
      if (!(d.exitCode === null || typeof d.exitCode === 'number')) return null;
      if (!(d.evidence === undefined || (Array.isArray(d.evidence) && d.evidence.every((e) => typeof e === 'string')))) return null;
      docs.push({ id: d.id, controlId: d.controlId, exitCode: d.exitCode, ...(d.evidence ? { evidence: d.evidence as string[] } : {}) });
    }
    return docs;
  } catch {
    return null;
  }
}

const GROWN = 'an EDR reported evidence on the run that was not there when the reading was made';

/**
 * Whether a lowering no longer covers its run: a document now carries evidence
 * the person was not shown, or the row does not say what they were shown.
 * Less evidence than then is no change (a result ingested again loses its
 * flags until the next enrichment pass puts them back). Never true for an
 * override that adds evidence.
 */
function evidenceGrew(row: Pick<OverrideRow, 'kind'>, docs: readonly ConfirmedDoc[], located: ReadonlyMap<string, Located>): boolean {
  if (row.kind !== 'weaker') return false;
  return docs.some((d) => !d.evidence || (located.get(d.id)?.evidence ?? []).some((e) => !d.evidence!.includes(e)));
}

const sorted = (docs: readonly RunDoc[]): RunDoc[] => [...docs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** True when two lists name the same documents with the same exit codes. */
export function sameDocs(a: readonly RunDoc[], b: readonly RunDoc[]): boolean {
  if (a.length !== b.length) return false;
  const x = sorted(a);
  const y = sorted(b);
  return x.every((d, i) => d.id === y[i].id && d.controlId === y[i].controlId && d.exitCode === y[i].exitCode);
}

function es(): { client: Client; pattern: string } | null {
  const svc = new SettingsService();
  if (!svc.isConfigured()) return null;
  const settings = svc.getSettings();
  return { client: getSharedEsClient(settings), pattern: settings.indexPattern };
}

// ─── Before a confirmation ────────────────────────────────────────

export interface LiveRun {
  /** The run's result documents by id, as read. */
  sources: Map<string, Record<string, unknown>>;
}

const UNREADABLE = 'The run\'s results could not be read from the analytics store, so the proposal cannot be confirmed now. Try again later.';
export const NO_DOCUMENT = 'The run has no result in the analytics store, so there is nothing for a confirmation to change';

/**
 * The run's result documents, for `liveCheck`. This is the one wait of a
 * confirmation that reads the run; what it returns is compared with the
 * run's own result under the write lock, so a result that changed after the
 * read is seen there.
 */
export async function readLiveRun(task: Task): Promise<{ ok: true; run: LiveRun } | { ok: false; why: string }> {
  if (!task.result) return { ok: false, why: NO_DOCUMENT };
  const ids = resultDocsOf(task.id, task.payload?.test_uuid, task.result).map((d) => d.id);
  const read = await fetchEdrDocs(ids, [ID_FIELD]);
  if (read.status !== 'ok') return { ok: false, why: UNREADABLE };
  return { ok: true, run: { sources: read.docs } };
}

const exitOf = (source: Record<string, unknown>): number | null => {
  const code = getSourceField(source, 'event.ERROR');
  return typeof code === 'number' && Number.isFinite(code) ? code : null;
};

/**
 * The verdict the rules alone give the run now, on its result documents with
 * every confirmation taken off, once every document of the run's result is
 * there with the result's own exit code. What a change by hand starts from,
 * and what a confirmation must start from. Pure.
 */
export function liveVerdict(
  task: Task,
  category: string | null,
  run: LiveRun,
  manual = false,
): {
  ok: true;
  before: RuleState;
  /** The rules' own reason for that verdict ('' when they give none). */
  reason: string;
  expected: RunDoc[];
  bare: Map<string, Record<string, unknown>>;
  judged: { id: string; status: Task['status']; category: string | null; result: NonNullable<Task['result']> };
} | { ok: false; why: string } {
  if (!task.result) return { ok: false, why: NO_DOCUMENT };
  const expected = resultDocsOf(task.id, task.payload?.test_uuid, task.result);
  const bare = new Map<string, Record<string, unknown>>();
  for (const doc of expected) {
    const source = run.sources.get(doc.id);
    if (!source) return { ok: false, why: NO_DOCUMENT };
    // An exit code rewritten in the store (an EDR launch block) is another result than the run's own.
    if (exitOf(source) !== doc.exitCode) {
      return {
        ok: false,
        why: manual
          ? 'The run\'s result in the analytics store is not the run\'s own result, so its verdict cannot be changed by hand'
          : 'The run\'s result in the analytics store is not the result the reading was given',
      };
    }
    bare.set(doc.id, withoutConfirmation(source));
  }
  const judged = { id: task.id, status: task.status, category, result: task.result };
  const verdict = judgeTask(judged, { status: 'ok', docs: bare });
  return { ok: true, before: ruleState(verdict.state), reason: verdict.verdict?.reason ?? '', expected, bare, judged };
}

/**
 * Whether confirming the proposal does what it says, on the run as it is:
 * every document of the run's result is there with the result's own exit
 * code; the rules alone give the verdict the proposal starts from; and with
 * the override's fields on the documents the same rules give the verdict it
 * proposes. Pure: the caller read the documents and holds the write lock.
 */
export function liveCheck(
  task: Task,
  category: string | null,
  proposal: { kind: string; stage: number; from: RuleState; to: RuleState },
  controlId: string | null,
  run: LiveRun,
  /** The reading's own list of what the EDRs had reported (`run_readings.evidence`), or for a change by hand the list the person was shown. A lowering needs it. */
  shownEvidence: string | null = null,
  /** A person's change by hand: the refusals then speak of the change, not of a reading's proposal. */
  manual = false,
): { ok: true; docs: ConfirmedDoc[] } | { ok: false; why: string } {
  const now = liveVerdict(task, category, run, manual);
  if (!now.ok) return now;
  const { before, expected, bare, judged } = now;
  if (before !== proposal.from) {
    return {
      ok: false,
      why: manual
        ? `The run reads as "${before}" now, not as "${proposal.from}" as when you opened it. Open it again.`
        : `The run reads as "${before}" now, not as "${proposal.from}" as when the reading was made. Look at its latest reading.`,
    };
  }
  const plan = projectOverride({ id: 0, kind: proposal.kind, stage: proposal.stage, control_id: controlId, from_state: proposal.from, to_state: proposal.to }, expected);
  if (!plan.ok) return { ok: false, why: manual ? `This change cannot be made: ${plan.why}` : `This proposal cannot be confirmed: ${plan.why}` };
  const projected = new Map<string, Record<string, unknown>>();
  for (const [id, source] of bare) projected.set(id, withConfirmation(source, plan.writes.get(id) ?? CLEARED));
  const after = ruleState(judgeTask(judged, { status: 'ok', docs: projected }).state);
  if (after !== proposal.to) {
    return {
      ok: false,
      why: manual
        ? `This change would make the run read as "${after}", not as "${proposal.to}"`
        : `Confirming this proposal would make the run read as "${after}", not as "${proposal.to}" as it proposes`,
    };
  }
  if (proposal.kind !== 'weaker') return { ok: true, docs: expected };
  // A lowering covers the evidence the reading was made on, and no other: what the person was shown.
  const shown = parseEvidenceShown(shownEvidence);
  if (!shown) return { ok: false, why: NO_EVIDENCE_LIST };
  if (expected.some((d) => notShown(shown, d.id, run.sources.get(d.id) ?? {}).length > 0)) return { ok: false, why: EVIDENCE_SINCE_READING };
  return { ok: true, docs: expected.map((d) => ({ ...d, evidence: shown.get(d.id) ?? [] })) };
}

// ─── Writing and clearing ─────────────────────────────────────────

const mappedIndices = new Set<string>();

/** The fields' canonical mapping on an index, before the first write there. Best effort: unmapped, Elasticsearch maps them the same way. */
async function ensureMapping(client: Client, index: string): Promise<void> {
  if (mappedIndices.has(index)) return;
  try {
    await client.indices.putMapping({ index, properties: { f0rtika: { properties: CONFIRMED_FIELD_MAPPINGS } } });
    mappedIndices.add(index);
  } catch (err) {
    console.warn(`[Run readings] Could not map the confirmation fields on ${index}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface Answer { _shards?: { total?: number; failed?: number }; timed_out?: boolean }

/**
 * Hold a search answer to being the whole answer. Elasticsearch answers 200
 * with what the shards it reached had: a shard that did not answer would read
 * here as documents that are gone (the override stale for good) or as nothing
 * left to clear (the fields staying on). Returns false when no index answered
 * at all.
 */
function wholeAnswer(res: Answer, what: string): boolean {
  if (res.timed_out || (res._shards?.failed ?? 0) > 0) throw new Error(`the analytics store gave only part of its answer (${what})`);
  return (res._shards?.total ?? 1) > 0;
}

/** A document as it was read: a later write names this, and does nothing when the document was written since. */
interface Seen { seqNo: number; primaryTerm: number }
const seenOf = (hit: { _seq_no?: number; _primary_term?: number }): Seen | undefined =>
  (typeof hit._seq_no === 'number' && typeof hit._primary_term === 'number' ? { seqNo: hit._seq_no, primaryTerm: hit._primary_term } : undefined);

interface Located { index: string; exitCode: number | null; overrideId: number | null; evidence: string[] }

/** Where each document is, with its exit code, the override it carries and what the EDRs report on it. */
async function locate(client: Client, pattern: string, ids: string[]): Promise<Map<string, Located>> {
  const found = new Map<string, Located>();
  const res = await client.search(
    {
      index: pattern,
      size: ids.length,
      query: { ids: { values: ids } },
      _source: ['event.ERROR', ID_FIELD, ...EVIDENCE_FIELDS],
      ignore_unavailable: true,
      allow_no_indices: true,
    },
    { requestTimeout: TIMEOUT_MS },
  );
  if (!wholeAnswer(res, 'reading the run\'s documents')) throw new Error('the analytics store has no result index to read');
  for (const hit of res.hits.hits) {
    if (!hit._id || !hit._index) continue;
    const source = (hit._source ?? {}) as Record<string, unknown>;
    const carried = getSourceField(source, ID_FIELD);
    found.set(hit._id, { index: hit._index, exitCode: exitOf(source), overrideId: typeof carried === 'number' ? carried : null, evidence: evidenceOn(source) });
  }
  return found;
}

interface FieldWrite { id: string; index: string; values: ConfirmedValues; seen?: Seen }

/**
 * Write fields on documents, each in its own index. A write with `seen` is
 * made only when the document is still as it was read. Throws when any write
 * failed, a document written since included: the caller's row keeps its state
 * and the next pass reads again.
 */
async function writeFields(client: Client, writes: FieldWrite[]): Promise<void> {
  if (writes.length === 0) return;
  for (const index of new Set(writes.map((w) => w.index))) await ensureMapping(client, index);
  const operations = writes.flatMap((w) => [
    { update: { _index: w.index, _id: w.id, ...(w.seen ? { if_seq_no: w.seen.seqNo, if_primary_term: w.seen.primaryTerm } : { retry_on_conflict: 3 }) } },
    { doc: { f0rtika: w.values } },
  ]);
  const res = await client.bulk({ operations, refresh: 'wait_for' }, { requestTimeout: TIMEOUT_MS });
  if (res.errors) {
    const failed = res.items.filter((item) => item.update?.error).length;
    throw new Error(`${failed} of ${writes.length} result documents could not be updated`);
  }
}

/** Take the confirmation fields off the documents a query finds, each only while it is still as the search read it. */
async function clearWhere(client: Client, pattern: string, query: Record<string, unknown>, what: string, keep?: ReadonlySet<string>): Promise<number> {
  const res = await client.search(
    {
      index: pattern,
      size: 10_000,
      query,
      _source: false,
      seq_no_primary_term: true,
      ignore_unavailable: true,
      allow_no_indices: true,
    },
    { requestTimeout: TIMEOUT_MS },
  );
  if (!wholeAnswer(res, what)) throw new Error('the analytics store has no result index to read');
  const writes: FieldWrite[] = res.hits.hits.flatMap((hit) =>
    (hit._id && hit._index && !keep?.has(hit._id) ? [{ id: hit._id, index: hit._index, values: CLEARED, seen: seenOf(hit) }] : []));
  await writeFields(client, writes);
  return writes.length;
}

/**
 * Take an override's fields off the documents that carry its id (all of them,
 * or all but `keep`). A document that was written between the look and the
 * write is left as it is and the call throws: it may carry another override's
 * fields by now. Returns how many it cleared.
 */
const clearById = (client: Client, pattern: string, overrideId: number, keep?: ReadonlySet<string>): Promise<number> =>
  clearWhere(client, pattern, { term: { [ID_FIELD]: overrideId } }, 'finding an override\'s documents', keep);

const nowIso = () => new Date().toISOString();

/** Mark an override stale. Returns the state the row is in afterwards: another state when it had left `pending`/`applied` meanwhile. */
function markStale(row: OverrideRow, why: string): ProjectionState | null {
  if (setProjectionState(row.id, 'stale', ['pending', 'applied'], nowIso())) {
    console.warn(`[Run readings] Override ${row.id} for task ${row.task_id} is not in effect: ${why}`);
    return 'stale';
  }
  return overrideById(row.id)?.projection_state ?? null;
}

/**
 * Write a confirmed override's fields on its run's documents. Only on the
 * result it was confirmed on: documents that are gone, or whose exit codes
 * are no longer the ones confirmed, make the override `stale`. Returns the
 * state the override is left in. Throws when Elasticsearch could not be read
 * in full or written: the override then keeps the state it had (`pending`, or
 * `removing` when it was revoked meanwhile) and the next pass goes on.
 */
export async function applyProjection(id: number): Promise<ProjectionState | null> {
  const row = overrideById(id);
  if (!row) return null;
  if (row.revoked_at || row.projection_state !== 'pending') return row.projection_state;
  if (!overridesHonoured()) return row.projection_state;
  const store = es();
  if (!store) throw new Error('Elasticsearch is not configured');

  const docs = storedDocs(row);
  const plan = docs ? projectOverride(row, docs) : null;
  if (!docs || !plan) return markStale(row, 'the documents it was confirmed on cannot be read back');
  if (!plan.ok) return markStale(row, plan.why);
  const located = await locate(store.client, store.pattern, docs.map((d) => d.id));
  const unchanged = docs.every((d) => located.get(d.id)?.exitCode === d.exitCode && located.has(d.id));
  if (!unchanged) return markStale(row, 'the run\'s result is no longer the one it was confirmed on');
  if (evidenceGrew(row, docs, located)) return markStale(row, GROWN);

  await writeFields(store.client, docs.map((d) => ({ id: d.id, index: located.get(d.id)!.index, values: plan.writes.get(d.id) ?? CLEARED })));
  if (setProjectionState(row.id, 'applied', ['pending'], nowIso())) return 'applied';
  const after = overrideById(id);
  // Another writer of this same override got there first (the route and the pass, a worker and the primary): the fields are that write's too.
  if (after && !after.revoked_at && (after.projection_state === 'applied' || after.projection_state === 'pending')) return after.projection_state;
  // Revoked, or found stale, while the write was on its way: the fields must not stay.
  await clearById(store.client, store.pattern, row.id);
  return overrideById(id)?.projection_state ?? null;
}

/**
 * Take a revoked override's fields off its run's documents. Works whatever is
 * switched off. Throws when Elasticsearch could not be read in full or
 * written, and the override then stays `removing` for the next pass.
 */
export async function clearProjection(id: number): Promise<ProjectionState | null> {
  const row = overrideById(id);
  if (!row) return null;
  if (row.projection_state !== 'removing') return row.projection_state;
  const store = es();
  if (!store) throw new Error('Elasticsearch is not configured');
  await clearById(store.client, store.pattern, row.id);
  setProjectionState(row.id, 'removed', ['removing'], nowIso());
  return 'removed';
}

// ─── At ingestion ─────────────────────────────────────────────────

const NOTHING: ReadonlyMap<string, Record<string, true | number>> = new Map();

/**
 * The fields to write with a run's result documents as they are ingested:
 * those of the run's override in effect, when the result being written is the
 * one it was confirmed on. Any other result makes the override `stale` and
 * gets no fields. Reads nothing while confirming is off, and never throws: an
 * ingestion is never failed or delayed for an override.
 */
export function confirmedFieldsAtIngestion(taskId: string, docs: readonly RunDoc[]): ReadonlyMap<string, Record<string, true | number>> {
  if (!overridesHonoured()) return NOTHING;
  try {
    const row = activeOverrideOf(taskId);
    if (!row || (row.projection_state !== 'pending' && row.projection_state !== 'applied')) return NOTHING;
    const confirmedOn = storedDocs(row);
    if (!confirmedOn || !sameDocs(confirmedOn, docs)) {
      markStale(row, 'a different result of the run was ingested');
      return NOTHING;
    }
    const plan = projectOverride(row, docs);
    if (!plan.ok) {
      markStale(row, plan.why);
      return NOTHING;
    }
    const out = new Map<string, Record<string, true | number>>();
    for (const [id, values] of plan.writes) {
      out.set(id, Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null)) as Record<string, true | number>);
    }
    return out;
  } catch (err) {
    console.warn(`[Run readings] Could not look up the override of task ${taskId} at ingestion; its fields are left off: ${err instanceof Error ? err.message : String(err)}`);
    return NOTHING;
  }
}

// ─── The pass ─────────────────────────────────────────────────────

export interface ReconcileResult { applied: number; removed: number; stale: number; rewritten: number; swept: number; failed: number }

type Store = { client: Client; pattern: string };

/**
 * Look at an override's documents again. The first look comes a while after
 * the write or the clearing (an ingestion that raced it has landed by then);
 * a written override is then looked at again from time to time, because
 * nothing else would notice fields that something took off, or a result
 * rewritten in place under them.
 */
async function verify(store: Store, row: OverrideRow, result: ReconcileResult): Promise<void> {
  if (row.projection_state === 'removed') {
    result.swept += await clearById(store.client, store.pattern, row.id);
    markProjectionVerified(row, nowIso());
    return;
  }
  const docs = storedDocs(row) ?? [];
  const located = await locate(store.client, store.pattern, docs.map((d) => d.id));
  if (evidenceGrew(row, docs, located)) {
    // The set-aside fields hide the new evidence too, so they come off here and now: the sweep pages through every
    // override on the documents and stops at the first clearing that fails, which could leave these on for passes.
    // The clearing comes first: when it fails the override is still to be looked at, and the next pass does this again.
    const cleared = await clearById(store.client, store.pattern, row.id);
    if (markStale(row, GROWN) === 'stale') {
      result.stale += 1;
      result.swept += cleared;
    }
    return;
  }
  const whole = docs.length > 0 && docs.every((d) => located.get(d.id)?.overrideId === row.id && located.get(d.id)?.exitCode === d.exitCode);
  if (whole) {
    markProjectionVerified(row, nowIso());
    return;
  }
  // Written over since. Through the same door as the first write, which decides between writing again and stale.
  if (setProjectionState(row.id, 'pending', ['applied'], nowIso())) {
    const state = await applyProjection(row.id);
    if (state === 'applied') {
      result.rewritten += 1;
      if (row.projection_verified_at) {
        console.warn(`[Run readings] Override ${row.id} for task ${row.task_id}: its fields were no longer on the run's result documents and were written again. If this repeats, something else that writes to the analytics store is taking them off (another console on the same store does).`);
      }
    }
    if (state === 'stale') result.stale += 1;
  }
}

/** Where the sweep reads on from: it goes through the override ids on documents in pages, over as many passes as that takes. */
let sweepAfter: Record<string, unknown> | undefined;

/** For tests: start the sweep from the first id again. */
export function resetSweep(): void {
  sweepAfter = undefined;
}

/**
 * Clear confirmation fields that no override in effect accounts for:
 *
 *   - an override id this database has a row for that is revoked or stale;
 *   - an override id this database has no row for. Its fields would count
 *     with nothing on record to show who confirmed it or to revoke: every
 *     doubt ends with no fields. (A second console on the same analytics store
 *     therefore clears this one's confirmations; the look-back writes them
 *     again and says so in the log. One store, one console.)
 *   - an id in effect, on a document that is not one the override was
 *     confirmed on (a database restored beside newer documents gives an old id
 *     to a new override);
 *   - confirmation flags on a document that names no override at all.
 */
async function sweep(store: Store, result: ReconcileResult): Promise<void> {
  for (let page = 0; page < SWEEP_PAGES; page += 1) {
    const res = await store.client.search(
      {
        index: store.pattern,
        size: 0,
        query: { exists: { field: ID_FIELD } },
        aggs: { ids: { composite: { size: SWEEP_IDS, sources: [{ id: { terms: { field: ID_FIELD } } }], ...(sweepAfter ? { after: sweepAfter } : {}) } } },
        ignore_unavailable: true,
        allow_no_indices: true,
      },
      { requestTimeout: TIMEOUT_MS },
    );
    if (!wholeAnswer(res, 'listing the overrides on documents')) {
      sweepAfter = undefined;
      return;
    }
    const agg = res.aggregations?.ids as { buckets?: Array<{ key?: { id?: unknown }; doc_count?: number }>; after_key?: Record<string, unknown> } | undefined;
    const buckets = (agg?.buckets ?? []).flatMap((b) => {
      const id = Number(b.key?.id);
      return Number.isSafeInteger(id) ? [{ id, count: b.doc_count ?? 0 }] : [];
    });
    const standing = overrideStanding(buckets.map((b) => b.id));
    for (const { id, count } of buckets) {
      const known = standing.get(id);
      let cleared = 0;
      let why = '';
      if (!known) {
        cleared = await clearById(store.client, store.pattern, id);
        why = 'this console has no record of that override';
      } else if (!known.inEffect) {
        cleared = await clearById(store.client, store.pattern, id);
        why = 'it is not in effect';
      } else {
        const own = new Set((storedDocs(known) ?? []).map((d) => d.id));
        if (count > own.size) cleared = await clearById(store.client, store.pattern, id, own);
        why = 'they are not documents it was confirmed on';
      }
      if (cleared > 0) {
        result.swept += cleared;
        console.warn(`[Run readings] Cleared the confirmation fields of override ${id} from ${cleared} result documents: ${why}`);
      }
    }
    sweepAfter = buckets.length === SWEEP_IDS ? agg?.after_key : undefined;
    if (!sweepAfter) break;
  }

  const unattributed = await clearWhere(
    store.client,
    store.pattern,
    { bool: { must_not: [{ exists: { field: ID_FIELD } }], should: CONFIRMED_FLAG_FIELDS.map((f) => ({ exists: { field: `f0rtika.${f}` } })), minimum_should_match: 1 } },
    'finding confirmation flags with no override',
  );
  if (unattributed > 0) {
    result.swept += unattributed;
    console.warn(`[Run readings] Cleared confirmation flags from ${unattributed} result documents that named no override`);
  }
}

let running = false;

/**
 * One pass over the overrides' standing on their documents. Never throws; one
 * override that fails is logged, sent to the back of its queue and tried again
 * next pass. Revocations have a queue of their own and are finished whatever
 * is switched off; writing, looking back and the sweep happen only while
 * confirming is available, so an install with confirming off and no
 * revocation waiting asks Elasticsearch nothing.
 */
export async function reconcileOverrideProjections(now: Date = new Date()): Promise<ReconcileResult> {
  const result: ReconcileResult = { applied: 0, removed: 0, stale: 0, rewritten: 0, swept: 0, failed: 0 };
  if (running) return result;
  running = true;
  try {
    const available = overridesHonoured();
    const due = [...overridesToProject('removing', PASS_LIMIT), ...(available ? overridesToProject('pending', PASS_LIMIT) : [])];
    if (due.length === 0 && !available) return result;
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const toVerify = available
      ? overridesToVerify(ago(VERIFY_AFTER_MS), ago(VERIFY_AGAIN_MS), PASS_LIMIT, { againBeforeIso: ago(VERIFY_LOWERING_AGAIN_MS), confirmedSinceIso: ago(VERIFY_LOWERING_FOR_MS) })
      : [];
    const store = es();
    if (!store) return result;

    for (const row of due) {
      try {
        const state = row.projection_state === 'removing' ? await clearProjection(row.id) : await applyProjection(row.id);
        if (state === 'applied') result.applied += 1;
        if (state === 'removed') result.removed += 1;
        if (state === 'stale') result.stale += 1;
      } catch (err) {
        result.failed += 1;
        deferProjection(row.id, nowIso());
        console.warn(`[Run readings] Override ${row.id}: its result documents could not be updated, will try again: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const row of toVerify) {
      try {
        await verify(store, row, result);
      } catch (err) {
        result.failed += 1;
        console.warn(`[Run readings] Override ${row.id}: its result documents could not be checked, will try again: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (available) {
      try {
        await sweep(store, result);
      } catch (err) {
        result.failed += 1;
        console.warn(`[Run readings] The check for leftover confirmation fields failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    result.failed += 1;
    console.warn(`[Run readings] The override pass failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    running = false;
  }
  return result;
}
