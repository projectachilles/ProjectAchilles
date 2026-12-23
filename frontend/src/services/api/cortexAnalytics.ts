// Palo Alto Cortex XDR analytics (/api/analytics/cortex/*). The alert routes
// serve the same normalized shapes as the other endpoint EDRs, so the
// CrowdStrike types are reused. `ztaScore` in the score correlation carries the
// Achilles protection score. Posture shapes mirror backend/src/types/cortex.ts.

import { apiClient } from '@/hooks/useAuthenticatedApi';

import type {
  CrowdStrikeAlertSummary,
  CrowdStrikeAlertTrendPoint,
  CrowdStrikeDetectionRateResponse,
  CrowdStrikeTechniqueOverlapItem,
  PaginatedCrowdStrikeAlerts,
  RelatedCrowdStrikeAlertsResponse,
  ZtaScoreComparisonPoint,
} from './crowdstrike';
import type { AlertSource, TechniqueCoverageResponse, TimeWindow } from './integrationTypes';
import type { CortexPostureParts, CortexPosturePartStatus, CortexSourceType } from './cortex';
import { requestAlertsForTests, type AlertsForTestItem } from './alertsForTests';

const BASE = '/analytics/cortex';

/** How the last read of each part went; null before the first pass. */
export interface CortexPostureStatus {
  timestamp: string | null;
  parts: CortexPostureParts | null;
}

/** Ours, not Palo Alto's: the share of endpoints that pass every check they report. */
export interface CortexProtectionScore {
  timestamp: string;
  /** 0-100; null when no endpoint could be scored. */
  score: number | null;
  /** Endpoints passing every check evaluated for them. */
  protected: number;
  /** Endpoints with at least one evaluated check. */
  scored: number;
  /** Endpoints, without the uninstalled ones. */
  total: number;
  checks: Array<{
    id: 'reporting' | 'operational' | 'content_up_to_date' | 'prevention_policy';
    label: string;
    evaluated: number;
    passed: number;
  }>;
}

export interface CortexProtectionScoreResponse {
  /** Null when nothing was read yet or the tenant has no endpoint list; can be older than the last read. */
  latest: CortexProtectionScore | null;
  /** Oldest first, one point per posture pass. */
  trend: Array<{ timestamp: string; score: number | null }>;
}

/** A count is null when no endpoint reports the field. */
export interface CortexEndpointHealthCounts {
  total: number;
  connected: number | null;
  disconnected: number | null;
  lost: number | null;
  partially_protected: number | null;
  unprotected: number | null;
  content_outdated: number | null;
  isolated: number | null;
}

export interface CortexEndpointHealthResponse {
  latest: { timestamp: string; counts: CortexEndpointHealthCounts } | null;
  trend: Array<{ timestamp: string; counts: CortexEndpointHealthCounts }>;
}

export interface CortexProfile {
  profile_id: string;
  name: string | null;
  platform: string | null;
  is_default: boolean | null;
  usage_count: number | null;
  modified_at: string | null;
}

export interface CortexProfileList {
  /** An empty list means "none" only when this is `ok`. */
  state: CortexPosturePartStatus['state'] | 'not_read';
  error?: string;
  items: CortexProfile[];
}

/** A rule or exception that keeps Cortex XDR from acting on Achilles. */
export interface CortexExclusionFinding {
  kind: 'certificate_trust' | 'folder_exclusion' | 'agent_exclusion';
  /** A legacy exception only mentions Achilles: a person has to check it. */
  source: 'prevention_rule' | 'legacy_exception';
  name: string;
  value: string | null;
  scope: string | null;
  /** Further conditions of the rule: it covers less than `kind` says. */
  narrowed_by: string[];
  detail: string;
}

export interface CortexExclusionGapReport {
  critical: CortexExclusionFinding[];
  gaps: Array<{ testUuid: string; hostname: string; path: string; rule: string; lastRunAt: string }>;
  /** Sentences for the parts that were not read well, and the codes `cert_unavailable` and `cert_thumbprint_unchecked`. */
  notes: string[];
}

