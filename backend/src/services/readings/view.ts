// What the console shows of a reading: the explanation, and nothing else.
//
// A stored reading also holds a proposal, `checkProposal`'s result, each
// stage's finding, the pack as sent and the table of real names. None of them
// leaves here. The view is built up from the fields below, never cut down from
// the row, so a field added to the row later stays hidden until someone adds
// it here on purpose.
//
// The text is the model's, and it can state what a proposal would: "the EDR
// stopped stage 2". Two facts decided in code go with it so that it is not
// taken for more: whether each cited alert is inside the run, and whether the
// console's own check supported what the reading concluded.
import { parseAnswer } from './answer.js';
import { MAX_READINGS_PER_RUN } from './config.js';
import { restoreNames } from './standIns.js';
import { latestReadingsWithStatus, taskOrgsOf, watchOf } from './store.js';
import type { ReadingRow } from './store.js';
import type { EvidencePack, ItemKind } from './types.js';

export interface CitedItem {
  /** `E3`: as the text cites it. */
  id: string;
  kind: ItemKind;
  title: string;
  /** An alert only: whether it is inside the run, as the console decided from its times. */
  in_run?: boolean;
  /** An alert only: the action on it was Achilles' own mitigation. */
  own_mitigation?: true;
}

export type RunReadingView =
  /** The model's explanation of the run. */
  | {
      state: 'read';
      text: string;
      cause_established: boolean;
      /** The reading concludes something the console's own check did not support. */
      unsupported: boolean;
      cited: CitedItem[];
      model: string;
      read_at: string;
    }
  /** The model declined to read this run's evidence. */
  | { state: 'refused'; model: string; read_at: string }
  /** No reading yet, and one is on its way. */
  | { state: 'waiting' };

/** `[E3]`, `[E3, E5]`, `(E3)`: every id a text cites, in the order it first cites them. */
export function citedIds(text: string): string[] {
  const ids: string[] = [];
  for (const group of text.matchAll(/[[(]\s*(E\d{1,4}(?:\s*[,;]\s*E\d{1,4})*)\s*[\])]/gi)) {
    for (const id of group[1].toUpperCase().match(/E\d{1,4}/g) ?? []) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function json(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
const record = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * Whether the reading concludes something the stored check did not support: it
 * proposes a change, and the check neither accepted it nor found it to change
 * nothing. A check result that cannot be read counts as no support.
 */
function unsupportedBy(checked: string | null, proposes: boolean): boolean {
  if (!proposes) return false;
  const check = record(json(checked));
  if (check.status === 'accepted') return false;
  return !(check.status === 'dropped' && check.reason === 'no_change');
}

/** The explanation of a stored reading, real names put back. Null when the row holds no usable answer. */
export function explanationOf(row: ReadingRow): Extract<RunReadingView, { state: 'read' }> | null {
  const answer = row.answer ? parseAnswer(row.answer) : null;
  if (!answer || !answer.what_happened.trim()) return null;
  const table = Object.fromEntries(Object.entries(record(json(row.names))).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  const items = (json(row.pack) as EvidencePack | null)?.items;
  const byId = new Map((Array.isArray(items) ? items : []).map((i) => [record(i).id, record(i)]));
  const cited: CitedItem[] = [];
  for (const id of citedIds(answer.what_happened)) {
    const item = byId.get(id);
    // An id the pack does not have is left in the text as written, and listed nowhere.
    if (!item || typeof item.title !== 'string' || typeof item.kind !== 'string') continue;
    cited.push({
      id,
      kind: item.kind as ItemKind,
      title: restoreNames(item.title, table),
      ...(item.kind === 'alert' ? { in_run: item.in_run_window === true } : {}),
      ...(item.kind === 'alert' && item.own_mitigation === true ? { own_mitigation: true as const } : {}),
    });
  }
  return {
    state: 'read',
    text: restoreNames(answer.what_happened, table),
    cause_established: answer.cause_established,
    unsupported: unsupportedBy(row.checked, answer.proposal.kind !== 'none'),
    cited,
    model: row.served_by || row.model,
    read_at: row.created_at,
  };
}

/** The model's explanation of one run, as the console shows it. */
export type RunExplanation = Extract<RunReadingView, { state: 'read' }>;

/**
 * The explanation of each of these runs that has one, for the execution
 * report: the same view the card shows (`explanationOf`, the newest reading
 * that holds an explanation), and nothing a card does not show. `orgId` is
 * the caller's organization. A run gets nothing where its own route answers
 * 404: its task is gone (deleted tasks keep their results and their
 * readings), or is another organization's. A caller with no organization
 * sees every organization's, as there. The reading's own organization is
 * held to the caller's as well.
 */
export function runExplanations(taskIds: readonly string[], orgId: string | undefined): Map<string, RunExplanation> {
  const out = new Map<string, RunExplanation>();
  const ids = [...new Set(taskIds)];
  const tasks = taskOrgsOf(ids);
  for (const taskId of ids) {
    if (!tasks.has(taskId) || (orgId && tasks.get(taskId) !== orgId)) continue;
    for (const row of latestReadingsWithStatus(taskId, 'read', MAX_READINGS_PER_RUN)) {
      if (orgId && row.org_id !== orgId) continue;
      const explanation = explanationOf(row);
      if (!explanation) continue;
      out.set(taskId, explanation);
      break;
    }
  }
  return out;
}

/** A look this far ahead, or this overdue, still counts as a reading on its way. */
const SOON_MS = 35 * 60_000;
const OVERDUE_MS = 30 * 60_000;

/**
 * Whether a reading is on its way: readings are on, and the run waits in a
 * batch or is looked at within about half an hour. A run parked until its
 * window closes, one whose next attempt is hours away, and one the pass has
 * not reached for half an hour (it is stopped, or far behind) are not.
 */
function onItsWay(taskId: string, enabled: boolean, nowMs: number): boolean {
  if (!enabled) return false;
  const watch = watchOf(taskId);
  if (!watch) return false;
  if (watch.batch_id) return true;
  const next = Date.parse(watch.next_check_at);
  return Number.isFinite(next) && next >= nowMs - OVERDUE_MS && next <= nowMs + SOON_MS;
}

/**
 * What to show for a run: its newest reading that holds an explanation; else
 * that the model declined; else that one is on its way; else nothing. A failed
 * request is never shown: it is not a reading.
 */
export function runReadingView(taskId: string, now: { enabled: boolean; nowMs: number }): RunReadingView | null {
  for (const row of latestReadingsWithStatus(taskId, 'read', MAX_READINGS_PER_RUN)) {
    const explanation = explanationOf(row);
    if (explanation) return explanation;
  }
  const [refused] = latestReadingsWithStatus(taskId, 'refused', 1);
  if (refused) return { state: 'refused', model: refused.served_by || refused.model, read_at: refused.created_at };
  return onItsWay(taskId, now.enabled, now.nowMs) ? { state: 'waiting' } : null;
}
