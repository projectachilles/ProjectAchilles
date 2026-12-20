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

const { EDR_PREVENTED_ERROR_STAGE, OUTCOME_FILTERS, STAGE_OUTCOMES, classifyStage, confirmedChange, rollupEdrFlags, scoredByVendorsAloneClause, stagePreventedBy } = await import('../../reports/stageOutcome.js');
const { cellVerdict } = await import('../verdict.js');
const vendors = await import('../vendors.js');
const { matches } = await import('../../analytics/__tests__/helpers/inMemoryEs.js');
type StageOutcome = import('../../../types/reports.js').StageOutcome;

const STOPPED = { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true };
const ALERTED = { confirmed_detected: true };
// Evidence a person set aside (a confirmed proposal that takes protection away), as the writer puts it on every document of the run.
const NOT_PREVENTED = { confirmed_not_prevented: true };
const NOT_DETECTED = { confirmed_not_prevented: true, confirmed_not_detected: true };
// What an EDR's own alert leaves on a stage it stopped, and on a standalone test it stopped.
const EDR_STOPPED_STAGE = { defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' };
const EDR_STOPPED = { defender_detected: true, defender_prevented: true, defender_prevention_action: 'blocked' };

/** `mark`: what a person's confirmation changed on the result, when it is why the result reads as it does (none otherwise). */
interface Case { name: string; exit?: number; bundle?: boolean; flags?: Record<string, unknown>; expected: StageOutcome; mark?: 'prevented' | 'detected' | 'not_prevented' | 'not_detected' }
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

  // The mark every label of such a result carries. The console decides it with its own copy of the rule
  // (`confirmedOutcome`), over the same table with the same column.
  it.each(CASES)('$name: says whether a person\'s confirmation is why', (c) => {
    expect(confirmedChange(nested(c))).toBe(c.mark ?? null);
    expect(confirmedChange(flat(c))).toBe(c.mark ?? null);
  });

  it('the scored results and the ones the EDRs alone would score differ only through a confirmation', () => {
    const scoredByRules = { bool: { should: [{ terms: { 'event.ERROR': [101, 105, 126, 127] } }, EDR_PREVENTED_ERROR_STAGE], minimum_should_match: 1 } };
    const scored = (doc: Record<string, unknown>) => ({ rules: matches(scoredByRules, doc), edrsAlone: matches(scoredByVendorsAloneClause(), doc) });
    const stage = (flags: Record<string, unknown>, exit = 999) => scored(flat({ name: '', exit, bundle: true, flags, expected: 'prevented' }));
    // A stage confirmed as stopped is scored by the rules alone, whatever run-wide flags an EDR left on it.
    expect(stage(STOPPED)).toEqual({ rules: true, edrsAlone: false });
    expect(stage({ ...STOPPED, ...EDR_STOPPED })).toEqual({ rules: true, edrsAlone: false });
    // An EDR's stop that a person set aside is scored by the EDRs alone.
    expect(stage({ ...EDR_STOPPED_STAGE, ...NOT_PREVENTED })).toEqual({ rules: false, edrsAlone: true });
    expect(stage({ ...EDR_STOPPED_STAGE, ...NOT_DETECTED })).toEqual({ rules: false, edrsAlone: true });
    // An older document: a stage alert with an action and no stage prevention flag is the EDR's own stop.
    expect(stage({ defender_stage_detected: true, defender_prevention_action: 'blocked' })).toEqual({ rules: true, edrsAlone: true });
    expect(stage({ ...STOPPED, defender_stage_detected: true, defender_stage_prevented: false, defender_prevention_action: 'blocked' })).toEqual({ rules: true, edrsAlone: false });
    // Everything else is scored by both or by neither.
    expect(stage(EDR_STOPPED_STAGE)).toEqual({ rules: true, edrsAlone: true });
    expect(stage(EDR_STOPPED)).toEqual({ rules: false, edrsAlone: false });
    expect(stage(ALERTED)).toEqual({ rules: false, edrsAlone: false });
    expect(stage(STOPPED, 0)).toEqual({ rules: false, edrsAlone: false });
    for (const code of [101, 105, 126, 127]) expect(stage({ ...STOPPED, ...NOT_DETECTED }, code)).toEqual({ rules: true, edrsAlone: true });
    // And with no confirmation on a result the two never differ.
    for (const c of CASES.filter((k) => !Object.keys(k.flags ?? {}).some((f) => f.startsWith('confirmed_')))) {
      const both = scored(flat(c));
      expect([c.name, both.rules]).toEqual([c.name, both.edrsAlone]);
    }
  });

  it('the own-detection rule agrees in code and as a clause', () => {
    for (const c of CASES) {
      const doc = flat(c);
      expect([c.name, vendors.hasOwnEdrDetection((f) => doc[f] === true)]).toEqual([c.name, matches(vendors.edrOwnDetectedClause(), doc)]);
    }
  });

  it('the run-wide rules agree in code and as clauses, and leave out what a person set aside', () => {
    const any = (clauses: unknown[]) => ({ bool: { should: clauses, minimum_should_match: 1 } });
    for (const c of CASES) {
      const doc = flat(c);
      expect([c.name, vendors.hasEdrPrevention((f) => doc[f] === true)]).toEqual([c.name, matches(any(vendors.edrPreventedTerms()), doc)]);
    }
    const wide = (flags: Record<string, unknown>) => flat({ name: '', exit: 999, flags, expected: 'inconclusive' });
    const detected = (flags: Record<string, unknown>) => matches(any(vendors.edrDetectedTerms()), wide(flags));
    const prevented = (flags: Record<string, unknown>) => matches(any(vendors.edrPreventedTerms()), wide(flags));
    expect([detected(EDR_STOPPED), prevented(EDR_STOPPED)]).toEqual([true, true]);
    expect([detected({ ...EDR_STOPPED, ...NOT_PREVENTED }), prevented({ ...EDR_STOPPED, ...NOT_PREVENTED })]).toEqual([true, false]);
    expect([detected({ ...EDR_STOPPED, ...NOT_DETECTED }), prevented({ ...EDR_STOPPED, ...NOT_DETECTED })]).toEqual([false, false]);
    // As a must_not (the "no EDR saw it" side of the outcome filter) the set-aside run is on the silent side.
    expect(matches({ bool: { must_not: vendors.edrDetectedTerms() } }, wide({ ...EDR_STOPPED, ...NOT_DETECTED }))).toBe(true);
    expect(matches({ bool: { must_not: vendors.edrDetectedTerms() } }, wide(EDR_STOPPED))).toBe(false);
    expect(vendors.edrPreventionFields()).toEqual([...vendors.edrFlagSourceFields(['prevented']), 'f0rtika.confirmed_not_prevented', 'f0rtika.confirmed_not_detected']);
    expect(vendors.edrOwnDetectionFields()).toContain('f0rtika.confirmed_not_detected');
  });

  // Elasticsearch returns only the fields a reader asks for: a rule that reads the set-aside from a document
  // fetched without it would count the evidence all the same, and say nothing.
  it('every field list a rule is read from asks for the set-aside', async () => {
    const { SOURCE_FIELDS } = await import('../edr.js');
    expect(SOURCE_FIELDS).toEqual(expect.arrayContaining(['f0rtika.confirmed_not_prevented', 'f0rtika.confirmed_not_detected']));
    // Whatever a helper reads, its own field list fetches: read each rule from a document cut down to that list.
    const doc: Record<string, unknown> = { 'f0rtika.defender_detected': true, 'f0rtika.defender_prevented': true, 'f0rtika.confirmed_not_prevented': true, 'f0rtika.confirmed_not_detected': true };
    const cut = (fields: string[]) => (f: string) => fields.includes(f) && doc[f] === true;
    expect(vendors.hasOwnEdrDetection(cut(vendors.edrOwnDetectionFields()))).toBe(false);
    expect(vendors.hasEdrPrevention(cut(vendors.edrPreventionFields()))).toBe(false);
    expect(vendors.hasEdrPrevention(cut(vendors.edrFlagSourceFields(['prevented'])))).toBe(true);
  });
});

