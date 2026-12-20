import { describe, it, expect, vi } from 'vitest';

// A person's confirmation as an evidence source, at the level of the rules
// themselves, with confirming mocked on: the per-stage rule in code and as
// Elasticsearch filters (which must agree), the run rollup, and the task-level
// verdict with its wording. The vendor rules' own golden table
// (reports/__tests__/stageOutcome.test.ts) is untouched and runs with the
// switch off.

vi.mock('../../readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../readings/config.js')>()),
  confirmationAvailable: () => true,
}));

const { OUTCOME_FILTERS, STAGE_OUTCOMES, classifyStage, rollupEdrFlags, stagePreventedBy } = await import('../../reports/stageOutcome.js');
const { cellVerdict } = await import('../verdict.js');
const vendors = await import('../vendors.js');
const { matches } = await import('../../analytics/__tests__/helpers/inMemoryEs.js');
type StageOutcome = import('../../../types/reports.js').StageOutcome;

const STOPPED = { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true };
const ALERTED = { confirmed_detected: true };

interface Case { name: string; exit?: number; bundle?: boolean; flags?: Record<string, unknown>; expected: StageOutcome }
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

const nested = (c: Omit<Case, 'expected'>) => ({
  event: c.exit === undefined ? {} : { ERROR: c.exit },
  f0rtika: { test_uuid: 'u', test_name: 'n', category: 'intel-driven', ...(c.bundle ? { is_bundle_control: true } : {}), ...(c.flags ?? {}) },
});
const flat = (c: Case): Record<string, unknown> => ({
  ...(c.exit === undefined ? {} : { 'event.ERROR': c.exit }),
  'f0rtika.category': 'intel-driven',
  ...(c.bundle ? { 'f0rtika.is_bundle_control': true } : {}),
  ...Object.fromEntries(Object.entries(c.flags ?? {}).map(([k, v]) => [`f0rtika.${k}`, v])),
});

describe('the per-stage rule with a person\'s confirmation', () => {
  it.each(CASES)('$name', (c) => {
    expect(classifyStage(nested(c))).toBe(c.expected);
  });

  it.each(CASES)('$name: exactly one filter matches, the classified one', (c) => {
    expect(STAGE_OUTCOMES.filter((k) => matches(OUTCOME_FILTERS[k], flat(c)))).toEqual([c.expected]);
  });

  it('the own-detection rule agrees in code and as a clause', () => {
    for (const c of CASES) {
      const doc = flat(c);
      expect([c.name, vendors.hasOwnEdrDetection((f) => doc[f] === true)]).toEqual([c.name, matches(vendors.edrOwnDetectedClause(), doc)]);
    }
  });
});

describe('the evidence source list', () => {
  it('adds the confirmation after the vendors, and gives it no prevention action', () => {
    expect(vendors.evidenceSourceKeys()).toEqual([...vendors.EDR_VENDOR_KEYS, 'confirmed']);
    expect(vendors.edrFlagSourceFields().filter((f) => f.includes('confirmed'))).toEqual([
      'f0rtika.confirmed_detected', 'f0rtika.confirmed_stage_detected', 'f0rtika.confirmed_prevented', 'f0rtika.confirmed_stage_prevented',
    ]);
    expect(vendors.edrDetectedTerms()).toContainEqual({ term: { 'f0rtika.confirmed_detected': true } });
    expect(vendors.edrPreventedTerms()).toContainEqual({ term: { 'f0rtika.confirmed_prevented': true } });
    // The registry of vendors itself is what it was: a confirmation is no vendor.
    expect(vendors.EDR_VENDOR_KEYS).not.toContain('confirmed');
    expect(vendors.EDR_VENDORS.map((v) => v.key)).toEqual([...vendors.EDR_VENDOR_KEYS]);
  });

  it('rolls a run up with the confirmation beside the vendors', () => {
    const run = [nested({ name: '', exit: 101, bundle: true }), nested({ name: '', exit: 999, bundle: true, flags: STOPPED })];
    expect(rollupEdrFlags(run)).toMatchObject({ confirmedDetected: true, confirmedPrevented: true, defenderDetected: false, defenderPrevented: false });
    expect(stagePreventedBy(run[1], 'confirmed')).toBe(true);
    expect(stagePreventedBy(nested({ name: '', exit: 101, bundle: true, flags: STOPPED }), 'confirmed')).toBe(false);
  });
});

