import { describe, it, expect } from 'vitest';
import { DROP_REASON, PROPOSALS_NOTE, checkText, countsText, proposalText } from '../proposalWords';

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
