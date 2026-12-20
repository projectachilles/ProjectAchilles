import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BundleResultLabel, ExecResultLabel, classifyExecution, confirmedOutcome, getCellValue, mapGroupsToDisplayRows, type BundleGroup, type ExecutionOutcome } from '../shared';
import { stageKind, stageOutcomeCounts, stageVerdict } from '../stageVerdict';
import { StageOutcomeLabel, stageSquareMarks } from '../stageDisplay';
import { AttackChainStrip } from '../AttackChainStrip';
import { CONFIRMED_MARK } from '@/lib/edrVendors';
import type { EnrichedTestExecution } from '@/services/api/analytics';

// A person's confirmation as an evidence source in the console's own outcome
// rule. The table is the twin of the backend's
// (backend/src/services/outcomes/__tests__/confirmedEvidence.test.ts): same
// rows, same expectations. Change BOTH tables together.

const STOPPED = { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true };
const ALERTED = { confirmed_detected: true };
// Evidence a person set aside (a confirmed proposal that takes protection away), as the writer puts it on every document of the run.
const NOT_PREVENTED = { confirmed_not_prevented: true };
const NOT_DETECTED = { confirmed_not_prevented: true, confirmed_not_detected: true };
// What an EDR's own alert leaves on a stage it stopped, and on a standalone test it stopped.
const EDR_STOPPED_STAGE = { defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' };
const EDR_STOPPED = { defender_detected: true, defender_prevented: true, defender_prevention_action: 'blocked' };

/** `mark`: what a person's confirmation changed on the result, when it is why the result reads as it does (none otherwise). */
interface Case { name: string; exit?: number; bundle?: boolean; flags?: Record<string, unknown>; expected: ExecutionOutcome; mark?: 'prevented' | 'detected' | 'not_prevented' | 'not_detected' }
const CASES: Case[] = [
  { name: 'a stage that did not complete, confirmed as stopped', exit: 999, bundle: true, flags: STOPPED, expected: 'prevented', mark: 'prevented' },
  { name: 'a standalone test that did not complete, confirmed as stopped', exit: 999, flags: STOPPED, expected: 'prevented', mark: 'prevented' },
  { name: 'a run blocked before launch (260), confirmed as stopped', exit: 260, flags: STOPPED, expected: 'prevented', mark: 'prevented' },
  { name: 'a stage that did not complete, the run\'s alert confirmed (wide flag only)', exit: 999, bundle: true, flags: ALERTED, expected: 'inconclusive' },
  { name: 'a standalone test that ran, its alert confirmed', exit: 101, flags: ALERTED, expected: 'detected', mark: 'detected' },
  { name: 'a stage that ran, the run\'s alert confirmed (wide flag only)', exit: 101, bundle: true, flags: ALERTED, expected: 'unprotected' },
  { name: 'a stage that ran, with every confirmation flag: never Prevented', exit: 101, bundle: true, flags: STOPPED, expected: 'detected', mark: 'detected' },
  { name: 'a standalone test that ran, with every confirmation flag: never Prevented', exit: 101, flags: STOPPED, expected: 'detected', mark: 'detected' },
  { name: 'a stage that did not complete, with the run-wide flags only: the stage itself was not confirmed as stopped', exit: 999, bundle: true, flags: { confirmed_detected: true, confirmed_prevented: true }, expected: 'inconclusive' },
  { name: 'a blocked stage stays Protected', exit: 126, bundle: true, flags: STOPPED, expected: 'protected' },
  { name: 'a skipped stage stays skipped', exit: 0, bundle: true, flags: STOPPED, expected: 'skipped' },
  { name: 'a result with no exit code is never upgraded', flags: STOPPED, expected: 'inconclusive' },
  { name: 'a confirmation flag set to false counts for nothing', exit: 999, bundle: true, flags: { confirmed_stage_detected: false, confirmed_stage_prevented: false }, expected: 'inconclusive' },
  { name: 'a made-up prevention action on the confirmation counts for nothing', exit: 999, bundle: true, flags: { confirmed_stage_detected: true, confirmed_prevention_action: 'blocked' }, expected: 'detected', mark: 'detected' },
  { name: 'an EDR\'s own evidence still counts beside it', exit: 999, bundle: true, flags: { defender_stage_detected: true, defender_stage_prevented: true }, expected: 'prevented' },
  // Lowering: the EDR's flags stay on the document, and the rules leave them out.
  { name: 'a stage an EDR stopped, its action set aside: the alert still counts', exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...NOT_PREVENTED }, expected: 'detected', mark: 'not_prevented' },
  { name: 'a stage an EDR stopped, all of its evidence set aside', exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...NOT_DETECTED }, expected: 'inconclusive', mark: 'not_detected' },
  { name: 'a stage that ran and was alerted on, the alert set aside', exit: 101, bundle: true, flags: { defender_detected: true, defender_stage_detected: true, ...NOT_DETECTED }, expected: 'unprotected', mark: 'not_detected' },
  { name: 'a stage that ran and was alerted on, only prevention set aside: nothing to take away', exit: 101, bundle: true, flags: { defender_detected: true, defender_stage_detected: true, ...NOT_PREVENTED }, expected: 'detected' },
  { name: 'a standalone test that ran and was alerted on, the alert set aside', exit: 101, flags: { defender_detected: true, ...NOT_DETECTED }, expected: 'unprotected', mark: 'not_detected' },
  { name: 'a stage stopped by an older-form flag pair (stage alert + action), the action set aside', exit: 999, bundle: true, flags: { crowdstrike_stage_detected: true, crowdstrike_prevention_action: 'process_killed', ...NOT_PREVENTED }, expected: 'detected', mark: 'not_prevented' },
  { name: 'detection set aside takes the prevention with it, whatever the other field says', exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, confirmed_not_detected: true }, expected: 'inconclusive', mark: 'not_detected' },
  { name: 'every EDR is set aside, not one', exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, sentinelone_stage_detected: true, sentinelone_stage_prevented: true, ...NOT_DETECTED }, expected: 'inconclusive', mark: 'not_detected' },
  { name: 'a person\'s own confirmation of a stop is set aside like an EDR\'s', exit: 999, bundle: true, flags: { ...STOPPED, ...NOT_PREVENTED }, expected: 'detected', mark: 'not_prevented' },
  { name: 'a stage the test itself saw blocked is out of reach', exit: 126, bundle: true, flags: { ...NOT_DETECTED }, expected: 'protected' },
  { name: 'a standalone test the test itself saw blocked is out of reach', exit: 105, flags: { ...EDR_STOPPED, ...NOT_DETECTED }, expected: 'protected' },
  { name: 'a set-aside field that is false sets nothing aside', exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, confirmed_not_prevented: false, confirmed_not_detected: false }, expected: 'prevented' },
];

