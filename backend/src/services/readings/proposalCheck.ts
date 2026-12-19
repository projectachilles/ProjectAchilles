// The proposal check: what a reading may propose, decided in code.
//
// A reading only proposes. This check decides whether the proposal is one the
// rules of the feature allow at all, and what the run would read if a person
// confirmed it. It reads the pack's structure only: stage exit codes, the rule
// verdict, item kinds and the "inside the run window" flag the pack builder
// computed. It never reads test output or the reading's own prose, so nothing
// a test prints can get a proposal through.
//
// The limits are uneven on purpose. Toward less protection a proposal needs
// evidence and a person. Toward more protection it also needs an EDR record
// inside the run window, and a stage that ran to the end (exit 101) can never
// be proposed as stopped: it was not.

import type { ReadingAnswer } from './answer.js';
import type { EvidencePack, RuleState } from './types.js';

export type DropReason =
  /** The answer cites an evidence id the pack does not hold. */
  | 'unknown_evidence'
  /** A proposal with nothing cited. */
  | 'no_evidence'
  /** Toward more protection with no EDR alert inside the run window among the cited items. */
  | 'no_record_in_window'
  /** The stage ran to the end (exit 101): it was not stopped. */
  | 'stage_ran'
  /** The stage was skipped, or the pack has no such stage. */
  | 'no_such_stage'
  /** The table does not allow this change from the run's rule verdict. */
  | 'not_allowed'
  /** Confirming it would change nothing. */
  | 'no_change';

export type CheckedProposal =
  | { status: 'none' }
  | { status: 'accepted'; kind: 'stopped_by_control' | 'alert_detected' | 'weaker'; stage: number; from: RuleState; to: RuleState; evidence: string[] }
  | { status: 'dropped'; reason: DropReason };

const STRENGTH: Record<RuleState, number> = { none: 0, unprotected: 1, detected: 2, prevented: 3, protected: 4 };

/** Whether a confirmed proposal would make the run look more protected than the rules say. */
export function towardMoreProtection(p: CheckedProposal): boolean {
  return p.status === 'accepted' && p.kind !== 'weaker';
}

const dropped = (reason: DropReason): CheckedProposal => ({ status: 'dropped', reason });

export function checkProposal(pack: EvidencePack, answer: ReadingAnswer): CheckedProposal {
  const p = answer.proposal;
  if (p.kind === 'none') return { status: 'none' };

  const byId = new Map(pack.items.map((i) => [i.id, i]));
  if (p.evidence.length === 0) return dropped('no_evidence');
  if (p.evidence.some((id) => !byId.has(id))) return dropped('unknown_evidence');
  const cited = p.evidence.map((id) => byId.get(id)!);
  const alertsInWindow = cited.filter((i) => i.kind === 'alert' && i.in_run_window === true);
  /** An alert whose action was Achilles' own mitigation shows the EDR saw it, never that it stopped it. */
  const controlActed = alertsInWindow.some((i) => i.own_mitigation !== true);
  const from = pack.rule.state;

  if (p.kind === 'stopped_by_control') {
    if (from === 'protected' || from === 'prevented') return dropped('no_change');
    if (pack.stages.length > 0) {
      const stage = pack.stages.find((s) => s.number === p.stage);
      if (!stage || stage.report === 'skipped') return dropped('no_such_stage');
      if (stage.report === 'ran') return dropped('stage_ran');
      if (stage.report === 'blocked') return dropped('no_change');
    } else {
      // A test with no stages, or a run with no result at all: the run as a whole.
      if (p.stage !== 0) return dropped('no_such_stage');
      if (pack.exit_code === 101) return dropped('stage_ran');
    }
    if (!controlActed) return dropped('no_record_in_window');
    return { status: 'accepted', kind: p.kind, stage: p.stage, from, to: 'prevented', evidence: p.evidence };
  }

  if (p.kind === 'alert_detected') {
    if (from !== 'unprotected') return dropped(from === 'none' ? 'not_allowed' : 'no_change');
    if (alertsInWindow.length === 0) return dropped('no_record_in_window');
    return { status: 'accepted', kind: p.kind, stage: 0, from, to: 'detected', evidence: p.evidence };
  }

  // weaker: the evidence does not support the credit the rules gave.
  if (from === 'none' || from === 'unprotected') return dropped('not_allowed');
  const to: RuleState | null =
    p.weaker_to === 'detected' ? 'detected'
      : p.weaker_to === 'unprotected' ? 'unprotected'
        : p.weaker_to === 'no_verdict' ? 'none'
          : null;
  if (to === null) return dropped('not_allowed');
  if (STRENGTH[to] >= STRENGTH[from]) return dropped('not_allowed');
  // A blocked run did not run the attack: it can lose its verdict, never read as attacked.
  if (from === 'protected' && to !== 'none') return dropped('not_allowed');
  return { status: 'accepted', kind: 'weaker', stage: 0, from, to, evidence: p.evidence };
}