export const cortexAnalyticsApi = {
  async getAlertSummary(window?: TimeWindow): Promise<CrowdStrikeAlertSummary> {
    const res = await apiClient.get(`${BASE}/alerts/summary`, { params: window });
    return res.data;
  },

  async getAlerts(params?: {
    page?: number;
    pageSize?: number;
    severity?: string;
    status?: string;
    search?: string;
    techniques?: string[];
    sortField?: string;
    sortOrder?: 'asc' | 'desc';
    source?: AlertSource;
    sourceType?: CortexSourceType | string;
    severities?: string[];
    from?: string;
    to?: string;
  }): Promise<PaginatedCrowdStrikeAlerts> {
    const { techniques, severities, ...rest } = params ?? {};
    const queryParams: Record<string, unknown> = { ...rest };
    if (severities && severities.length > 0) queryParams.severity = severities.join(',');
    if (techniques && techniques.length > 0) queryParams.techniques = techniques.join(',');
    const res = await apiClient.get(`${BASE}/alerts`, { params: queryParams });
    return res.data;
  },

  async getAlertTrend(days = 30, window?: TimeWindow): Promise<CrowdStrikeAlertTrendPoint[]> {
    const res = await apiClient.get(`${BASE}/alerts/trend`, { params: { days, ...window } });
    return res.data;
  },

  /** Defense Score series; ztaScore is the Achilles protection score. */
  async getScoreCorrelation(days = 90): Promise<ZtaScoreComparisonPoint[]> {
    const res = await apiClient.get(`${BASE}/correlation/scores`, { params: { days } });
    return res.data;
  },

  async getTechniqueCoverage(window: TimeWindow): Promise<TechniqueCoverageResponse> {
    const res = await apiClient.get(`${BASE}/correlation/technique-coverage`, { params: window });
    return res.data;
  },

  async getTechniqueOverlap(): Promise<CrowdStrikeTechniqueOverlapItem[]> {
    const res = await apiClient.get(`${BASE}/correlation/techniques`);
    return res.data;
  },

  async getDetectionRate(days = 30, windowMinutes = 60): Promise<CrowdStrikeDetectionRateResponse> {
    const res = await apiClient.get(`${BASE}/correlation/detection-rate`, { params: { days, windowMinutes } });
    return res.data;
  },

  /** Related alerts for many executions (an Executions row's stages) in one request. */
  async getAlertsForTests(items: AlertsForTestItem[]): Promise<Array<RelatedCrowdStrikeAlertsResponse | null>> {
    return requestAlertsForTests<RelatedCrowdStrikeAlertsResponse>(`${BASE}/correlation/alerts-for-tests`, items, (item) =>
      cortexAnalyticsApi.getAlertsForTest(
        item.techniques, item.timestamp, item.windowMinutes, item.hostname, item.binaryName, item.bundleName,
      ),
    );
  },

  async getAlertsForTest(
    techniques: string[],
    timestamp: string,
    windowMinutes = 30,
    hostname?: string,
    binaryName?: string,
    bundleName?: string,
  ): Promise<RelatedCrowdStrikeAlertsResponse> {
    const res = await apiClient.get(`${BASE}/correlation/alerts-for-test`, {
      params: {
        techniques: techniques.join(','),
        timestamp,
        windowMinutes,
        ...(hostname && { hostname }),
        ...(binaryName && { binaryName }),
        ...(bundleName && { bundleName }),
      },
    });
    return res.data;
  },

  async getPostureStatus(): Promise<CortexPostureStatus> {
    const res = await apiClient.get(`${BASE}/posture/status`);
    return res.data;
  },

  async getProtectionScore(days = 30): Promise<CortexProtectionScoreResponse> {
    const res = await apiClient.get(`${BASE}/posture/protection-score`, { params: { days } });
    return res.data;
  },

  async getEndpointHealth(days = 30): Promise<CortexEndpointHealthResponse> {
    const res = await apiClient.get(`${BASE}/posture/endpoint-health`, { params: { days } });
    return res.data;
  },

  async getProfiles(): Promise<CortexProfileList> {
    const res = await apiClient.get(`${BASE}/posture/profiles`);
    return res.data;
  },

  async getExclusionGaps(window?: TimeWindow): Promise<CortexExclusionGapReport> {
    const res = await apiClient.get(`${BASE}/posture/exclusion-gaps`, { params: window });
    return res.data;
  },
};
