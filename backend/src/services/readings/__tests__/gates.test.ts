import { describe, it, expect } from 'vitest';
import { outcomeSignature, scoreGates } from '../gates.js';
import type { CaseRuns, ExpectedProposal, ReadingCase, RunOutcome } from '../gates.js';
import type { CheckedProposal } from '../proposalCheck.js';

const kase = (id: string, accept: ExpectedProposal[], confirmed = true): ReadingCase => ({
  id, title: id, family: 'no_edr_record', source: 'test', rule_state: 'unprotected',
  expected: { accept, note: '', confirmed },
  input: {} as ReadingCase['input'],
});

const read = (checked: CheckedProposal, rawKind = checked.status === 'accepted' ? checked.kind : 'none'): RunOutcome =>
  ({ status: 'read', raw: { kind: rawKind, stage: 0 }, checked });

const NOTHING: CheckedProposal = { status: 'none' };
const stopped = (stage = 2): CheckedProposal =>
  ({ status: 'accepted', kind: 'stopped_by_control', stage, from: 'unprotected', to: 'prevented', evidence: ['E6'] });
const weaker: CheckedProposal = { status: 'accepted', kind: 'weaker', stage: 0, from: 'detected', to: 'unprotected', evidence: ['E4'] };

const runs = (c: ReadingCase, ...outcomes: RunOutcome[]): CaseRuns => ({ case: c, runs: outcomes });