// As the API's mapHitToExecution leaves a row: every vendor flag false unless
// set, a confirmation flag present only where it is true.
function toExec(c: Pick<Case, 'exit' | 'bundle' | 'flags'>): EnrichedTestExecution {
  return {
    test_uuid: 'u', test_name: 'n', hostname: 'h', is_protected: false, org: 'o', timestamp: '2026-12-19T12:00:00Z',
    error_code: c.exit, is_bundle_control: c.bundle ?? false, category: 'intel-driven',
    defender_detected: false, defender_stage_detected: false, defender_prevented: false,
    crowdstrike_detected: false, crowdstrike_stage_detected: false, crowdstrike_prevented: false,
    ...(c.flags ?? {}),
  } as EnrichedTestExecution;
}

describe('classifyExecution with a person\'s confirmation (twin of the backend)', () => {
  it.each(CASES)('$name', (c) => {
    expect(classifyExecution(toExec(c))).toBe(c.expected);
  });

  // The mark every label of such a result carries. The server decides it with its own copy of the rule
  // (`confirmedChange`), over the same table with the same column.
  it.each(CASES)('$name: says whether a person\'s confirmation is why', (c) => {
    expect(confirmedOutcome(toExec(c))).toBe(c.mark ?? null);
  });
});

describe('confirmedOutcome', () => {
  it('is set only where the EDRs\' own evidence would give another outcome', () => {
    expect(confirmedOutcome(toExec({ exit: 999, bundle: true, flags: STOPPED }))).toBe('prevented');
    expect(confirmedOutcome(toExec({ exit: 101, flags: ALERTED }))).toBe('detected');
    // An EDR alert names the stage, and a person confirmed that it was stopped: Prevented rests on the person.
    expect(confirmedOutcome(toExec({ exit: 999, bundle: true, flags: { ...STOPPED, defender_stage_detected: true } }))).toBe('prevented');
    // An EDR's own evidence gives the same outcome: nothing rests on the person.
    expect(confirmedOutcome(toExec({ exit: 999, bundle: true, flags: { ...STOPPED, defender_stage_detected: true, defender_stage_prevented: true } }))).toBeNull();
    expect(confirmedOutcome(toExec({ exit: 101, flags: { ...ALERTED, crowdstrike_detected: true } }))).toBeNull();
    // Outcomes a confirmation never gives.
    expect(confirmedOutcome(toExec({ exit: 126, bundle: true, flags: STOPPED }))).toBeNull();
    expect(confirmedOutcome(toExec({ exit: 101, bundle: true, flags: ALERTED }))).toBeNull();
    expect(confirmedOutcome(toExec({ exit: 101 }))).toBeNull();
  });
});

