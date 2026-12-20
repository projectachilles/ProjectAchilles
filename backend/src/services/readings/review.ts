// What a reviewer is shown of a reading's proposal, and the record of what
// they made of it.
//
// A reading can propose that a run deserves another verdict than the rules
// gave. `checkProposal` decided, when the reading was stored, whether that is
// a change the feature allows at all. A reviewer then reads the proposal with
// its evidence and records whether it is right. **A judgment changes nothing**:
// no verdict, result or score reads this module's table.
//
// Like the reading card's view (`view.ts`), what leaves here is built up field
// by field, never cut down from the row. The table of real names is used to
// put names back and is itself never returned.
import { parseAnswer } from './answer.js';
import type { ReadingAnswer } from './answer.js';
import { restoreNames } from './standIns.js';
import { isLatestRead, reviewOf } from './store.js';
import type { ProposalJudgment, ProposalListRow, ReadingRow, ReviewRow } from './store.js';
import type { EvidencePack, ItemKind, RuleState, StageReport } from './types.js';

/** What the console's own check made of a proposal, as stored with the reading. */
export type ProposalCheckView =
  | { status: 'accepted'; from: RuleState; to: RuleState }
  | { status: 'dropped'; reason: string }
  /** The stored result could not be read back. */
  | { status: 'unknown' };

export interface ProposalReviewView {
  judgment: ProposalJudgment;
  note: string | null;
  by: string;
  at: string;
}

export interface ProposalSummary {
  reading_id: number;
  task_id: string;
  test: string;
  host: string;
  read_at: string;
  model: string;
  /** The verdict by rule the reading was given. */
  rule_state: RuleState;
  kind: string;
  /** The stage the proposal is about; 0 for the run as a whole. */
  stage: number;
  /** What a `weaker` proposal says the run should read as. */
  weaker_to: string;
  check: ProposalCheckView;
  /** Passed the check, and toward more protection than the rules gave. */
  toward_more_protection: boolean;
  review: Pick<ProposalReviewView, 'judgment' | 'by' | 'at'> | null;
}

export interface ProposalEvidenceItem {
  id: string;
  kind: ItemKind;
  title: string;
  text: string;
  /** The proposal rests on this item. */
  cited: boolean;
  /** An alert only: whether it is inside the run, as the console decided from its times. */
  in_run?: boolean;
  /** An alert only: the action on it was Achilles' own mitigation. */
  own_mitigation?: true;
}

export interface ProposalDetail extends Omit<ProposalSummary, 'review'> {
  /** False when the run has a later reading: this one was made on earlier evidence and cannot be judged. */
  latest: boolean;
  run: { status: string; started_at: string | null; ended_at: string | null };
  rule_reason: string;
  stages: Array<{ number: number; exit_code: number; report: StageReport }>;
  proposal: { kind: string; stage: number; weaker_to: string; reason: string; evidence: string[] };
  /** The reading's explanation of the run, as the Reading card shows it. */
  explanation: string;
  cause_established: boolean;
  /** Everything the model was sent, real names put back. */
  evidence: ProposalEvidenceItem[];
  review: ProposalReviewView | null;
}

