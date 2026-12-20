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
//                               once at each write, and clear fields no
//                               override in effect accounts for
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
import { getSourceField } from '../reports/stageOutcome.js';
import { confirmationAvailable } from './config.js';
import {
  CLEARED, CONFIRMED_FIELD_MAPPINGS, CONFIRMED_ID_FIELD, projectOverride, withConfirmation, withoutConfirmation,
} from './confirmedFields.js';
import type { ConfirmedValues, RunDoc } from './confirmedFields.js';
import {
  activeOverrideOf, markProjectionVerified, overrideById, overridesInEffect, overridesToProject, overridesToVerify, setProjectionState,
} from './store.js';
import type { OverrideRow, ProjectionState } from './store.js';
import type { RuleState } from './types.js';

const ID_FIELD = `f0rtika.${CONFIRMED_ID_FIELD}`;
const TIMEOUT_MS = 10_000;
/** How long after a write the documents are looked at again: an ingestion that raced it has landed by then. */
export const VERIFY_AFTER_MS = 10 * 60 * 1000;
const PASS_LIMIT = 50;
/** Distinct override ids the sweep reads in one pass. */
const SWEEP_IDS = 1000;

const ruleState = (state: string): RuleState =>
  (state === 'protected' || state === 'prevented' || state === 'detected' || state === 'unprotected' ? state : 'none');