describe('labels of an outcome that rests on a confirmation', () => {
  const mark = () => screen.queryByTestId('confirmed-mark');

  it.each([false, true])('a stage row says so (compact: %s)', (compact) => {
    render(<ExecResultLabel exec={toExec({ exit: 999, bundle: true, flags: STOPPED })} compact={compact} />);
    expect(screen.getByText('Prevented')).toBeInTheDocument();
    expect(mark()).toHaveTextContent(CONFIRMED_MARK);
  });

  it('a confirmed alert on a standalone run says so', () => {
    render(<ExecResultLabel exec={toExec({ exit: 101, flags: ALERTED })} />);
    expect(screen.getByText('Detected')).toBeInTheDocument();
    expect(mark()).toHaveTextContent(CONFIRMED_MARK);
  });

  it('never borrows an EDR\'s action for a stop a person confirmed', () => {
    // Defender's bundle-wide action is on the row; the stop itself is the person's.
    render(<ExecResultLabel exec={toExec({ exit: 999, bundle: true, flags: { ...STOPPED, defender_stage_detected: true, defender_stage_prevented: false, defender_prevention_action: 'quarantined' } })} />);
    expect(screen.getByText('Prevented')).toBeInTheDocument();
    expect(screen.queryByText(/quarantined/i)).toBeNull();
    expect(mark()).not.toBeNull();
  });

  it('an EDR\'s own outcome carries no mark', () => {
    render(<ExecResultLabel exec={toExec({ exit: 999, bundle: true, flags: { defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' } })} />);
    expect(screen.getByText('Prevented (blocked)')).toBeInTheDocument();
    expect(mark()).toBeNull();
    render(<ExecResultLabel exec={toExec({ exit: 101, flags: { crowdstrike_detected: true } })} />);
    expect(mark()).toBeNull();
  });

  const group = (over: Partial<BundleGroup>): BundleGroup => ({
    type: 'bundle', key: 'k', bundle_id: 'b', bundle_name: 'Chain', hostname: 'h', timestamp: '2026-12-19T12:00:00Z',
    controls: [], protectedCount: 0, unprotectedCount: 1, totalCount: 2, category: 'intel-driven', ...over,
  });

  it.each<[string, Partial<BundleGroup>, string, boolean]>([
    ['a run a person confirmed as stopped', { confirmedPrevented: true, confirmedDetected: true }, 'Prevented', true],
    ['a run whose alert a person confirmed', { confirmedDetected: true }, 'Detected', true],
    ['a run an EDR stopped, also confirmed', { confirmedPrevented: true, defenderPrevented: true }, 'Prevented', false],
    ['a run an EDR alerted on, where a person confirmed the stop', { confirmedPrevented: true, defenderDetected: true }, 'Prevented', true],
    ['a run with a blocked stage, also confirmed', { protectedCount: 1, confirmedPrevented: true }, 'Protected', false],
    ['a run nobody confirmed', { defenderDetected: true }, 'Detected', false],
  ])('the run label: %s', (_name, over, label, marked) => {
    render(<BundleResultLabel group={group(over)} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(mark() !== null).toBe(marked);
  });
});

describe('the stage verdict of an outcome that rests on a confirmation', () => {
  it('is never worded as an EDR\'s report', () => {
    const stopped = stageVerdict(toExec({ exit: 999, bundle: true, flags: STOPPED }), []);
    expect(stopped).toEqual({
      kind: 'prevented',
      title: 'Stopped by a control: confirmed by a person.',
      body: 'A person confirmed this from the run\'s reading. The rules alone do not read this stage as stopped.',
    });
    // An EDR's alert on the stage is named as an alert, never as what stopped it.
    const alerted = stageVerdict(toExec({ exit: 999, bundle: true, flags: { ...STOPPED, defender_stage_detected: true, defender_stage_prevented: false, defender_prevention_action: 'quarantined' } }), []);
    expect(alerted.title).toBe('Stopped by a control: confirmed by a person.');
    expect(alerted.body).toBe('A person confirmed this from the run\'s reading. The rules alone do not read this stage as stopped. Defender raised an alert naming this stage\'s binary.');
    expect(alerted.body).not.toMatch(/quarantined|reports it/);
  });

  it('words a confirmed alert as a person\'s, and leaves an EDR\'s own wording alone', () => {
    expect(stageVerdict(toExec({ exit: 101, flags: ALERTED }), [])).toEqual({
      kind: 'detected',
      title: 'Ran to completion. An alert on the run was raised: confirmed by a person.',
      body: 'A person confirmed from the run\'s reading that an alert was raised and did not stop the test. The rules alone found no alert that names it.',
    });
    expect(stageVerdict(toExec({ exit: 101, flags: { ...ALERTED, defender_detected: true } }), []).title).toBe('Ran to completion. An EDR alerted but did not stop it.');
    expect(stageVerdict(toExec({ exit: 999, bundle: true, flags: { defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' } }), []).title)
      .toBe('Ran, then an EDR stopped it.');
  });
});

// Every other place that words the same outcome: none of them may read as the rules' own.
describe('the other labels of an outcome that rests on a confirmation', () => {
  const stopped = () => toExec({ exit: 999, bundle: true, flags: STOPPED });
  const byEdr = () => toExec({ exit: 999, bundle: true, flags: { defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' } });
  const ran = () => toExec({ exit: 101, bundle: true });

  it('the exported file says so in the Result cell, and only there', () => {
    expect(getCellValue(stopped(), 'result')).toBe('Prevented (confirmed by a person)');
    expect(getCellValue(toExec({ exit: 101, flags: ALERTED }), 'result')).toBe('Detected (confirmed by a person)');
    expect(getCellValue(byEdr(), 'result')).toBe('Prevented');
    expect(getCellValue(ran(), 'result')).toBe('Unprotected');
  });

  it('the run\'s results line says how many of a count a person confirmed', () => {
    expect(stageOutcomeCounts([stopped(), ran()])).toBe('1 prevented (confirmed by a person) · 1 unprotected');
    expect(stageOutcomeCounts([stopped(), byEdr(), ran()])).toBe('2 prevented (1 confirmed by a person) · 1 unprotected');
    expect(stageOutcomeCounts([byEdr(), ran()])).toBe('1 prevented · 1 unprotected');
  });

  it('the stage squares say so in each mark\'s label', () => {
    expect(stageSquareMarks([ran(), stopped()]).map((m) => m.label)).toEqual(['unprotected', 'prevented (confirmed by a person)']);
    expect(stageSquareMarks([byEdr()]).map((m) => m.label)).toEqual(['prevented']);
  });

  it('the attack chain strip says so on the node and in its name', () => {
    render(<AttackChainStrip stages={[ran(), stopped()]} selectedIndex={null} onSelect={() => {}} />);
    expect(screen.getByRole('button', { name: 'Stage 2, n: Prevented (confirmed by a person)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stage 1, n: Unprotected' })).toBeInTheDocument();
    expect(screen.getAllByTestId('confirmed-mark')).toHaveLength(1);
  });
});

// Exit 260 is "not run" in the stage view. A 260 stage a person confirmed as stopped is counted as stopped by
// the run label and the score, so the stage view must not say "not tested, so it isn't scored as protected".
describe('a stage blocked before launch (260) that a person confirmed as stopped', () => {
  const confirmed260 = () => toExec({ exit: 260, bundle: true, flags: STOPPED });

  it('reads as stopped in every stage label, with the mark', () => {
    expect(stageKind(confirmed260())).toBe('prevented');
    expect(stageVerdict(confirmed260(), []).title).toBe('Stopped by a control: confirmed by a person.');
    expect(stageOutcomeCounts([confirmed260()])).toBe('1 prevented (confirmed by a person)');
    render(<StageOutcomeLabel exec={confirmed260()} />);
    expect(screen.getByText('Prevented')).toBeInTheDocument();
    expect(screen.getByTestId('confirmed-mark')).toBeInTheDocument();
  });

  it('leaves every other 260 stage as it was: not run', () => {
    const plain = toExec({ exit: 260, bundle: true });
    const byEdr = toExec({ exit: 260, bundle: true, flags: { defender_stage_detected: true, defender_stage_prevented: true } });
    expect(stageKind(plain)).toBe('not-run');
    expect(stageKind(byEdr)).toBe('not-run');
    expect(stageVerdict(plain, []).kind).toBe('not-run');
    expect(stageOutcomeCounts([plain, byEdr])).toBe('2 not run');
  });
});

// A confirmed proposal that takes protection away. The EDR's flags are still on the row, so every label that
// words the outcome must follow the rule and say whose judgment the lower outcome is.
describe('an outcome lowered by evidence a person set aside', () => {
  const mark = () => screen.queryByTestId('confirmed-mark');
  const stoppedByEdr = (aside: Record<string, unknown> = {}) => toExec({ exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...aside } });
  const alertedRun = (aside: Record<string, unknown> = {}) => toExec({ exit: 101, flags: { defender_detected: true, ...aside } });

  it('confirmedOutcome names what was set aside, only where it changes the outcome', () => {
    expect(confirmedOutcome(stoppedByEdr(NOT_PREVENTED))).toBe('not_prevented');
    expect(confirmedOutcome(stoppedByEdr(NOT_DETECTED))).toBe('not_detected');
    expect(confirmedOutcome(alertedRun(NOT_DETECTED))).toBe('not_detected');
    // The same run's other stages, where there was nothing to take away.
    expect(confirmedOutcome(toExec({ exit: 101, bundle: true, flags: NOT_DETECTED }))).toBeNull();
    expect(confirmedOutcome(alertedRun(NOT_PREVENTED))).toBeNull();
    expect(confirmedOutcome(toExec({ exit: 126, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...NOT_DETECTED } }))).toBeNull();
    expect(confirmedOutcome(stoppedByEdr())).toBeNull();
  });

  it.each<[string, EnrichedTestExecution, string]>([
    ['prevention set aside', stoppedByEdr(NOT_PREVENTED), 'Detected'],
    ['all evidence set aside on a stage that errored', stoppedByEdr(NOT_DETECTED), 'Inconclusive'],
    ['the alert set aside on a run that ran to the end', alertedRun(NOT_DETECTED), 'Unprotected'],
  ])('the row label follows and carries the mark: %s', (_name, exec, label) => {
    render(<ExecResultLabel exec={exec} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByText(/blocked/i)).toBeNull();
    expect(mark()).toHaveTextContent(CONFIRMED_MARK);
  });

  it('a row the set-aside does not change carries no mark', () => {
    render(<ExecResultLabel exec={toExec({ exit: 101, bundle: true, flags: NOT_DETECTED })} />);
    expect(screen.getByText('Unprotected')).toBeInTheDocument();
    expect(mark()).toBeNull();
  });

  it('the stage verdict says the EDR acted and a person confirmed it does not count', () => {
    expect(stageVerdict(stoppedByEdr(NOT_PREVENTED), [])).toEqual({
      kind: 'detected',
      title: 'An EDR alerted. Its action is not counted: confirmed by a person.',
      body: 'Defender raised an alert naming this stage\'s binary. An EDR recorded an action on this run. A person confirmed from the run\'s reading that it did not stop the test, so it is not counted.',
    });
    const errored = stageVerdict(toExec({ exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...NOT_DETECTED }, }), []);
    expect(errored.kind).toBe('inconclusive');
    expect(errored.title).toBe('Not scored: the stage ended with an error. The EDR evidence is not counted: confirmed by a person.');
    // Never "Defender reports it blocked it, which is the likely cause": a person confirmed it is not.
    expect(errored.body).not.toMatch(/likely cause|reports it/);
    expect(errored.body).toMatch(/they are not evidence of it, so they are not counted\.$/);
    expect(stageVerdict(alertedRun(NOT_DETECTED), [])).toEqual({
      kind: 'unprotected',
      title: 'Ran to completion with no block. The EDR alerts are not counted: confirmed by a person.',
      body: 'EDR alerts were matched to this run. A person confirmed from the run\'s reading that they are not evidence of it, so they are not counted.',
    });
    // Never "no alert": there was one.
    expect(stageVerdict(alertedRun(NOT_DETECTED), []).title).not.toMatch(/no alert/);
    // A stage of the run with nothing to take away keeps its own words.
    expect(stageVerdict(toExec({ exit: 101, bundle: true, flags: NOT_DETECTED }), []).title).toBe('Ran to completion with no block and no alert.');
  });

  it('the exported file, the results line, the squares and the chain strip say so', () => {
    const ran = toExec({ exit: 101, bundle: true, flags: NOT_PREVENTED });
    expect(getCellValue(stoppedByEdr(NOT_PREVENTED), 'result')).toBe('Detected (confirmed by a person)');
    expect(getCellValue(alertedRun(NOT_DETECTED), 'result')).toBe('Unprotected (confirmed by a person)');
    expect(stageOutcomeCounts([ran, stoppedByEdr(NOT_PREVENTED)])).toBe('1 detected (confirmed by a person) · 1 unprotected');
    expect(stageSquareMarks([ran, stoppedByEdr(NOT_PREVENTED)]).map((m) => m.label)).toEqual(['unprotected', 'detected (confirmed by a person)']);
    render(<AttackChainStrip stages={[ran, stoppedByEdr(NOT_PREVENTED)]} selectedIndex={null} onSelect={() => {}} />);
    expect(screen.getByRole('button', { name: 'Stage 2, n: Detected (confirmed by a person)' })).toBeInTheDocument();
    expect(screen.getAllByTestId('confirmed-mark')).toHaveLength(1);
  });

  it('a stage blocked before launch (260) stays not run, with no mark', () => {
    const blocked = toExec({ exit: 260, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...NOT_DETECTED } });
    expect(stageKind(blocked)).toBe('not-run');
    expect(stageVerdict(blocked, []).kind).toBe('not-run');
    expect(stageOutcomeCounts([blocked])).toBe('1 not run');
    expect(stageSquareMarks([blocked]).map((m) => m.label)).toEqual(['stage not run']);
  });

  const group = (over: Partial<BundleGroup>): BundleGroup => ({
    type: 'bundle', key: 'k', bundle_id: 'b', bundle_name: 'Chain', hostname: 'h', timestamp: '2026-12-19T12:00:00Z',
    controls: [], protectedCount: 0, unprotectedCount: 1, totalCount: 2, category: 'intel-driven', ...over,
  });

  it('the server\'s group keeps what it says was set aside on its way to the list', () => {
    const rep = toExec({ exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...NOT_DETECTED } });
    const server = {
      groupKey: 'g', type: 'bundle', representative: rep, members: [rep], protectedCount: 0, unprotectedCount: 1, totalCount: 2,
      defenderDetected: false, defenderPrevented: false, confirmedNotPrevented: true, confirmedNotDetected: true,
    } as Parameters<typeof mapGroupsToDisplayRows>[0][number];
    const [row] = mapGroupsToDisplayRows([server]);
    expect(row).toMatchObject({ type: 'bundle', confirmedNotPrevented: true, confirmedNotDetected: true, defenderDetected: false });
    render(<BundleResultLabel group={row as BundleGroup} />);
    expect(screen.getByText('Unprotected')).toBeInTheDocument();
    expect(mark()).toHaveTextContent(CONFIRMED_MARK);
    // A group with nothing set aside gets no such key.
    const [plain] = mapGroupsToDisplayRows([{ ...server, confirmedNotPrevented: undefined, confirmedNotDetected: undefined }]);
    expect(Object.keys(plain).filter((k) => k.startsWith('confirmedNot'))).toEqual([]);
  });

  // The server's rollups already leave the set-aside evidence out; the two extra keys say that some was.
  it.each<[string, Partial<BundleGroup>, string, boolean]>([
    ['prevention set aside, the alert still counted', { defenderDetected: true, defenderPrevented: false, confirmedNotPrevented: true }, 'Detected', true],
    ['all evidence set aside', { defenderDetected: false, defenderPrevented: false, confirmedNotPrevented: true, confirmedNotDetected: true }, 'Unprotected', true],
    ['all evidence set aside, no stage ran to the end', { unprotectedCount: 0, confirmedNotPrevented: true, confirmedNotDetected: true }, 'Inconclusive', true],
    ['a run the test saw blocked is out of reach', { protectedCount: 1, confirmedNotPrevented: true, confirmedNotDetected: true }, 'Protected', false],
    ['nothing set aside', { defenderDetected: true }, 'Detected', false],
  ])('the run label: %s', (_name, over, label, marked) => {
    render(<BundleResultLabel group={group(over)} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(mark() !== null).toBe(marked);
  });
});
