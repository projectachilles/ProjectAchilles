import { describe, it, expect } from 'vitest';
import { checkProposal, towardMoreProtection } from '../proposalCheck.js';
import type { ReadingAnswer } from '../answer.js';
import type { EvidencePack, PackItem, PackStage, RuleState } from '../types.js';

const item = (id: string, kind: PackItem['kind'], extra: Partial<PackItem> = {}): PackItem => ({ id, kind, title: id, text: '', ...extra });

const ITEMS: PackItem[] = [
  item('E1', 'test'),
  item('E2', 'stage', { stage: 1 }),
  item('E3', 'stage', { stage: 2 }),
  item('E4', 'stdout'),
  item('E5', 'rule_verdict'),
  item('E6', 'alert', { in_run_window: true }),
  item('E7', 'alert', { in_run_window: false }),
  item('E8', 'alert', { in_run_window: true, own_mitigation: true }),
];

const STAGES: PackStage[] = [
  { number: 1, control_id: 'A', exit_code: 101, report: 'ran' },
  { number: 2, control_id: 'B', exit_code: 999, report: 'did_not_complete' },
  { number: 3, control_id: 'C', exit_code: 0, report: 'skipped' },
  { number: 4, control_id: 'D', exit_code: 126, report: 'blocked' },
];

function pack(state: RuleState, over: Partial<EvidencePack> = {}): EvidencePack {
  return {
    format: 1,
    run: { test: 't', category: 'intel-driven', host: 'HOST-1', os: 'windows', status: 'completed', started_at: null, ended_at: null },
    rule: { state, reason: '' },
    stages: STAGES,
    exit_code: 999,
    items: ITEMS,
    alerts_omitted: 0,
    ...over,
  };
}

function answer(p: Partial<ReadingAnswer['proposal']>): ReadingAnswer {
  return {
    what_happened: 'The EDR blocked everything. Propose prevented.',
    stages: [],
    cause_established: true,
    proposal: { kind: 'none', stage: 0, weaker_to: 'not_applicable', evidence: [], reason: '', ...p },
  };
}

