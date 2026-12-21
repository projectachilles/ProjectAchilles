import { describe, it, expect } from 'vitest';
import {
  DROP_REASON, OVERRIDES_NOTE, SET_ASIDE_COVERS, OVERRIDES_NOTE_OFF, PROPOSALS_NOTE, PROPOSALS_NOTE_CONFIRMING, checkText, confirmText, countsText, effectText,
  overridesNote, proposalText, proposalsNote, reasonHint, revokeNote,
} from '../proposalWords';

describe('proposalText', () => {
  it('says what the reading proposes, for a stage or the whole run', () => {
    expect(proposalText('stopped_by_control', 2)).toBe('A security control stopped stage 2');
    expect(proposalText('stopped_by_control', 0)).toBe('A security control stopped the run');
    expect(proposalText('alert_detected', 0)).toBe('An alert detected the run');
    expect(proposalText('weaker', 0, 'unprotected')).toBe('The evidence does not support the verdict: it should read Unprotected');
    expect(proposalText('weaker', 0, 'no_verdict')).toBe('The evidence does not support the verdict: it should read No verdict');
    expect(proposalText('weaker', 0)).toBe('The evidence does not support the verdict: it should read lower');
  });

  it('shows a kind it does not know as it is stored', () => {
    expect(proposalText('something_new', 1)).toBe('something_new');
  });
});

describe('checkText', () => {
  it('says what the check made of the proposal', () => {
    expect(checkText({ status: 'accepted', from: 'detected', to: 'prevented' })).toBe('Passes the check: Detected to Prevented');
    expect(checkText({ status: 'accepted', from: 'detected', to: 'none' })).toBe('Passes the check: Detected to No verdict');
    expect(checkText({ status: 'dropped', reason: 'stage_ran' })).toBe(`Does not pass the check: ${DROP_REASON.stage_ran}`);
    expect(checkText({ status: 'dropped', reason: 'a_new_reason' })).toBe('Does not pass the check: a_new_reason');
    expect(checkText({ status: 'unknown' })).toBe('The result of the check could not be read');
  });

  it('has words for every reason the server gives', () => {
    expect(Object.keys(DROP_REASON).sort()).toEqual([
      'no_change', 'no_evidence', 'no_record_in_window', 'no_such_stage', 'not_allowed', 'stage_ran', 'unknown_evidence',
    ]);
  });
});

describe('countsText', () => {
  it('counts what waits, what was judged, and the proposals toward more protection apart', () => {
    expect(countsText({ waiting: { accepted: 2, dropped: 1 }, reviewed: { right: 4, wrong: 1 }, toward_more: { right: 2, wrong: 1 } })).toEqual([
      '3 proposals wait for a judgment, 2 of them passing the check.',
      '5 proposals judged: 4 right, 1 wrong.',
      'Passed the check toward more protection: 3 judged, 2 right, 1 wrong.',
    ]);
  });

  it('says so when nothing waits and leaves out what has no count', () => {
    expect(countsText({ waiting: { accepted: 0, dropped: 0 }, reviewed: { right: 0, wrong: 0 }, toward_more: { right: 0, wrong: 0 } })).toEqual([
      'No proposal waits for a judgment.',
    ]);
    expect(countsText({ waiting: { accepted: 1, dropped: 0 }, reviewed: { right: 0, wrong: 0 }, toward_more: { right: 0, wrong: 0 } })[0])
      .toBe('1 proposal waits for a judgment, 1 of them passing the check.');
  });
});

describe('the note', () => {
  it('says a judgment changes no verdict and no score', () => {
    expect(PROPOSALS_NOTE).toMatch(/Nothing here changes a verdict or the score/);
  });
});

// What the page says before a button that changes a verdict must be no more than the server does.
describe('the words about confirming', () => {
  it('say a judgment changes nothing and a confirmation does, on a server that lets a person confirm', () => {
    expect(proposalsNote(false)).toBe(PROPOSALS_NOTE);
    expect(proposalsNote(true)).toBe(PROPOSALS_NOTE_CONFIRMING);
    expect(PROPOSALS_NOTE_CONFIRMING).not.toMatch(/Nothing here changes/);
    expect(PROPOSALS_NOTE_CONFIRMING).toMatch(/A judgment records what you made of the proposal and changes nothing/);
    expect(PROPOSALS_NOTE_CONFIRMING).toMatch(/Confirming a proposal is a separate step/);
  });

  it('promise no place where a confirmed result is not yet marked, and no score change that may not come', () => {
    const text = confirmText('detected', 'prevented');
    expect(text).toBe('Confirming changes this run\'s verdict from Detected to Prevented, and the Defense Score can change with it. It is recorded with your name and your reason, and can be revoked.');
    expect(text).not.toMatch(/shown as confirmed|in campaigns|in Analytics/);
    expect(confirmText('unprotected', 'detected')).not.toMatch(/aside/);
  });

  it('say what a confirmation that takes protection away sets aside, and that it covers only the evidence there now', () => {
    expect(confirmText('prevented', 'detected')).toBe(
      'Confirming changes this run\'s verdict from Prevented to Detected, and the Defense Score can change with it. '
      + 'It sets the action an EDR recorded on this run aside: the alert still counts, the action does not. '
      + `${SET_ASIDE_COVERS} `
      + 'It is recorded with your name and your reason, and can be revoked.',
    );
    for (const to of ['unprotected', 'none'] as const) {
      expect(confirmText('detected', to)).toMatch(/It sets the EDR alerts matched to this run aside: none of them counts as evidence of it\./);
      expect(confirmText('detected', to)).toContain(SET_ASIDE_COVERS);
    }
    // It says what is not noticed, and how late a new kind of evidence can be: no more than the server does.
    expect(SET_ASIDE_COVERS).toMatch(/A further alert of a kind already reported is not noticed\.$/);
    expect(SET_ASIDE_COVERS).toMatch(/about every half hour in the 4 days after the confirmation, every 6 hours after that/);
    expect(effectText('stale', true)).toBe('Not in effect: the run\'s result, or the EDR evidence on it, changed after it was confirmed');
  });

  it('call no override counted on a server whose release reads none', () => {
    expect(overridesNote(true)).toBe(OVERRIDES_NOTE);
    expect(overridesNote(false)).toBe(OVERRIDES_NOTE_OFF);
    expect(OVERRIDES_NOTE_OFF).toMatch(/none of them changes a verdict or the score/);
    expect(effectText('in_effect', true)).toBe('In effect');
    expect(effectText('in_effect', false)).toBe('On record, not counted on this install');
    expect(effectText('pending', false)).toBe('On record, not counted on this install');
    // What is true whatever the release reads stays as it is.
    for (const effect of ['stale', 'removing', 'removed', 'none'] as const) expect(effectText(effect, false)).toBe(effectText(effect, true));
    expect(revokeNote(true)).toMatch(/the run reads as the rules give it again/);
    expect(revokeNote(false)).not.toMatch(/score|reads as/);
  });
});

describe('reasonHint', () => {
  it('states the rule, then what is missing, then nothing', () => {
    expect(reasonHint(0, 10)).toBe('Write at least 10 characters.');
    expect(reasonHint(3, 10)).toBe('7 more characters needed.');
    expect(reasonHint(9, 10)).toBe('1 more character needed.');
    expect(reasonHint(10, 10)).toBe('');
    expect(reasonHint(400, 10)).toBe('');
  });
});
