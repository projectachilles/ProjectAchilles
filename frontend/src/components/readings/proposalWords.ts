import type { OverrideEffect, ProposalCheck, ProposalCounts, RuleState } from '@/services/api/runReadings';

/** Says what the Proposals tab is and is not, wherever a proposal is shown. */
export const PROPOSALS_NOTE =
  'A reading can propose that a run deserves another verdict than the rules gave. Nothing here changes a verdict or the score: a judgment records what you made of the proposal.';

export const VERDICT_WORD: Record<RuleState, string> = {
  protected: 'Protected',
  prevented: 'Prevented',
  detected: 'Detected',
  unprotected: 'Unprotected',
  none: 'No verdict',
};

const WEAKER_TO: Record<string, string> = {
  detected: 'Detected',
  unprotected: 'Unprotected',
  no_verdict: 'No verdict',
};

const of = (stage: number): string => (stage > 0 ? `stage ${stage}` : 'the run');

/** What the reading proposes, in a sentence. An unknown kind is shown as it is stored. */
export function proposalText(kind: string, stage: number, weakerTo?: string): string {
  if (kind === 'stopped_by_control') return `A security control stopped ${of(stage)}`;
  if (kind === 'alert_detected') return `An alert detected ${of(stage)}`;
  if (kind === 'weaker') {
    const to = weakerTo ? WEAKER_TO[weakerTo] : undefined;
    return to ? `The evidence does not support the verdict: it should read ${to}` : 'The evidence does not support the verdict: it should read lower';
  }
  return kind;
}

/** Why the console's check did not pass a proposal. */
export const DROP_REASON: Record<string, string> = {
  no_record_in_window: 'no EDR alert inside the run is among the cited items (or only an action of Achilles itself)',
  stage_ran: 'the stage ran to the end (exit 101), so it was not stopped',
  no_such_stage: 'the stage was skipped, or the run has no such stage',
  no_evidence: 'nothing was cited',
  unknown_evidence: 'it cites an item that was not in the evidence sent',
  not_allowed: 'the change is not one the rules allow from this verdict',
  no_change: 'it would change nothing',
};

/** What the console's own check of the structure made of the proposal. */
export function checkText(check: ProposalCheck): string {
  if (check.status === 'accepted') return `Passes the check: ${VERDICT_WORD[check.from]} to ${VERDICT_WORD[check.to]}`;
  if (check.status === 'dropped') return `Does not pass the check: ${DROP_REASON[check.reason] ?? check.reason}`;
  return 'The result of the check could not be read';
}

/** Says what a confirmed override is, wherever one is shown or offered. */
export const OVERRIDES_NOTE =
  'A confirmed override changes what a run reads as, and the score counts it. Each was confirmed by a person from a run\'s reading, with a written reason, and can be revoked.';

/** What a confirmation does, said before the button. */
export function confirmText(from: RuleState, to: RuleState): string {
  return `Confirming changes what this run reads as: ${VERDICT_WORD[from]} becomes ${VERDICT_WORD[to]}, in Analytics, in campaigns and in the Defense Score. `
    + 'It is recorded with your name and your reason, is shown as confirmed by a person, and can be revoked.';
}

/** Where an override stands on the run's results. */
export const EFFECT_TEXT: Record<OverrideEffect, string> = {
  in_effect: 'In effect',
  pending: 'Confirmed, not yet written on the run\'s results',
  stale: 'Not in effect: the run\'s result changed after it was confirmed',
  removing: 'Revoked, still being taken off the run\'s results',
  removed: 'Revoked',
  none: 'On record only',
};

/** The shortest reason the server takes for a confirmation or a revocation. */
export const REASON_MIN = 10;
export const REASON_MAX = 1000;

const n = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** The counts above the list, as sentences. */
export function countsText(c: ProposalCounts): string[] {
  const waiting = c.waiting.accepted + c.waiting.dropped;
  const judged = c.reviewed.right + c.reviewed.wrong;
  const more = c.toward_more.right + c.toward_more.wrong;
  const lines = [
    waiting === 0
      ? 'No proposal waits for a judgment.'
      : `${n(waiting, 'proposal')} ${waiting === 1 ? 'waits' : 'wait'} for a judgment, ${c.waiting.accepted} of them passing the check.`,
  ];
  if (judged > 0) lines.push(`${n(judged, 'proposal')} judged: ${c.reviewed.right} right, ${c.reviewed.wrong} wrong.`);
  if (more > 0) lines.push(`Passed the check toward more protection: ${more} judged, ${c.toward_more.right} right, ${c.toward_more.wrong} wrong.`);
  return lines;
}