export function json(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
export const record = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const RULE_STATES: readonly RuleState[] = ['protected', 'prevented', 'detected', 'unprotected', 'none'];
export const ruleState = (v: unknown): RuleState | null => (RULE_STATES.includes(v as RuleState) ? (v as RuleState) : null);

function namesOf(stored: string): Record<string, string> {
  return Object.fromEntries(Object.entries(record(json(stored))).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
}

/** The stored check result, as much of it as a reviewer is shown. */
export function checkView(checked: string | null): ProposalCheckView {
  const c = record(json(checked));
  if (c.status === 'accepted') {
    const from = ruleState(c.from);
    const to = ruleState(c.to);
    return from && to ? { status: 'accepted', from, to } : { status: 'unknown' };
  }
  if (c.status === 'dropped') return { status: 'dropped', reason: text(c.reason) || 'unknown' };
  return { status: 'unknown' };
}

/** Whether confirming would make the run read more protected than the rules say: the stored check's own kind decides. */
export function towardMore(checked: string | null): boolean {
  // The same rule as `towardMoreProtection`, on the stored text; a result that cannot be read back is not one.
  return checkView(checked).status === 'accepted' && record(json(checked)).kind !== 'weaker';
}

function reviewSummary(r: Pick<ReviewRow, 'judgment' | 'reviewed_by' | 'reviewed_by_name' | 'reviewed_at'>): Pick<ProposalReviewView, 'judgment' | 'by' | 'at'> {
  // The name, never the user id: an id is no use to a reader and is not theirs to see.
  return { judgment: r.judgment, by: r.reviewed_by_name || '', at: r.reviewed_at };
}

export function proposalSummary(row: ProposalListRow): ProposalSummary {
  const names = namesOf(row.names);
  return {
    reading_id: row.id,
    task_id: row.task_id,
    test: restoreNames(text(row.test), names),
    host: restoreNames(text(row.host), names),
    read_at: row.created_at,
    model: row.served_by || row.model,
    rule_state: row.rule_state,
    kind: text(row.kind),
    stage: typeof row.stage === 'number' ? row.stage : 0,
    weaker_to: text(row.weaker_to),
    check: checkView(row.checked),
    toward_more_protection: towardMore(row.checked),
    review: row.judgment && row.reviewed_at
      ? { judgment: row.judgment, by: row.reviewed_by_name || '', at: row.reviewed_at }
      : null,
  };
}

/** The answer of a stored reading that proposes a change; null for any other row. */
export function proposingAnswer(row: ReadingRow): ReadingAnswer | null {
  if (row.status !== 'read') return null;
  const answer = row.answer ? parseAnswer(row.answer) : null;
  return answer && answer.proposal.kind !== 'none' ? answer : null;
}

/** One proposal with everything a reviewer needs to judge it. Null for a reading that proposes nothing. */
export function proposalDetail(row: ReadingRow): ProposalDetail | null {
  const answer = proposingAnswer(row);
  if (!answer) return null;
  const names = namesOf(row.names);
  const real = (s: string) => restoreNames(s, names);
  const pack = record(json(row.pack)) as Partial<EvidencePack>;
  const run = record(pack.run);
  const rule = record(pack.rule);
  const cited = new Set(answer.proposal.evidence);
  const evidence: ProposalEvidenceItem[] = [];
  for (const raw of Array.isArray(pack.items) ? pack.items : []) {
    const item = record(raw);
    if (typeof item.id !== 'string' || typeof item.kind !== 'string' || typeof item.title !== 'string') continue;
    evidence.push({
      id: item.id,
      kind: item.kind as ItemKind,
      title: real(item.title),
      text: real(text(item.text)),
      cited: cited.has(item.id),
      ...(item.kind === 'alert' ? { in_run: item.in_run_window === true } : {}),
      ...(item.kind === 'alert' && item.own_mitigation === true ? { own_mitigation: true as const } : {}),
    });
  }
  const stages = (Array.isArray(pack.stages) ? pack.stages : []).flatMap((raw) => {
    const s = record(raw);
    return typeof s.number === 'number' && typeof s.exit_code === 'number' && typeof s.report === 'string'
      ? [{ number: s.number, exit_code: s.exit_code, report: s.report as StageReport }]
      : [];
  });
  const review = reviewOf(row.id);
  return {
    reading_id: row.id,
    task_id: row.task_id,
    test: real(text(run.test)),
    host: real(text(run.host)),
    read_at: row.created_at,
    model: row.served_by || row.model,
    rule_state: row.rule_state,
    kind: answer.proposal.kind,
    stage: answer.proposal.stage,
    weaker_to: answer.proposal.weaker_to,
    check: checkView(row.checked),
    toward_more_protection: towardMore(row.checked),
    latest: isLatestRead(row.id, row.task_id),
    run: {
      status: text(run.status),
      started_at: typeof run.started_at === 'string' ? run.started_at : null,
      ended_at: typeof run.ended_at === 'string' ? run.ended_at : null,
    },
    rule_reason: real(text(rule.reason)),
    stages,
    proposal: {
      kind: answer.proposal.kind,
      stage: answer.proposal.stage,
      weaker_to: answer.proposal.weaker_to,
      reason: real(answer.proposal.reason),
      evidence: answer.proposal.evidence,
    },
    explanation: real(answer.what_happened),
    cause_established: answer.cause_established,
    evidence,
    review: review ? { ...reviewSummary(review), note: review.note } : null,
  };
}