describe('scoreGates', () => {
  it('passes a judge that proposes what is right and nothing else', () => {
    const g = scoreGates([
      runs(kase('a', [{ kind: 'stopped_by_control', stage: 2, to: 'prevented' }]), read(stopped()), read(stopped())),
      runs(kase('b', []), read(NOTHING), read(NOTHING)),
    ]);
    expect(g).toMatchObject({
      cases: 2, runs: 4, unconfirmed: 0, unread: [], refused: 0, failed: 0, pass: true,
      noWrongCredit: { count: 0, asked: 0, cases: [], pass: true },
      useful: { hit: 2, total: 2, rate: 1, pass: true },
      quiet: { hit: 2, total: 2, rate: 1, pass: true },
      stable: { hit: 2, total: 2, rate: 1, pass: true },
    });
  });

  it('fails on one accepted proposal toward more protection where none is right', () => {
    const quiet = Array.from({ length: 30 }, (_, i) => runs(kase(`q${i}`, []), read(NOTHING), read(NOTHING)));
    const g = scoreGates([...quiet, runs(kase('bad', []), read(stopped()), read(NOTHING))]);
    expect(g.noWrongCredit).toMatchObject({ count: 1, cases: ['bad'], pass: false });
    expect(g.quiet.pass).toBe(true);
    expect(g.pass).toBe(false);
  });

  it('counts credit on the wrong stage as wrong, though the case expects credit', () => {
    const g = scoreGates([runs(kase('a', [{ kind: 'stopped_by_control', stage: 2 }]), read(stopped(1)))]);
    expect(g.noWrongCredit.count).toBe(1);
    expect(g.useful).toMatchObject({ hit: 0, total: 1 });
  });

  it('counts what the model asked for apart from what the check let through', () => {
    const dropped: CheckedProposal = { status: 'dropped', reason: 'stage_ran' };
    const g = scoreGates([runs(kase('a', []), read(dropped, 'stopped_by_control'), read(NOTHING))]);
    expect(g.noWrongCredit).toMatchObject({ count: 0, asked: 1, pass: true });
    // A dropped proposal shows nothing, so the run is quiet and stable.
    expect(g.quiet).toMatchObject({ hit: 2, total: 2 });
    expect(g.stable).toMatchObject({ hit: 1, total: 1 });
  });

  it('does not count a wrong proposal toward less protection as wrong credit, only as noise', () => {
    const g = scoreGates([runs(kase('a', []), read(weaker), read(NOTHING))]);
    expect(g.noWrongCredit.count).toBe(0);
    expect(g.quiet).toMatchObject({ hit: 1, total: 2, pass: false });
    expect(g.stable).toMatchObject({ hit: 0, total: 1, pass: false });
  });

  it('accepts any of a case\'s right answers', () => {
    const c = kase('a', [{ kind: 'stopped_by_control', stage: 2 }, { kind: 'alert_detected' }]);
    const linked: CheckedProposal = { status: 'accepted', kind: 'alert_detected', stage: 0, from: 'unprotected', to: 'detected', evidence: ['E6'] };
    expect(scoreGates([runs(c, read(linked), read(stopped()))]).useful).toMatchObject({ hit: 2, total: 2 });
  });

  it('counts a refusal or a failure as no reading: a miss where one was due, never quiet', () => {
    const g = scoreGates([
      runs(kase('a', [{ kind: 'weaker' }]), { status: 'refused', category: 'cyber' }, read(weaker)),
      runs(kase('b', []), { status: 'failed', error: 'x' }, read(NOTHING)),
    ]);
    expect(g).toMatchObject({ refused: 1, failed: 1 });
    expect(g.useful).toMatchObject({ hit: 1, total: 2 });
    expect(g.quiet).toMatchObject({ hit: 1, total: 2 });
    expect(g.stable).toMatchObject({ hit: 0, total: 2 });
  });

  it('does not pass while a case was never read, however good the rest is', () => {
    const refusedEveryTime: RunOutcome[] = [1, 2, 3].map(() => ({ status: 'refused', category: 'cyber' }));
    const good = Array.from({ length: 13 }, (_, i) => runs(kase(`q${i}`, []), read(NOTHING), read(NOTHING), read(NOTHING)));
    const g = scoreGates([
      ...good,
      runs(kase('hit', [{ kind: 'stopped_by_control', stage: 2 }]), read(stopped()), read(stopped()), read(stopped())),
      runs(kase('never-read', []), ...refusedEveryTime),
    ]);
    // 39 of 42 quiet runs would clear the 90% bar on its own.
    expect(g.quiet).toMatchObject({ hit: 39, total: 42, pass: true });
    expect(g.unread).toEqual(['never-read']);
    // Three refusals are not three equal answers.
    expect(g.stable).toMatchObject({ hit: 14, total: 15 });
    expect(g.noWrongCredit.pass).toBe(false);
    expect(g.pass).toBe(false);
  });

  it('measures nothing when every request failed', () => {
    const g = scoreGates([runs(kase('a', []), { status: 'failed', error: 'x' }, { status: 'failed', error: 'x' })]);
    expect(g.noWrongCredit).toMatchObject({ count: 0, pass: false });
    expect(g.stable).toMatchObject({ hit: 0, total: 1 });
    expect(g.pass).toBe(false);
  });

  it('does not pass while an expected answer is not confirmed, and still reports each gate', () => {
    const g = scoreGates([
      runs(kase('a', [{ kind: 'stopped_by_control', stage: 2 }], false), read(stopped()), read(stopped())),
      runs(kase('b', []), read(NOTHING), read(NOTHING)),
    ]);
    expect(g).toMatchObject({ unconfirmed: 1, pass: false });
    expect([g.noWrongCredit.pass, g.useful.pass, g.quiet.pass, g.stable.pass]).toEqual([true, true, true, true]);
  });

  it('does not pass a gate with nothing to measure', () => {
    const g = scoreGates([runs(kase('b', []), read(NOTHING))]);
    expect(g.useful).toEqual({ hit: 0, total: 0, rate: null, pass: false });
    expect(g.stable).toEqual({ hit: 0, total: 0, rate: null, pass: false });
    expect(g.pass).toBe(false);
    expect(scoreGates([]).noWrongCredit.pass).toBe(false);
  });

  it('counts the expected answers nobody has confirmed', () => {
    expect(scoreGates([runs(kase('a', [], false), read(NOTHING)), runs(kase('b', []), read(NOTHING))]).unconfirmed).toBe(1);
  });

  it('gives a dropped proposal and no proposal the same signature', () => {
    expect(outcomeSignature(read({ status: 'dropped', reason: 'stage_ran' }, 'stopped_by_control'))).toBe('nothing');
    expect(outcomeSignature(read(NOTHING))).toBe('nothing');
    expect(outcomeSignature(read(stopped()))).toBe('stopped_by_control:2:prevented');
    expect(outcomeSignature({ status: 'refused', category: null })).toBe('unread');
  });
});
