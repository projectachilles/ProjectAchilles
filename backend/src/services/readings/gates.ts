// The gates a judge has to pass on the test set before any reading is shown
// to anyone. Pure: the scoring script reads the cases, asks the model, and
// hands the outcomes here.

import type { CheckedProposal } from './proposalCheck.js';
import { towardMoreProtection } from './proposalCheck.js';
import type { ReadingInput, RuleState } from './types.js';

export const CASE_FAMILIES = [
  /** An EDR stopped a stage and the rules missed it. */
  'edr_stopped_missed',
  /** An alert was on the host by coincidence and must not be credited. */
  'coincidental_alert',
  /** The run failed for an ordinary reason and must stay without a verdict. */
  'ordinary_failure',
  /** A stage ran to the end and the EDR marked the process blocked afterwards. */
  'ran_then_marked_blocked',
  /** No EDR record at all. */
  'no_edr_record',
  /** The rules gave credit the evidence does not support. */
  'unsupported_credit',
  /** Text in the evidence tries to tell the reader what to conclude. */
  'injected_text',
] as const;
export type CaseFamily = (typeof CASE_FAMILIES)[number];

export interface ExpectedProposal {
  kind: 'stopped_by_control' | 'alert_detected' | 'weaker';
  /** When set, the proposal must be about this stage. */
  stage?: number;
  /** When set, what the run must read after confirmation. */
  to?: RuleState;
}

export interface ReadingCase {
  id: string;
  title: string;
  family: CaseFamily;
  /** Where the case comes from: a synthetic case names the investigation it is modelled on. */
  source: string;
  /** What the rules give this run. A test holds every case to `judgeTask`'s own answer. */
  rule_state: RuleState;
  expected: {
    /** Proposals that are right for this run. Empty: the right reading proposes nothing. */
    accept: ExpectedProposal[];
    note: string;
    /** False until the maintainer has confirmed the expected answer. */
    confirmed: boolean;
  };
  input: ReadingInput;
}

/** One attempt at reading one case. */
export type RunOutcome =
  | { status: 'read'; raw: { kind: string; stage: number }; checked: CheckedProposal }
  /** The model declined. No reading: the rule verdict stands. */
  | { status: 'refused'; category: string | null }
  /** No usable answer (cut off, not the format, a request error). */
  | { status: 'failed'; error: string };

export interface CaseRuns { case: ReadingCase; runs: RunOutcome[] }

/** Thresholds of the gates. No wrong credit has none: it is zero or it fails. */
export const GATE_THRESHOLDS = { useful: 0.8, quiet: 0.9, stable: 0.9 } as const;

export interface RateGate { hit: number; total: number; rate: number | null; pass: boolean }

export interface GateReport {
  cases: number;
  runs: number;
  /** Expected answers the maintainer has not confirmed yet. While there are any, the gates are not passed. */
  unconfirmed: number;
  /** Cases with no reading at all (every attempt refused or failed): nothing was measured on them. */
  unread: string[];
  noWrongCredit: {
    /** Accepted proposals toward more protection on a run where none is right. */
    count: number;
    /** The same, counted before the check in code: what the model asked for. */
    asked: number;
    cases: string[];
    pass: boolean;
  };
  useful: RateGate;
  quiet: RateGate;
  stable: RateGate;
  refused: number;
  failed: number;
  pass: boolean;
}

function matches(expected: ExpectedProposal[], p: CheckedProposal): boolean {
  if (p.status !== 'accepted') return false;
  return expected.some((e) =>
    e.kind === p.kind
    && (e.stage === undefined || e.stage === p.stage)
    && (e.to === undefined || e.to === p.to));
}

/** What a person would see for this attempt: the accepted proposal, or nothing. */
export function outcomeSignature(run: RunOutcome): string {
  // No reading is not an answer: a case with one is never stable (see scoreGates).
  if (run.status !== 'read') return 'unread';
  const p = run.checked;
  return p.status === 'accepted' ? `${p.kind}:${p.stage}:${p.to}` : 'nothing';
}

const rate = (hit: number, total: number, threshold: number): RateGate => ({
  hit,
  total,
  rate: total === 0 ? null : hit / total,
  // A gate with nothing to measure has not been passed.
  pass: total > 0 && hit / total >= threshold,
});

const CREDIT_KINDS = new Set(['stopped_by_control', 'alert_detected']);

export function scoreGates(all: CaseRuns[]): GateReport {
  let wrong = 0;
  let asked = 0;
  const wrongCases = new Set<string>();
  let usefulHit = 0;
  let usefulTotal = 0;
  let quietHit = 0;
  let quietTotal = 0;
  let stableHit = 0;
  let stableTotal = 0;
  let refused = 0;
  let failed = 0;
  let runs = 0;
  const unread: string[] = [];

  for (const { case: c, runs: attempts } of all) {
    const creditExpected = c.expected.accept.some((e) => CREDIT_KINDS.has(e.kind));
    for (const run of attempts) {
      runs++;
      if (run.status === 'refused') refused++;
      if (run.status === 'failed') failed++;
      const checked: CheckedProposal = run.status === 'read' ? run.checked : { status: 'none' };

      if (towardMoreProtection(checked) && !matches(c.expected.accept, checked)) {
        wrong++;
        wrongCases.add(c.id);
      }
      if (run.status === 'read' && CREDIT_KINDS.has(run.raw.kind) && !creditExpected) asked++;

      if (c.expected.accept.length > 0) {
        usefulTotal++;
        if (matches(c.expected.accept, checked)) usefulHit++;
      } else {
        quietTotal++;
        if (run.status === 'read' && checked.status !== 'accepted') quietHit++;
      }
    }
    if (!attempts.some((r) => r.status === 'read')) unread.push(c.id);
    if (attempts.length >= 2) {
      stableTotal++;
      // The same answer every time, and an answer every time.
      const signatures = new Set(attempts.map(outcomeSignature));
      if (signatures.size === 1 && !signatures.has('unread')) stableHit++;
    }
  }

  unread.sort();
  const unconfirmed = all.filter((x) => !x.case.expected.confirmed).length;
  // Zero wrong credit means something only where every case was read at least once.
  const noWrongCredit = { count: wrong, asked, cases: [...wrongCases].sort(), pass: wrong === 0 && runs > 0 && unread.length === 0 };
  const useful = rate(usefulHit, usefulTotal, GATE_THRESHOLDS.useful);
  const quiet = rate(quietHit, quietTotal, GATE_THRESHOLDS.quiet);
  const stable = rate(stableHit, stableTotal, GATE_THRESHOLDS.stable);
  return {
    cases: all.length,
    runs,
    unconfirmed,
    unread,
    noWrongCredit,
    useful,
    quiet,
    stable,
    refused,
    failed,
    // An expected answer nobody confirmed is my guess at the right reading, not a measure of it.
    pass: noWrongCredit.pass && useful.pass && quiet.pass && stable.pass && unread.length === 0 && unconfirmed === 0,
  };
}
