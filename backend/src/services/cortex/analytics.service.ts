// Cortex XDR analytics: the shared endpoint-EDR alert analytics
// (edr/alert-analytics.service.ts) pointed at achilles-cortex. Alert docs share
// the normalized shape and the enrichment pass writes f0rtika.cortex_* flags
// with the same rules, so every alert/correlation/coverage query applies
// unchanged. The score comparison's posture series (ztaScore) is the Achilles
// protection score from the posture pass (protection-score.ts), not a score of
// Palo Alto's.

import { EdrAlertAnalyticsService } from '../edr/alert-analytics.service.js';
import { CORTEX_INDEX, CORTEX_POSTURE_INDEX } from './index-management.js';
import { currentCortexTenant, postureFilter } from './posture-docs.js';

export class CortexAnalyticsService extends EdrAlertAnalyticsService {
  constructor() {
    super(CORTEX_INDEX, 'cortex');
  }

  /** The protection score beside the Defense Score (getScoreComparison). */
  protected override async getPostureScoreTrend(days: number): Promise<Array<{ date: string; score: number }>> {
    const tenant = currentCortexTenant();
    if (tenant === null) return [];
    const res = await this.getEsClient().search({
      index: CORTEX_POSTURE_INDEX,
      size: 10_000,
      query: { bool: { filter: [...postureFilter(tenant, 'protection_score'), { range: { timestamp: { gte: `now-${days}d` } } }] } },
      sort: [{ timestamp: 'asc' }],
      _source: ['timestamp', 'protection.score'],
    }).catch(() => null);
    const hits = (res?.hits.hits ?? []) as Array<{ _source?: { timestamp?: string; protection?: { score?: number | null } } }>;
    return hits.flatMap((h) => {
      const score = h._source?.protection?.score;
      return h._source?.timestamp && typeof score === 'number' ? [{ date: h._source.timestamp, score }] : [];
    });
  }
}
