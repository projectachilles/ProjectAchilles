// Confirmed overrides: a proposal a person confirmed.
//
// A reading proposes; the console's check says whether the proposal is one the
// rules of the feature allow; a person confirms it with a written reason. This
// module decides whether a stored proposal can be confirmed at all, and builds
// the record and what is shown of it. It reads no evidence text to decide:
// `checkProposal` does the deciding, again, on the pack as it was sent.
//
// Whether confirming is possible in this release is `confirmationAvailable()`
// (config.ts), and it is off.

import { parseAnswer } from './answer.js';
import { checkProposal } from './proposalCheck.js';
import type { CheckedProposal } from './proposalCheck.js';
import { json, record, ruleState, text } from './review.js';
import type { ProposalDetail, ProposalEvidenceItem } from './review.js';
import type { OverrideListRow, OverrideRow, ReadingRow } from './store.js';
import type { EvidencePack, RuleState, StageReport } from './types.js';

export type AcceptedProposal = Extract<CheckedProposal, { status: 'accepted' }>;

/** What a person was shown when they confirmed: kept with the override, because the reading is deleted after 90 days. */
export interface OverrideSnapshot {
  read_at: string;
  model: string;
  rule_reason: string;
  stages: Array<{ number: number; exit_code: number; report: StageReport }>;
  proposal: { kind: string; stage: number; weaker_to: string; reason: string };
  explanation: string;
  /** The items the proposal cites, as sent, real names put back. */
  evidence: Array<Omit<ProposalEvidenceItem, 'cited'>>;
}

export interface OverrideSummary {
  id: number;
  task_id: string;
  test: string;
  host: string;
  kind: string;
  /** The stage the override is about; 0 for the run as a whole. */
  stage: number;
  from: RuleState;
  to: RuleState;
  reason: string;
  confirmed: { by: string; at: string };
  revoked: { by: string; at: string; reason: string } | null;
}

export interface OverrideDetail extends OverrideSummary {
  snapshot: OverrideSnapshot | null;
}

/** The pack of a stored reading, when it has the shape `checkProposal` reads. */
function packOf(row: ReadingRow): EvidencePack | null {
  const pack = record(json(row.pack));
  if (pack.format !== 1 || !Array.isArray(pack.stages) || !Array.isArray(pack.items)) return null;
  if (!ruleState(record(pack.rule).state)) return null;
  const whole = (v: unknown): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!pack.stages.every(whole) || !pack.items.every((i) => whole(i) && typeof (i as { id?: unknown }).id === 'string')) return null;
  return pack as unknown as EvidencePack;
}

const same = (a: AcceptedProposal, stored: Record<string, unknown>): boolean =>
  stored.status === 'accepted' && stored.kind === a.kind && stored.stage === a.stage && stored.from === a.from && stored.to === a.to;

/**
 * Whether a stored proposal can be confirmed, and as what. The check is run
 * again, with today's table, on the pack as it was sent, and has to agree with
 * the result stored when the reading was made: a proposal that an older table
 * let through is not confirmed under a newer one, and a stored result that was
 * changed by hand is not trusted.
 */
export function confirmable(row: ReadingRow): { ok: true; proposal: AcceptedProposal } | { ok: false; why: string } {
  const NOT_PASSED = 'Only a proposal that passed the console\'s check can be confirmed';
  if (row.status !== 'read' || !row.answer) return { ok: false, why: NOT_PASSED };
  const stored = record(json(row.checked));
  if (stored.status !== 'accepted') return { ok: false, why: NOT_PASSED };
  const answer = parseAnswer(row.answer);
  const pack = packOf(row);
  if (!answer || !pack) return { ok: false, why: 'The stored reading cannot be read back, so its proposal cannot be confirmed' };
  let now: CheckedProposal;
  try {
    now = checkProposal(pack, answer);
  } catch {
    return { ok: false, why: 'The stored reading cannot be read back, so its proposal cannot be confirmed' };
  }
  if (now.status !== 'accepted' || !same(now, stored)) {
    return { ok: false, why: 'The console\'s check no longer passes this proposal as it was stored' };
  }
  return { ok: true, proposal: now };
}

/** What stays with the override of what the person was shown: the cited items only, not the whole pack. */
export function snapshotOf(detail: ProposalDetail): OverrideSnapshot {
  return {
    read_at: detail.read_at,
    model: detail.model,
    rule_reason: detail.rule_reason,
    stages: detail.stages,
    proposal: { kind: detail.proposal.kind, stage: detail.proposal.stage, weaker_to: detail.proposal.weaker_to, reason: detail.proposal.reason },
    explanation: detail.explanation,
    evidence: detail.evidence.filter((item) => item.cited).map(({ cited: _cited, ...item }) => item),
  };
}

const STAGE_REPORTS: readonly StageReport[] = ['ran', 'blocked', 'did_not_complete', 'skipped'];

/** The stored snapshot, read back field by field; null when it cannot be read. */
function readSnapshot(stored: string): OverrideSnapshot | null {
  const s = record(json(stored));
  if (Object.keys(s).length === 0) return null;
  const proposal = record(s.proposal);
  return {
    read_at: text(s.read_at),
    model: text(s.model),
    rule_reason: text(s.rule_reason),
    stages: (Array.isArray(s.stages) ? s.stages : []).flatMap((raw) => {
      const stage = record(raw);
      return typeof stage.number === 'number' && typeof stage.exit_code === 'number' && STAGE_REPORTS.includes(stage.report as StageReport)
        ? [{ number: stage.number, exit_code: stage.exit_code, report: stage.report as StageReport }]
        : [];
    }),
    proposal: {
      kind: text(proposal.kind),
      stage: typeof proposal.stage === 'number' ? proposal.stage : 0,
      weaker_to: text(proposal.weaker_to),
      reason: text(proposal.reason),
    },
    explanation: text(s.explanation),
    evidence: (Array.isArray(s.evidence) ? s.evidence : []).flatMap((raw) => {
      const item = record(raw);
      if (typeof item.id !== 'string' || typeof item.kind !== 'string' || typeof item.title !== 'string') return [];
      return [{
        id: item.id,
        kind: item.kind as ProposalEvidenceItem['kind'],
        title: item.title,
        text: text(item.text),
        ...(typeof item.in_run === 'boolean' ? { in_run: item.in_run } : {}),
        ...(item.own_mitigation === true ? { own_mitigation: true as const } : {}),
      }];
    }),
  };
}

/** An override as it is listed. A person is shown by name, never by user id. */
export function overrideSummary(row: OverrideListRow): OverrideSummary {
  return {
    id: row.id,
    task_id: row.task_id,
    test: row.test,
    host: row.host,
    kind: row.kind,
    stage: row.stage,
    from: row.from_state,
    to: row.to_state,
    reason: row.reason,
    confirmed: { by: row.confirmed_by_name || '', at: row.confirmed_at },
    revoked: row.revoked_at
      ? { by: row.revoked_by_name || '', at: row.revoked_at, reason: row.revoke_reason ?? '' }
      : null,
  };
}

export function overrideDetail(row: OverrideRow): OverrideDetail {
  return { ...overrideSummary(row), snapshot: readSnapshot(row.snapshot) };
}