/** The run's documents the override was confirmed on, as stored on its row. */
export function storedDocs(row: Pick<OverrideRow, 'projection_docs'>): RunDoc[] | null {
  try {
    const parsed: unknown = JSON.parse(row.projection_docs ?? 'null');
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const docs: RunDoc[] = [];
    for (const d of parsed as Array<Record<string, unknown>>) {
      if (!d || typeof d.id !== 'string' || !(d.controlId === null || typeof d.controlId === 'string')) return null;
      if (!(d.exitCode === null || typeof d.exitCode === 'number')) return null;
      docs.push({ id: d.id, controlId: d.controlId, exitCode: d.exitCode });
    }
    return docs;
  } catch {
    return null;
  }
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
const NO_DOCUMENT = 'The run has no result in the analytics store, so there is nothing for a confirmation to change';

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
): { ok: true; docs: RunDoc[] } | { ok: false; why: string } {
  if (!task.result) return { ok: false, why: NO_DOCUMENT };
  const expected = resultDocsOf(task.id, task.payload?.test_uuid, task.result);
  const bare = new Map<string, Record<string, unknown>>();
  for (const doc of expected) {
    const source = run.sources.get(doc.id);
    if (!source) return { ok: false, why: NO_DOCUMENT };
    // An exit code rewritten in the store (an EDR launch block) is another result than the reading was given.
    if (exitOf(source) !== doc.exitCode) return { ok: false, why: 'The run\'s result in the analytics store is not the result the reading was given' };
    bare.set(doc.id, withoutConfirmation(source));
  }
  const judged = { id: task.id, status: task.status, category, result: task.result };
  const before = ruleState(judgeTask(judged, { status: 'ok', docs: bare }).state);
  if (before !== proposal.from) {
    return { ok: false, why: `The run reads as "${before}" now, not as "${proposal.from}" as when the reading was made. Look at its latest reading.` };
  }
  const plan = projectOverride({ id: 0, kind: proposal.kind, stage: proposal.stage, control_id: controlId }, expected);
  if (!plan.ok) return { ok: false, why: `This proposal cannot be confirmed: ${plan.why}` };
  const projected = new Map<string, Record<string, unknown>>();
  for (const [id, source] of bare) projected.set(id, withConfirmation(source, plan.writes.get(id) ?? CLEARED));
  const after = ruleState(judgeTask(judged, { status: 'ok', docs: projected }).state);
  if (after !== proposal.to) {
    return { ok: false, why: `Confirming this proposal would make the run read as "${after}", not as "${proposal.to}" as it proposes` };
  }
  return { ok: true, docs: expected };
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

interface Located { index: string; exitCode: number | null; overrideId: number | null }

/** Where each document is, with its exit code and the override it carries. */
async function locate(client: Client, pattern: string, ids: string[]): Promise<Map<string, Located>> {
  const found = new Map<string, Located>();
  const res = await client.search(
    {
      index: pattern,
      size: ids.length,
      query: { ids: { values: ids } },
      _source: ['event.ERROR', ID_FIELD],
      ignore_unavailable: true,
      allow_no_indices: true,
    },
    { requestTimeout: TIMEOUT_MS },
  );
  for (const hit of res.hits.hits) {
    if (!hit._id || !hit._index) continue;
    const source = (hit._source ?? {}) as Record<string, unknown>;
    const carried = getSourceField(source, ID_FIELD);
    found.set(hit._id, { index: hit._index, exitCode: exitOf(source), overrideId: typeof carried === 'number' ? carried : null });
  }
  return found;
}

/** Write fields on documents, each in its own index. Throws when any write failed. */
async function writeFields(client: Client, writes: Array<{ id: string; index: string; values: ConfirmedValues }>): Promise<void> {
  if (writes.length === 0) return;
  for (const index of new Set(writes.map((w) => w.index))) await ensureMapping(client, index);
  const operations = writes.flatMap((w) => [
    { update: { _index: w.index, _id: w.id, retry_on_conflict: 3 } },
    { doc: { f0rtika: w.values } },
  ]);
  const res = await client.bulk({ operations, refresh: 'wait_for' }, { requestTimeout: TIMEOUT_MS });
  if (res.errors) {
    const failed = res.items.filter((item) => item.update?.error).length;
    throw new Error(`${failed} of ${writes.length} result documents could not be updated`);
  }
}

/** Take an override's fields off every document that carries its id. Returns how many it cleared. */
async function clearById(client: Client, pattern: string, overrideId: number): Promise<number> {
  const res = await client.search(
    {
      index: pattern,
      size: 10_000,
      query: { term: { [ID_FIELD]: overrideId } },
      _source: false,
      ignore_unavailable: true,
      allow_no_indices: true,
    },
    { requestTimeout: TIMEOUT_MS },
  );
  const writes = res.hits.hits.flatMap((hit) => (hit._id && hit._index ? [{ id: hit._id, index: hit._index, values: CLEARED }] : []));
  await writeFields(client, writes);
  return writes.length;
}

const nowIso = () => new Date().toISOString();

function markStale(row: OverrideRow, why: string): ProjectionState {
  if (setProjectionState(row.id, 'stale', ['pending', 'applied'], nowIso())) {
    console.warn(`[Run readings] Override ${row.id} for task ${row.task_id} is not in effect: ${why}`);
  }
  return 'stale';
}

/**
 * Write a confirmed override's fields on its run's documents. Only on the
 * result it was confirmed on: documents that are gone, or whose exit codes
 * are no longer the ones confirmed, make the override `stale`. Returns the
 * state the override is left in; throws when Elasticsearch could not be
 * written, and the override then stays `pending` for the next pass.
 */
export async function applyProjection(id: number): Promise<ProjectionState | null> {
  const row = overrideById(id);
  if (!row) return null;
  if (row.revoked_at || row.projection_state !== 'pending') return row.projection_state;
  if (!confirmationAvailable()) return row.projection_state;
  const store = es();
  if (!store) throw new Error('Elasticsearch is not configured');

  const docs = storedDocs(row);
  const plan = docs ? projectOverride(row, docs) : null;
  if (!docs || !plan) return markStale(row, 'the documents it was confirmed on cannot be read back');
  if (!plan.ok) return markStale(row, plan.why);
  const located = await locate(store.client, store.pattern, docs.map((d) => d.id));
  const unchanged = docs.every((d) => located.get(d.id)?.exitCode === d.exitCode && located.has(d.id));
  if (!unchanged) return markStale(row, 'the run\'s result is no longer the one it was confirmed on');

  await writeFields(store.client, docs.map((d) => ({ id: d.id, index: located.get(d.id)!.index, values: plan.writes.get(d.id) ?? CLEARED })));
  if (setProjectionState(row.id, 'applied', ['pending'], nowIso())) return 'applied';
  // Revoked (or found stale) while the write was on its way: the fields must not stay.
  await clearById(store.client, store.pattern, row.id);
  return overrideById(id)?.projection_state ?? null;
}

/**
 * Take a revoked override's fields off its run's documents. Works whatever is
 * switched off. Throws when Elasticsearch could not be written, and the
 * override then stays `removing` for the next pass.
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
  if (!confirmationAvailable()) return NOTHING;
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

/** Look once more at an override written or cleared a while ago: an ingestion that raced the write has landed by now. */
async function verify(store: { client: Client; pattern: string }, row: OverrideRow, result: ReconcileResult): Promise<void> {
  if (row.projection_state === 'removed') {
    result.swept += await clearById(store.client, store.pattern, row.id);
    markProjectionVerified(row.id, nowIso());
    return;
  }
  const docs = storedDocs(row) ?? [];
  const located = await locate(store.client, store.pattern, docs.map((d) => d.id));
  const whole = docs.length > 0 && docs.every((d) => located.get(d.id)?.overrideId === row.id && located.get(d.id)?.exitCode === d.exitCode);
  if (whole) {
    markProjectionVerified(row.id, nowIso());
    return;
  }
  // Written over since. Through the same door as the first write, which decides between writing again and stale.
  if (setProjectionState(row.id, 'pending', ['applied'], nowIso())) {
    const state = await applyProjection(row.id);
    if (state === 'applied') result.rewritten += 1;
    if (state === 'stale') result.stale += 1;
  }
}

/** Clear the fields of every override id found on a document that no override in effect accounts for. */
async function sweep(store: { client: Client; pattern: string }, result: ReconcileResult): Promise<void> {
  const res = await store.client.search(
    {
      index: store.pattern,
      size: 0,
      query: { exists: { field: ID_FIELD } },
      aggs: { ids: { terms: { field: ID_FIELD, size: SWEEP_IDS } } },
      ignore_unavailable: true,
      allow_no_indices: true,
    },
    { requestTimeout: TIMEOUT_MS },
  );
  const buckets = ((res.aggregations?.ids as { buckets?: Array<{ key: unknown }> } | undefined)?.buckets ?? []);
  const ids = buckets.map((b) => Number(b.key)).filter((n) => Number.isSafeInteger(n));
  if (ids.length === 0) return;
  const inEffect = overridesInEffect(ids);
  for (const id of ids) {
    if (inEffect.has(id)) continue;
    const cleared = await clearById(store.client, store.pattern, id);
    if (cleared > 0) {
      result.swept += cleared;
      console.warn(`[Run readings] Cleared the confirmation fields of override ${id} from ${cleared} result documents: it is not in effect`);
    }
  }
}

let running = false;

/**
 * One pass over the overrides' standing on their documents. Never throws; one
 * override that fails is logged and tried again next pass. A revocation is
 * always finished, whatever is switched off; writing, looking back and the
 * sweep happen only while confirming is available, so an install with
 * confirming off and no override asks Elasticsearch nothing.
 */
export async function reconcileOverrideProjections(now: Date = new Date()): Promise<ReconcileResult> {
  const result: ReconcileResult = { applied: 0, removed: 0, stale: 0, rewritten: 0, swept: 0, failed: 0 };
  if (running) return result;
  running = true;
  try {
    const available = confirmationAvailable();
    const due = overridesToProject(PASS_LIMIT).filter((row) => row.projection_state === 'removing' || available);
    const toVerify = available ? overridesToVerify(new Date(now.getTime() - VERIFY_AFTER_MS).toISOString(), PASS_LIMIT) : [];
    if (due.length === 0 && !available) return result;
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
