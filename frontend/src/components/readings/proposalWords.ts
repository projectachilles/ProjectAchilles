import type { ManualTarget, OverrideEffect, OverrideSource, ProposalCheck, ProposalCounts, RuleState } from '@/services/api/runReadings';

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

/**
 * Says what the Proposals list is on a server that lets a person confirm: a
 * judgment still changes nothing, and the one action that does is named.
 */
export const PROPOSALS_NOTE_CONFIRMING =
  'A reading can propose that a run deserves another verdict than the rules gave. A judgment records what you made of the proposal and changes nothing. Confirming a proposal is a separate step, with a written reason: it changes the run\'s verdict, and the score can change with it.';

export const proposalsNote = (confirming: boolean): string => (confirming ? PROPOSALS_NOTE_CONFIRMING : PROPOSALS_NOTE);

/** Says what an override is, wherever one is listed. */
export const OVERRIDES_NOTE =
  'An override changes a run\'s verdict, and the score can change with it. Each was made by a person with a written reason, either by confirming a run\'s reading or by hand, and can be revoked.';

/** The same list on a server whose rules read no override: they are a record, and count for nothing. */
export const OVERRIDES_NOTE_OFF =
  'These overrides are on record. Neither confirming nor changing a verdict by hand is switched on for this install, and its rules read no override, so none of them changes a verdict or the score. Each can still be revoked.';

/** `counted`: the rules of this install read an override (confirming or changing by hand is switched on). */
export const overridesNote = (counted: boolean): string => (counted ? OVERRIDES_NOTE : OVERRIDES_NOTE_OFF);

/** Where an override came from, after "Confirmed" or "Set". */
export const SOURCE_TEXT: Record<OverrideSource, string> = {
  reading: 'from the run\'s reading',
  manual: 'by hand',
};

/** What a confirmation does, said before the button. Nothing it says may be more than the server does. */
export function confirmText(from: RuleState, to: RuleState): string {
  return `Confirming changes this run's verdict from ${VERDICT_WORD[from]} to ${VERDICT_WORD[to]}, and the Defense Score can change with it. `
    + setAsideText(from, to)
    + 'It is recorded with your name and your reason, and can be revoked.';
}

/** What a lowering covers, and what it does not notice, from the moment named. Nothing here may be more than the server does. */
const coversText = (since: string, after: string): string => `The EDR's own records are not changed. It covers what the EDRs had reported ${since}: `
  + 'when one of them later reports something of a new kind on this run (a first alert from another EDR, a first action, an alert naming another stage), '
  + `the override stops being in effect at the next check: about every half hour in the 4 days after ${after}, every 6 hours after that. `
  + 'A further alert of a kind already reported is not noticed.';

export const SET_ASIDE_COVERS = coversText('when the reading was made', 'the confirmation');

/** The same for a change by hand, which covers what the person was shown. */
export const SET_ASIDE_COVERS_MANUAL = coversText('when you opened this', 'the change');

/**
 * What a confirmation that takes protection away does, beyond the verdict: it
 * adds nothing, it sets an EDR's evidence aside, and only the evidence that is
 * there now. Empty for a confirmation that adds evidence.
 */
function setAsideText(from: RuleState, to: RuleState, covers = SET_ASIDE_COVERS): string {
  // Detected is reached from below (an alert confirmed) and from above (an action set aside).
  if (to === 'prevented' || to === 'protected' || (to === 'detected' && from !== 'prevented')) return '';
  const what = to === 'detected'
    ? 'It sets the action an EDR recorded on this run aside: the alert still counts, the action does not.'
    : 'It sets the EDR alerts matched to this run aside: none of them counts as evidence of it.';
  return `${what} ${covers} `;
}

/** A change the rules allow, as the form offers it: the verdict, then what it says about the run. */
export function targetText(t: ManualTarget): string {
  if (t.kind === 'stopped_by_control') return `Prevented: a security control stopped ${of(t.stage)}`;
  if (t.kind === 'alert_detected') return 'Detected: an EDR alert detected the run';
  if (t.to === 'detected') return 'Detected: the action an EDR recorded did not stop the test';
  return `${VERDICT_WORD[t.to]}: the EDR alerts matched to this run are not evidence of it`;
}

/** What a change by hand does, said before the button. Nothing it says may be more than the server does. */
export function changeText(from: RuleState, to: RuleState): string {
  return `This changes the run's verdict from ${VERDICT_WORD[from]} to ${VERDICT_WORD[to]}, and the Defense Score can change with it. `
    + setAsideText(from, to, SET_ASIDE_COVERS_MANUAL)
    + 'It is recorded with your name and your reason, marked as confirmed by a person, and can be revoked.';
}

/** What a revocation does, said before the button. */
export const revokeNote = (counted: boolean): string => (counted
  ? 'Revoking takes the override out of effect: the run reads as the rules give it again, and the score can change with it. The record stays, with your name and your reason.'
  : 'Revoking marks the override as revoked and takes its fields off the run\'s results. The record stays, with your name and your reason.');

const EFFECT_TEXT: Record<OverrideEffect, string> = {
  in_effect: 'In effect',
  pending: 'Confirmed, not yet written on the run\'s results',
  stale: 'Not in effect: the run\'s result, or the EDR evidence on it, changed after it was confirmed',
  removing: 'Revoked, still being taken off the run\'s results',
  removed: 'Revoked',
  none: 'On record only',
};

/**
 * Where an override stands on the run's results. On a server whose rules read
 * no override (`counted` false), one written on the results is counted by
 * nothing, and is not called in effect.
 */
export function effectText(effect: OverrideEffect, counted: boolean): string {
  if (!counted && (effect === 'in_effect' || effect === 'pending')) return 'On record, not counted on this install';
  return EFFECT_TEXT[effect];
}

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

/**
 * The line beside the Confirm and Revoke buttons, following what is written: the rule before
 * anything is, how much is still missing while the reason is short, and nothing once the button
 * is on (a fixed "is required" kept reading like an error after the reason was long enough).
 */
export function reasonHint(written: number, min: number): string {
  if (written === 0) return `Write at least ${min} characters.`;
  const missing = min - written;
  if (missing <= 0) return '';
  return `${missing} more ${missing === 1 ? 'character' : 'characters'} needed.`;
}
