import { useCallback, useEffect, useState } from 'react';
import { runReadingsApi } from '@/services/api/runReadings';
import type { ProposalCounts } from '@/services/api/runReadings';
import { useCapabilities } from '@/hooks/useCapabilities';
import { useHasPermission } from '@/hooks/useAppRole';

export interface ProposalsSummaryState {
  /** The Proposals tab is drawn: the server has readings, the install shows proposals, and this user may read them. */
  shown: boolean;
  counts: ProposalCounts | null;
  /** Read the counts again, after a judgment. */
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
  const [answer, setAnswer] = useState<{ review: boolean; counts: ProposalCounts | null } | null>(null);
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
  const shown = wanted && answer?.review === true;
  return { shown, counts: shown ? answer?.counts ?? null : null, reload };
}
