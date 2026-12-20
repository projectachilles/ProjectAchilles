import type { PairRun } from './posture.js';

export type PairOutcome = 'protected' | 'prevented' | 'detected' | 'silent';

export type OutcomeRun = PairRun & {
  edrPrevented?: boolean;
  /**
   * A person's confirmation is why this run's outcome is what it is: the EDRs'
   * own evidence alone gives another one (run readings). Set by the fetch, and
   * only while the release counts a confirmation. A mark for the views that
   * draw the pair; no rule reads it.
   */
  confirmed?: true;
};

export interface OutcomeCounts {
  pairCount: number;
  protected: number;
  prevented: number;
  detected: number;
  silent: number;
}

/**
 * Classify a latest-basis pair. Mirrors the score's `protected` rule
 * (`is_protected OR any _detected`): the buckets protected + prevented +
 * detected always sum to the pairs the Defense Score counts as protected.
 * An EDR prevention flag without a detection stays silent, as in the score.
 */
export function classifyPairOutcome(run: OutcomeRun): PairOutcome {
  if (run.strictProtected) return 'protected';
  if (run.protected && run.edrPrevented) return 'prevented';
  if (run.protected) return 'detected';
  return 'silent';
}

/**
 * Whether a run's outcome rests on a person's confirmation: what it would be
 * on the EDRs' own evidence (`vendor`: detected and prevented, with no
 * confirmation counted and nothing set aside) is another outcome.
 */
export function restsOnConfirmation(run: OutcomeRun, vendor: { detected: boolean; prevented: boolean }): boolean {
  // What the test itself reported is out of a confirmation's reach, so a blocked run compares equal.
  const alone: OutcomeRun = { ...run, protected: run.strictProtected || vendor.detected, edrPrevented: vendor.prevented };
  return classifyPairOutcome(alone) !== classifyPairOutcome(run);
}

export function countPairOutcomes(pairs: OutcomeRun[]): OutcomeCounts {
  const counts: OutcomeCounts = { pairCount: pairs.length, protected: 0, prevented: 0, detected: 0, silent: 0 };
  for (const p of pairs) counts[classifyPairOutcome(p)]++;
  return counts;
}
