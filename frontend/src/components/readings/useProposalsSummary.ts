import { useCallback, useEffect, useState } from 'react';
import { runReadingsApi } from '@/services/api/runReadings';
import type { ProposalCounts, ProposalsSummary } from '@/services/api/runReadings';
import { useCapabilities } from '@/hooks/useCapabilities';
import { useHasPermission } from '@/hooks/useAppRole';

export interface ProposalsSummaryState {
  /**
   * The Proposals tab is drawn: the server has readings, this user may read
   * proposals, and the install shows proposals or has a confirmed override on
   * record (one stays findable and revocable after proposals are switched off).
   */
  shown: boolean;
  /** The install shows proposals to reviewers. */
  review: boolean;
  counts: ProposalCounts | null;
  /** The server lets a person confirm a proposal (RUN_READINGS_CONFIRM=true on that install). */
  confirming: boolean;
  /** The server's rules read overrides: confirming, or changing a verdict by hand, is switched on. */
  counted: boolean;
  /** Confirmed overrides on record, revoked ones included. */
  overrides: number;
  /** Read the counts again, after a judgment, a confirmation or a revocation. */
  reload: () => void;
}

/**
 * Whether there is a Proposals tab for this user, and what waits in it. No
 * request on a server without readings or for a user who may not read
 * proposals. A first request that fails reads as no tab; a later one that
 * fails keeps the last answer, so a reviewer is not thrown out of the tab
 * by one lost request after a judgment.
 */
export function useProposalsSummary(): ProposalsSummaryState {
  const { runReadings: served } = useCapabilities();
  const allowed = useHasPermission('analytics:proposals:read');
  const wanted = served && allowed;
  const [answer, setAnswer] = useState<ProposalsSummary | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!wanted) return;
    let current = true;
    runReadingsApi.getProposalsSummary().then(
      (summary) => { if (current) setAnswer(summary); },
      () => { /* the last answer stands; with none yet there is no tab */ },
    );
    return () => { current = false; };
  }, [wanted, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const review = wanted && answer?.review === true;
  const overrides = wanted ? answer?.overrides ?? 0 : 0;
  return {
    shown: review || overrides > 0,
    review,
    counts: review ? answer?.counts ?? null : null,
    confirming: wanted && answer?.confirming === true,
    counted: wanted && answer?.counted === true,
    overrides,
    reload,
  };
}