describe('the task-level verdict with a person\'s confirmation', () => {
  const controls = [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999 }];
  const docs = (second: Record<string, unknown>, first: Record<string, unknown> = {}) => new Map<string, Record<string, unknown>>([
    ['t1::S1', { event: { ERROR: 101 }, f0rtika: { is_bundle_control: true, category: 'intel-driven', ...first } }],
    ['t1::S2', { event: { ERROR: 999 }, f0rtika: { is_bundle_control: true, category: 'intel-driven', ...second } }],
  ]);
  const judge = (map: Map<string, Record<string, unknown>>) => cellVerdict({
    taskId: 't1', exitCode: 101, error: null, stderrTail: null, category: 'intel-driven', controls, edr: { status: 'ok', docs: map },
  });

  it('reads Prevented, says a person confirmed it and names no product', () => {
    const v = judge(docs(STOPPED));
    expect(v).toMatchObject({
      state: 'prevented', confirmed: 'prevented',
      reason: 'Stopped by a control during stage 2 (S2): confirmed by a person from the run\'s reading, not by the rules.',
      edr: 'confirmed by a person: stopped by a control',
    });
    expect(v.stages.map((s) => s.outcome)).toEqual(['unprotected', 'prevented']);
  });

  it('reads Detected for a confirmed alert on the run', () => {
    const v = judge(docs(ALERTED, ALERTED));
    expect(v).toMatchObject({
      state: 'detected', confirmed: 'detected',
      reason: 'An alert on the run was raised and did not stop the test: confirmed by a person from the run\'s reading, not by the rules. Stage 2 (S2) reported no verdict (999: did not complete, cause not established).',
      edr: 'confirmed by a person: alert raised',
    });
  });

  it('lets an EDR\'s own evidence name the verdict where it reaches the same state', () => {
    const both = judge(docs({ ...STOPPED, defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' }));
    expect(both).toMatchObject({ state: 'prevented', reason: 'Defender prevented it (blocked) during stage 2 (S2).', edr: 'Defender: prevented (blocked)' });
    expect(both.confirmed).toBeUndefined();
    // An EDR alert that did not stop it, and a person's confirmation that a control did.
    const mixed = judge(docs(STOPPED, { defender_detected: true, defender_stage_detected: true }));
    expect(mixed).toMatchObject({ state: 'prevented', confirmed: 'prevented', edr: 'Defender: alert raised; confirmed by a person: stopped by a control' });
  });

  it('never outranks a stage the test itself saw blocked', () => {
    const blocked = cellVerdict({
      taskId: 't1', exitCode: 126, error: null, stderrTail: null, category: 'intel-driven',
      controls: [{ control_id: 'S1', exit_code: 126 }, { control_id: 'S2', exit_code: 999 }],
      edr: { status: 'ok', docs: new Map([['t1::S1', { event: { ERROR: 126 }, f0rtika: { is_bundle_control: true } }], ['t1::S2', { event: { ERROR: 999 }, f0rtika: { is_bundle_control: true, ...STOPPED } }]]) },
    });
    expect(blocked.state).toBe('protected');
    expect(blocked.confirmed).toBeUndefined();
  });

  it('a standalone test confirmed as stopped reads Prevented', () => {
    const v = cellVerdict({
      taskId: 't2', exitCode: 999, error: null, stderrTail: null, category: 'intel-driven', controls: null,
      edr: { status: 'ok', docs: new Map([['t2', { event: { ERROR: 999 }, f0rtika: { ...STOPPED } }]]) },
    });
    expect(v).toMatchObject({ state: 'prevented', confirmed: 'prevented', reason: 'Stopped by a control: confirmed by a person from the run\'s reading, not by the rules.' });
  });
});