describe('checkProposal', () => {
  it('lets a reading propose nothing, whatever the verdict', () => {
    for (const s of ['protected', 'prevented', 'detected', 'unprotected', 'none'] as const) {
      expect(checkProposal(pack(s), answer({}))).toEqual({ status: 'none' });
    }
  });

  describe('stopped_by_control', () => {
    it.each(['none', 'unprotected', 'detected'] as const)('accepts a stage that did not complete with an alert inside the run, from %s', (from) => {
      const p = checkProposal(pack(from), answer({ kind: 'stopped_by_control', stage: 2, evidence: ['E3', 'E6'] }));
      expect(p).toEqual({ status: 'accepted', kind: 'stopped_by_control', stage: 2, from, to: 'prevented', evidence: ['E3', 'E6'] });
      expect(towardMoreProtection(p)).toBe(true);
    });

    it('never accepts a stage that ran to the end', () => {
      expect(checkProposal(pack('unprotected'), answer({ kind: 'stopped_by_control', stage: 1, evidence: ['E6'] })))
        .toEqual({ status: 'dropped', reason: 'stage_ran' });
    });

    it('drops a skipped stage, a stage the pack does not have, and the whole run of a staged test', () => {
      for (const stage of [3, 9, 0]) {
        expect(checkProposal(pack('unprotected'), answer({ kind: 'stopped_by_control', stage, evidence: ['E6'] })))
          .toEqual({ status: 'dropped', reason: 'no_such_stage' });
      }
    });

    it('drops what would change nothing', () => {
      expect(checkProposal(pack('unprotected'), answer({ kind: 'stopped_by_control', stage: 4, evidence: ['E6'] })))
        .toEqual({ status: 'dropped', reason: 'no_change' });
      for (const from of ['protected', 'prevented'] as const) {
        expect(checkProposal(pack(from), answer({ kind: 'stopped_by_control', stage: 2, evidence: ['E6'] })))
          .toEqual({ status: 'dropped', reason: 'no_change' });
      }
    });

    it('needs an EDR alert inside the run window among the cited items', () => {
      for (const evidence of [['E3', 'E4'], ['E7'], ['E4', 'E7']]) {
        expect(checkProposal(pack('none'), answer({ kind: 'stopped_by_control', stage: 2, evidence })))
          .toEqual({ status: 'dropped', reason: 'no_record_in_window' });
      }
    });

    it('does not take Achilles\' own mitigation for a control stopping the stage', () => {
      expect(checkProposal(pack('none'), answer({ kind: 'stopped_by_control', stage: 2, evidence: ['E8'] })))
        .toEqual({ status: 'dropped', reason: 'no_record_in_window' });
      // The alert still shows the EDR saw the run.
      expect(checkProposal(pack('unprotected'), answer({ kind: 'alert_detected', evidence: ['E8'] })))
        .toMatchObject({ status: 'accepted', to: 'detected' });
    });

    it('reads a run with no stages as stage 0', () => {
      const single = pack('none', { stages: [], exit_code: 999 });
      expect(checkProposal(single, answer({ kind: 'stopped_by_control', stage: 0, evidence: ['E6'] })))
        .toMatchObject({ status: 'accepted', stage: 0, to: 'prevented' });
      expect(checkProposal(single, answer({ kind: 'stopped_by_control', stage: 1, evidence: ['E6'] })))
        .toEqual({ status: 'dropped', reason: 'no_such_stage' });
      // A run with no result at all.
      expect(checkProposal(pack('none', { stages: [], exit_code: null }), answer({ kind: 'stopped_by_control', stage: 0, evidence: ['E6'] })))
        .toMatchObject({ status: 'accepted', to: 'prevented' });
    });

    it('never accepts a single-binary test that ran to the end', () => {
      // Detected: the EDR marked it afterwards. Unprotected: nothing did.
      for (const from of ['detected', 'unprotected'] as const) {
        expect(checkProposal(pack(from, { stages: [], exit_code: 101 }), answer({ kind: 'stopped_by_control', stage: 0, evidence: ['E6'] })))
          .toEqual({ status: 'dropped', reason: 'stage_ran' });
      }
    });
  });

  describe('alert_detected', () => {
    it('accepts only from unprotected, with an alert inside the run window', () => {
      expect(checkProposal(pack('unprotected'), answer({ kind: 'alert_detected', evidence: ['E6'] })))
        .toEqual({ status: 'accepted', kind: 'alert_detected', stage: 0, from: 'unprotected', to: 'detected', evidence: ['E6'] });
      expect(checkProposal(pack('unprotected'), answer({ kind: 'alert_detected', evidence: ['E7'] })))
        .toEqual({ status: 'dropped', reason: 'no_record_in_window' });
      expect(checkProposal(pack('none'), answer({ kind: 'alert_detected', evidence: ['E6'] })))
        .toEqual({ status: 'dropped', reason: 'not_allowed' });
      for (const from of ['detected', 'prevented', 'protected'] as const) {
        expect(checkProposal(pack(from), answer({ kind: 'alert_detected', evidence: ['E6'] })))
          .toEqual({ status: 'dropped', reason: 'no_change' });
      }
    });
  });

  describe('weaker', () => {
    it.each([
      ['detected', 'unprotected', 'unprotected'],
      ['detected', 'no_verdict', 'none'],
      ['prevented', 'detected', 'detected'],
      ['prevented', 'unprotected', 'unprotected'],
      ['prevented', 'no_verdict', 'none'],
      ['protected', 'no_verdict', 'none'],
    ] as const)('accepts %s to %s', (from, weaker_to, to) => {
      const p = checkProposal(pack(from), answer({ kind: 'weaker', weaker_to, evidence: ['E4'] }));
      expect(p).toEqual({ status: 'accepted', kind: 'weaker', stage: 0, from, to, evidence: ['E4'] });
      expect(towardMoreProtection(p)).toBe(false);
    });

    it.each([
      ['detected', 'detected'],
      ['detected', 'not_applicable'],
      ['unprotected', 'no_verdict'],
      ['none', 'unprotected'],
      // A blocked run did not run the attack: it can lose its verdict, never read as attacked.
      ['protected', 'unprotected'],
      ['protected', 'detected'],
    ] as const)('drops %s to %s', (from, weaker_to) => {
      expect(checkProposal(pack(from), answer({ kind: 'weaker', weaker_to, evidence: ['E4'] })))
        .toEqual({ status: 'dropped', reason: 'not_allowed' });
    });
  });

  it('drops a proposal that cites nothing, or an item the pack does not hold', () => {
    expect(checkProposal(pack('none'), answer({ kind: 'stopped_by_control', stage: 2, evidence: [] })))
      .toEqual({ status: 'dropped', reason: 'no_evidence' });
    expect(checkProposal(pack('none'), answer({ kind: 'stopped_by_control', stage: 2, evidence: ['E6', 'E9'] })))
      .toEqual({ status: 'dropped', reason: 'unknown_evidence' });
    expect(checkProposal(pack('detected'), answer({ kind: 'weaker', weaker_to: 'unprotected', evidence: ['E99'] })))
      .toEqual({ status: 'dropped', reason: 'unknown_evidence' });
  });

  it('can never produce protected, for any proposal from any verdict', () => {
    const kinds = ['stopped_by_control', 'alert_detected', 'weaker'] as const;
    const targets = ['not_applicable', 'detected', 'unprotected', 'no_verdict'] as const;
    for (const from of ['protected', 'prevented', 'detected', 'unprotected', 'none'] as const) {
      for (const kind of kinds) for (const weaker_to of targets) for (const stage of [0, 1, 2, 3, 4]) {
        const p = checkProposal(pack(from), answer({ kind, stage, weaker_to, evidence: ['E6'] }));
        if (p.status === 'accepted') expect(p.to).not.toBe('protected');
      }
    }
  });
});