describe('the evidence source list', () => {
  it('adds the confirmation after the vendors, and gives it no prevention action', () => {
    expect(vendors.evidenceSourceKeys()).toEqual([...vendors.EDR_VENDOR_KEYS, 'confirmed']);
    expect(vendors.edrFlagSourceFields().filter((f) => f.includes('confirmed'))).toEqual([
      'f0rtika.confirmed_detected', 'f0rtika.confirmed_stage_detected', 'f0rtika.confirmed_prevented', 'f0rtika.confirmed_stage_prevented',
    ]);
    // Each term is held to documents where a person did not set that evidence aside.
    expect(vendors.edrDetectedTerms()).toContainEqual({
      bool: { filter: [{ term: { 'f0rtika.confirmed_detected': true } }], must_not: [{ term: { 'f0rtika.confirmed_not_detected': true } }] },
    });
    expect(vendors.edrPreventedTerms()).toContainEqual({
      bool: {
        filter: [{ term: { 'f0rtika.confirmed_prevented': true } }],
        must_not: [{ term: { 'f0rtika.confirmed_not_prevented': true } }, { term: { 'f0rtika.confirmed_not_detected': true } }],
      },
    });
    expect(vendors.edrDetectedTerms()).toHaveLength(vendors.EDR_VENDOR_KEYS.length + 1);
    expect(vendors.setAsideFields()).toEqual(['f0rtika.confirmed_not_prevented', 'f0rtika.confirmed_not_detected']);
    expect(vendors.setAsideFields('detection')).toEqual(['f0rtika.confirmed_not_detected']);
    // The registry of vendors itself is what it was: a confirmation is no vendor.
    expect(vendors.EDR_VENDOR_KEYS).not.toContain('confirmed');
    expect(vendors.EDR_VENDORS.map((v) => v.key)).toEqual([...vendors.EDR_VENDOR_KEYS]);
  });

  it('rolls a run up without the evidence a person set aside, and says that some was', () => {
    const run = (aside: Record<string, unknown>) => [
      nested({ name: '', exit: 101, bundle: true, flags: { defender_detected: true, ...aside } }),
      nested({ name: '', exit: 999, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...aside } }),
    ];
    expect(rollupEdrFlags(run({}))).toMatchObject({ defenderDetected: true, defenderPrevented: true });
    expect(rollupEdrFlags(run({}))).not.toHaveProperty('confirmedNotPrevented');
    expect(rollupEdrFlags(run(NOT_PREVENTED))).toMatchObject({ defenderDetected: true, defenderPrevented: false, confirmedNotPrevented: true });
    expect(rollupEdrFlags(run(NOT_PREVENTED))).not.toHaveProperty('confirmedNotDetected');
    expect(rollupEdrFlags(run(NOT_DETECTED))).toMatchObject({ defenderDetected: false, defenderPrevented: false, confirmedNotPrevented: true, confirmedNotDetected: true });
    expect(stagePreventedBy(run(NOT_PREVENTED)[1], 'defender')).toBe(false);
  });

  // The run's label carries "confirmed by a person" from these two keys, and the task verdict names a lowering
  // only where it changed the verdict: the fields alone, on a run whose EDR flags have gone, change nothing.
  it('says evidence was set aside only where that changed the rollup', () => {
    const bare = (aside: Record<string, unknown>, second: Record<string, unknown> = {}) => [
      nested({ name: '', exit: 101, bundle: true, flags: { ...aside } }),
      nested({ name: '', exit: 999, bundle: true, flags: { ...second, ...aside } }),
    ];
    for (const aside of [NOT_PREVENTED, NOT_DETECTED]) {
      const rollup = rollupEdrFlags(bare(aside));
      expect(rollup).not.toHaveProperty('confirmedNotPrevented');
      expect(rollup).not.toHaveProperty('confirmedNotDetected');
    }
    // An alert with no action: setting prevention aside takes nothing away.
    const alertOnly = rollupEdrFlags(bare(NOT_PREVENTED, { defender_detected: true, defender_stage_detected: true }));
    expect(alertOnly).toMatchObject({ defenderDetected: true, defenderPrevented: false });
    expect(alertOnly).not.toHaveProperty('confirmedNotPrevented');
    // A stage that ran to the end is never Prevented, so an action recorded on it is nothing to set aside either.
    const completed = rollupEdrFlags([nested({ name: '', exit: 101, bundle: true, flags: { ...EDR_STOPPED_STAGE, ...NOT_PREVENTED } })]);
    expect(completed).not.toHaveProperty('confirmedNotPrevented');
    // One EDR's alert set aside while another source still... every source is set aside alike: both go.
    const two = rollupEdrFlags(bare(NOT_DETECTED, { defender_detected: true, sentinelone_detected: true }));
    expect(two).toMatchObject({ defenderDetected: false, sentineloneDetected: false, confirmedNotDetected: true });
    expect(two).not.toHaveProperty('confirmedNotPrevented');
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

describe('the task-level verdict with evidence a person set aside', () => {
  const controls = [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999 }];
  const staged = (aside: Record<string, unknown>, second: Record<string, unknown> = EDR_STOPPED_STAGE, first: Record<string, unknown> = { defender_detected: true }) =>
    cellVerdict({
      taskId: 't1', exitCode: 101, error: null, stderrTail: null, category: 'intel-driven', controls,
      edr: {
        status: 'ok',
        docs: new Map<string, Record<string, unknown>>([
          ['t1::S1', { event: { ERROR: 101 }, f0rtika: { is_bundle_control: true, category: 'intel-driven', ...first, ...aside } }],
          ['t1::S2', { event: { ERROR: 999 }, f0rtika: { is_bundle_control: true, category: 'intel-driven', ...second, ...aside } }],
        ]),
      },
    });

  it('the rules alone: Defender prevented it', () => {
    expect(staged({})).toMatchObject({ state: 'prevented', reason: 'Defender prevented it (blocked) during stage 2 (S2).' });
    expect(staged({}).confirmed).toBeUndefined();
  });

  it('prevention set aside: Detected, and the verdict says a person confirmed the action did not stop it', () => {
    const v = staged(NOT_PREVENTED);
    expect(v).toMatchObject({
      state: 'detected', confirmed: 'not_prevented',
      reason: 'Defender raised an alert; it did not stop the test. '
        + 'An EDR recorded an action on this run; a person confirmed from the run\'s reading that it did not stop the test, and it is not counted.',
      edr: 'Defender: alert raised; confirmed by a person: an EDR\'s action did not stop it',
    });
    expect(v.stages.map((s) => s.outcome)).toEqual(['unprotected', 'detected']);
  });

  it('all evidence set aside: Unprotected, never "No EDR alert matched"', () => {
    const v = staged(NOT_DETECTED);
    expect(v).toMatchObject({
      state: 'unprotected', confirmed: 'not_detected',
      reason: '1 of 2 stages ran without being blocked. Stage 2 (S2) reported no verdict (999: did not complete, cause not established). '
        + 'EDR alerts were matched to this run; a person confirmed from the run\'s reading that they are not evidence of it, and they are not counted.',
      edr: 'confirmed by a person: the EDR alerts are not evidence of this run',
    });
    expect(v.reason).not.toContain('No EDR alert matched');
    expect(v.stages.map((s) => s.outcome)).toEqual(['unprotected', 'inconclusive']);
  });

  it('all evidence set aside on a run where no stage ran to the end: no verdict', () => {
    const v = cellVerdict({
      taskId: 't3', exitCode: 999, error: null, stderrTail: null, category: 'intel-driven', controls: null,
      edr: { status: 'ok', docs: new Map([['t3', { event: { ERROR: 999 }, f0rtika: { ...EDR_STOPPED, ...NOT_DETECTED } }]]) },
    });
    expect(v).toMatchObject({ state: 'error', confirmed: 'not_detected' });
    expect(v.reason).toContain('they are not evidence of it');
  });

  it('a set-aside that changes nothing is not named: the rules give the same verdict without it', () => {
    // Only an alert, and only prevention set aside.
    const v = staged(NOT_PREVENTED, { defender_detected: true, defender_stage_detected: true });
    expect(v).toMatchObject({ state: 'detected', reason: 'Defender raised an alert; it did not stop the test.' });
    expect(v.confirmed).toBeUndefined();
    // No evidence at all.
    const none = staged(NOT_DETECTED, {}, {});
    expect(none.state).toBe('unprotected');
    expect(none.confirmed).toBeUndefined();
    expect(none.reason).toContain('No EDR alert matched.');
  });

  it('never reaches a stage the test itself saw blocked', () => {
    const v = cellVerdict({
      taskId: 't1', exitCode: 126, error: null, stderrTail: null, category: 'intel-driven',
      controls: [{ control_id: 'S1', exit_code: 126 }, { control_id: 'S2', exit_code: 999 }],
      edr: {
        status: 'ok',
        docs: new Map([
          ['t1::S1', { event: { ERROR: 126 }, f0rtika: { is_bundle_control: true, ...NOT_DETECTED } }],
          ['t1::S2', { event: { ERROR: 999 }, f0rtika: { is_bundle_control: true, ...EDR_STOPPED_STAGE, ...NOT_DETECTED } }],
        ]),
      },
    });
    expect(v.state).toBe('protected');
    expect(v.confirmed).toBeUndefined();
    expect(v.reason).toBe('Blocked at stage 1 (S1), exit 126. Stage 2 (S2) reported no verdict (999: did not complete, cause not established).');
  });

  it('a standalone test an EDR stopped, its action set aside, reads Detected', () => {
    const v = cellVerdict({
      taskId: 't2', exitCode: 999, error: null, stderrTail: null, category: 'intel-driven', controls: null,
      edr: { status: 'ok', docs: new Map([['t2', { event: { ERROR: 999 }, f0rtika: { ...EDR_STOPPED, ...NOT_PREVENTED } }]]) },
    });
    expect(v).toMatchObject({ state: 'detected', confirmed: 'not_prevented' });
  });
});
