import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BundleResultLabel, ExecResultLabel, classifyExecution, confirmedOutcome, getCellValue, type BundleGroup, type ExecutionOutcome } from '../shared';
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

interface Case { name: string; exit?: number; bundle?: boolean; flags?: Record<string, unknown>; expected: ExecutionOutcome }
const CASES: Case[] = [
  { name: 'a stage that did not complete, confirmed as stopped', exit: 999, bundle: true, flags: STOPPED, expected: 'prevented' },
  { name: 'a standalone test that did not complete, confirmed as stopped', exit: 999, flags: STOPPED, expected: 'prevented' },
  { name: 'a run blocked before launch (260), confirmed as stopped', exit: 260, flags: STOPPED, expected: 'prevented' },
  { name: 'a stage that did not complete, the run\'s alert confirmed (wide flag only)', exit: 999, bundle: true, flags: ALERTED, expected: 'inconclusive' },
  { name: 'a standalone test that ran, its alert confirmed', exit: 101, flags: ALERTED, expected: 'detected' },
  { name: 'a stage that ran, the run\'s alert confirmed (wide flag only)', exit: 101, bundle: true, flags: ALERTED, expected: 'unprotected' },
  { name: 'a stage that ran, with every confirmation flag: never Prevented', exit: 101, bundle: true, flags: STOPPED, expected: 'detected' },
  { name: 'a standalone test that ran, with every confirmation flag: never Prevented', exit: 101, flags: STOPPED, expected: 'detected' },
  { name: 'a stage that did not complete, with the run-wide flags only: the stage itself was not confirmed as stopped', exit: 999, bundle: true, flags: { confirmed_detected: true, confirmed_prevented: true }, expected: 'inconclusive' },
  { name: 'a blocked stage stays Protected', exit: 126, bundle: true, flags: STOPPED, expected: 'protected' },
  { name: 'a skipped stage stays skipped', exit: 0, bundle: true, flags: STOPPED, expected: 'skipped' },
  { name: 'a result with no exit code is never upgraded', flags: STOPPED, expected: 'inconclusive' },
  { name: 'a confirmation flag set to false counts for nothing', exit: 999, bundle: true, flags: { confirmed_stage_detected: false, confirmed_stage_prevented: false }, expected: 'inconclusive' },
  { name: 'a made-up prevention action on the confirmation counts for nothing', exit: 999, bundle: true, flags: { confirmed_stage_detected: true, confirmed_prevention_action: 'blocked' }, expected: 'detected' },
  { name: 'an EDR\'s own evidence still counts beside it', exit: 999, bundle: true, flags: { defender_stage_detected: true, defender_stage_prevented: true }, expected: 'prevented' },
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
