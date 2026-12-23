// Shared analytics for every endpoint-EDR alert index (CrowdStrike, SentinelOne, …):
// alerts, facets, trend, technique coverage, cross-correlation and detection
// rate over normalized alert docs. Vendor subclasses bind the index and add
// vendor-only data (e.g. CrowdStrike's ZTA posture score, see
// crowdstrike/analytics.service.ts).

import { SettingsService } from '../analytics/settings.js';
import { getSharedEsClient } from '../analytics/sharedClient.js';
import { buildAlertTimeWindowQuery, buildCrowdStrikeEvidenceQuery } from './evidence-correlation.js';
import { attackSimulationExclusions } from '../analytics/attack-simulation-filter.js';
import { NOT_STAGELESS } from '../analytics/enrichment-eligibility.js';
import { findAlertsForTest, findAlertsForTests, type AlertsForTestDeps, type AlertsForTestRequest } from '../alerts/alertsForTest.js';
import { trendInterval, windowRange } from '../analytics/integration-window.js';
import { alertDocs, alertFacets, allOf, LINKED, firstString, severityFilter, sourceFilter } from '../analytics/alert-facets.js';
import type { AlertFacetCounts, AlertSource, TimeWindow } from '../analytics/integration-window.js';
import { resolveTestNames } from '../analytics/test-name-lookup.js';
import { getTechniqueCoverage } from '../analytics/technique-coverage.js';
import { resolveVendorHostScope } from './vendor-host-scope.js';
import type { CoverageVendor, TechniqueCoverageResponse } from '../analytics/technique-coverage.js';
import type { Client } from '@elastic/elasticsearch';
import type {
  QueryDslQueryContainer,
} from '@elastic/elasticsearch/lib/api/types.js';
import { isAchillesMitigated, ACHILLES_MITIGATED_QUERY } from '../shared/achillesMitigation.js';
import type { DetectionRateResponse, RelatedAlertsResponse } from '../../types/crowdstrike.js';
import { techniqueMatchClauses } from '../../data/techniqueAliases.js';

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

interface RecentAlert {
  alert_id: string;
  title: string;
  severity: string;
  created_at: string;
  service_source: string;
  product: string;
}

export interface AlertSummary {
  total: number;
  bySeverity: Record<string, number>;
  byStatus: Record<string, number>;
  /** Most recent critical+high alerts (the top normalized severity tiers). */
  recentHigh: RecentAlert[];
  recentMedium: RecentAlert[];
  /** Facet counts for the hero tiles, over the same window. */
  counts: AlertFacetCounts;
}

export interface AlertTrendPoint {
  date: string;
  count: number;
  /** Alerts the enrichment pass matched to an Achilles test. */
  linked: number;
  /** Bucket width of the series. */
  interval: 'day' | 'week';
  critical: number;
  high: number;
  medium: number;
  low: number;
}

/** One normalized EDR alert row (every endpoint-EDR index shares this shape). */
export interface EdrAlertItem {
  alert_id: string;
  alert_title: string;
  description: string;
  severity: string;
  status: string;
  category: string;
  service_source: string;
  /** Record type or origin, only where the document has it (alerts/alertHit.ts ProjectedAlert). */
  source_type?: string;
  mitre_techniques: string[];
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  recommended_actions: string;
  auto_resolved?: boolean;
  auto_resolved_at?: string | null;
  auto_resolve_mode?: 'disabled' | 'dry_run' | 'enabled' | null;
  /** Receipt error (not_found, not_applied, ...): Achilles did NOT resolve the alert. */
  auto_resolve_error?: string | null;
  /** First of evidence_hostnames, or null. */
  hostname: string | null;
  /** quarantined | process_killed | blocked | kill_failed; absent when Falcon only detected. */
  prevention_action?: string;
  /**
   * Who raised the alert, when the vendor says (SentinelOne threats:
   * agent_policy, dv_command = an analyst's Deep Visibility response, star_active, ...).
   */
  initiated_by?: string;
  pattern_disposition_description?: string;
  /** Deep link to the alert in the Falcon console. */
  portal_url?: string;
  /** True when the enrichment pass matched this alert to an Achilles test. */
  achilles_correlated: boolean;
  achilles_test_uuid?: string;
  /** Display name of the matched test or bundle, when it can be resolved. */
  achilles_test_name?: string;
  /** 'bundle' when achilles_test_uuid is a bundle (name = bundle_name), else 'test'. */
  achilles_test_kind?: 'test' | 'bundle';
}

export interface ScoreComparisonPoint {
  date: string;
  defenseScore: number | null;
  ztaScore: number | null;
}

export interface TechniqueOverlapItem {
  technique: string;
  testResults: number;
  crowdstrikeAlerts: number;
}

export interface PaginatedAlerts {
  data: EdrAlertItem[];
  total: number;
  page: number;
  pageSize: number;
  /** Facet counts for the filter segments and summary strip. */
  counts: AlertFacetCounts;
}

/** prevention_action values meaning Falcon stopped the activity. */
const PREVENTED_ACTIONS = ['quarantined', 'process_killed', 'blocked'];


// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class EdrAlertAnalyticsService {
  /** Treat alerts carrying an Achilles auto-mitigation receipt as detected only. */
  protected readonly ignoreAchillesMitigated: boolean = false;

  constructor(
    protected readonly alertIndex: string,
    protected readonly vendor: CoverageVendor,
  ) {}

  /**
   * The vendor's own posture score over time (0-100), shown beside the
   * Defense Score in getScoreComparison. None by default (`ztaScore: null`);
   * CrowdStrike supplies its ZTA score.
   */
  protected async getPostureScoreTrend(_days: number): Promise<Array<{ date: string; score: number }>> {
    return [];
  }

  private getEsContext() {
    const settingsService = new SettingsService();
    const settings = settingsService.getSettings();
    if (!settings.configured) {
      throw new Error('Elasticsearch is not configured');
    }
    return { client: getSharedEsClient(settings), settings };
  }

  protected getEsClient(): Client {
    return this.getEsContext().client;
  }

  /** Facet aggregations for the alert feed; see alert-facets.ts. */
  private alertFacets(filters: { source?: AlertSource; window: TimeWindow | null }) {
    return alertFacets({
      ...filters,
      closedStatuses: ['closed', 'resolved'],
      vendorFacet: {
        key: 'prevention',
        agg: {
          filters: {
            filters: {
              ...(this.ignoreAchillesMitigated
                ? {
                  prevented: { bool: { filter: [{ terms: { prevention_action: PREVENTED_ACTIONS } }], must_not: [ACHILLES_MITIGATED_QUERY] } },
                  detected_only: {
                    bool: {
                      should: [{ bool: { must_not: [{ exists: { field: 'prevention_action' } }] } }, ACHILLES_MITIGATED_QUERY],
                      minimum_should_match: 1,
                    },
                  },
                  // Keeps the buckets disjoint: a receipt-carrying alert counts only as detected_only.
                  kill_failed: { bool: { filter: [{ term: { prevention_action: 'kill_failed' } }], must_not: [ACHILLES_MITIGATED_QUERY] } },
                }
                : {
                  prevented: { terms: { prevention_action: PREVENTED_ACTIONS } },
                  detected_only: { bool: { must_not: [{ exists: { field: 'prevention_action' } }] } },
                  kill_failed: { term: { prevention_action: 'kill_failed' } },
                }),
            },
          },
        },
        read: (response) => {
          const buckets = (response as { buckets?: Record<string, { doc_count?: number } | undefined> } | undefined)?.buckets;
          return {
            byPrevention: {
              prevented: buckets?.prevented?.doc_count ?? 0,
              detected_only: buckets?.detected_only?.doc_count ?? 0,
              kill_failed: buckets?.kill_failed?.doc_count ?? 0,
            },
          };
        },
      },
    });
  }

  // ── Alerts ───────────────────────────────────────────────────

  async getAlertSummary(window: TimeWindow | null = null): Promise<AlertSummary> {
    const client = this.getEsClient();
    const range = windowRange('created_at', window);
    const facets = this.alertFacets({ window });

    const result = await client.search({
      index: this.alertIndex,
      size: 0,
      query: alertDocs(window),
      aggs: {
        by_severity: { terms: { field: 'severity', size: 10 } },
        by_status: { terms: { field: 'status', size: 10 } },
        ...facets.aggs,
      },
    });

    const aggs = result.aggregations as Record<string, unknown>;

    const bySeverity: Record<string, number> = {};
    const severityBuckets = ((aggs?.by_severity as Record<string, unknown>)?.buckets as Array<{ key: string; doc_count: number }>) ?? [];
    for (const b of severityBuckets) {
      bySeverity[b.key] = b.doc_count;
    }

    const byStatus: Record<string, number> = {};
    const statusBuckets = ((aggs?.by_status as Record<string, unknown>)?.buckets as Array<{ key: string; doc_count: number }>) ?? [];
    for (const b of statusBuckets) {
      byStatus[b.key] = b.doc_count;
    }

    const total = typeof result.hits.total === 'number'
      ? result.hits.total
      : (result.hits.total as { value: number })?.value ?? 0;

    // Two parallel searches: recent critical+high + recent medium. Listed in
    // the UI side-by-side so an analyst can scan both severity tiers without
    // jumping into the full alerts drawer.
    const mapHit = (hit: { _source?: unknown }): RecentAlert => {
      const s = (hit._source as Record<string, unknown>) ?? {};
      return {
        alert_id: String(s.alert_id ?? ''),
        title: String(s.alert_title ?? ''),
        severity: String(s.severity ?? ''),
        created_at: String(s.created_at ?? ''),
        service_source: String(s.service_source ?? ''),
        product: String(s.category ?? ''),
      };
    };

    const recentBySeverity = async (severities: string[], size: number) => {
      const resp = await client.search({
        index: this.alertIndex,
        size,
        query: {
          bool: {
            must: [
              { term: { doc_type: 'alert' } },
              ...(range ? [range] : []),
              { terms: { severity: severities } },
            ],
          },
        },
        sort: [{ created_at: { order: 'desc' } }],
      });
      return resp.hits.hits.map(mapHit);
    };

    const [recentHigh, recentMedium] = await Promise.all([
      recentBySeverity(['critical', 'high'], 5),
      recentBySeverity(['medium'], 5),
    ]);

    return {
      total,
      bySeverity,
      byStatus,
      recentHigh,
      recentMedium,
      counts: facets.read(result.aggregations),
    };
  }

  async getAlerts(params: {
    page?: number;
    pageSize?: number;
    severity?: string;
    status?: string;
    search?: string;
    /** MITRE techniques to OR-filter on. Each entry matches itself + sub-techniques. */
    techniques?: string[];
    sortField?: string;
    sortOrder?: 'asc' | 'desc';
    /** Linked (test) vs organic alerts; 'all' or absent = no filter. */
    source?: AlertSource;
    /** Severities to OR-filter on. Unlike `severity`, this leaves the severity facet unfiltered. */
    severities?: string[];
    /** created_at window; null or absent = all time. */
    window?: TimeWindow | null;
    /** Exact `source_type` (SentinelOne: threats | cloud_detection_alerts). CrowdStrike docs don't carry it. */
    sourceType?: string;
  }): Promise<PaginatedAlerts> {
    const { client, settings } = this.getEsContext();
    const {
      page = 1, pageSize = 25, severity, status, search, techniques,
      sortField = 'created_at', sortOrder = 'desc', source, severities, window = null, sourceType,
    } = params;

    const must: QueryDslQueryContainer[] = [{ term: { doc_type: 'alert' } }];
    const range = windowRange('created_at', window);
    if (range) must.push(range);
    if (severity) must.push({ term: { severity } });
    if (status) must.push({ term: { status } });
    if (sourceType) must.push({ term: { source_type: sourceType } });
    if (search) must.push({ multi_match: { query: search, fields: ['alert_title', 'description', 'category'] } });
    if (techniques && techniques.length > 0) {
      // Match exact technique (e.g. T1059) and any sub-technique (T1059.001, T1059.003 …)
      // without false-positives like T10590. The trailing dot in the prefix is load-bearing.
      // ATT&CK renumbering counts as the same technique (data/techniqueAliases.ts).
      const should: QueryDslQueryContainer[] = techniqueMatchClauses('mitre_techniques', techniques);
      must.push({ bool: { should, minimum_should_match: 1 } });
    }

    // Source and severity filter the hits through post_filter so the facet
    // aggregations still see the alerts those filters exclude.
    const sourceClause = sourceFilter(source);
    const severityClause = severityFilter(severities);
    const facets = this.alertFacets({ source, window });

    const result = await client.search({
      index: this.alertIndex,
      from: (page - 1) * pageSize,
      size: pageSize,
      query: { bool: { must } },
      ...(sourceClause || severityClause ? { post_filter: allOf(sourceClause, severityClause) } : {}),
      aggs: facets.aggs,
      sort: [{ [sortField]: { order: sortOrder } }],
    });

    const total = typeof result.hits.total === 'number'
      ? result.hits.total
      : (result.hits.total as { value: number })?.value ?? 0;

    const sources = result.hits.hits.map((hit) => (hit._source as Record<string, unknown>) ?? {});
    const testUuids = new Set<string>();
    for (const s of sources) {
      const uuid = (s.f0rtika as Record<string, unknown> | undefined)?.achilles_test_uuid;
      if (typeof uuid === 'string' && uuid) testUuids.add(uuid);
    }
    const testNames = await resolveTestNames(client, settings.indexPattern, [...testUuids]);

    const data = sources.map((s) => {
      const f0rtika = (s.f0rtika as Record<string, unknown> | undefined) ?? {};
      const testUuid = typeof f0rtika.achilles_test_uuid === 'string' && f0rtika.achilles_test_uuid
        ? f0rtika.achilles_test_uuid
        : undefined;
      const linked = testUuid ? testNames.get(testUuid) : undefined;
      const item: EdrAlertItem = {
        alert_id: String(s.alert_id ?? ''),
        alert_title: String(s.alert_title ?? ''),
        description: String(s.description ?? ''),
        severity: String(s.severity ?? ''),
        status: String(s.status ?? ''),
        category: String(s.category ?? ''),
        service_source: String(s.service_source ?? ''),
        ...(s.source_type ? { source_type: String(s.source_type) } : {}),
        mitre_techniques: (s.mitre_techniques as string[]) ?? [],
        created_at: String(s.created_at ?? ''),
        updated_at: String(s.updated_at ?? ''),
        resolved_at: s.resolved_at ? String(s.resolved_at) : null,
        recommended_actions: String(s.recommended_actions ?? ''),
        hostname: firstString(s.evidence_hostnames),
        ...(s.prevention_action && !(this.ignoreAchillesMitigated && isAchillesMitigated({ f0rtika })) ? { prevention_action: String(s.prevention_action) } : {}),
        ...(s.initiated_by ? { initiated_by: String(s.initiated_by) } : {}),
        ...(s.pattern_disposition_description
          ? { pattern_disposition_description: String(s.pattern_disposition_description) }
          : {}),
        ...(s.portal_url ? { portal_url: String(s.portal_url) } : {}),
        achilles_correlated: f0rtika.achilles_correlated === true,
        ...(testUuid ? { achilles_test_uuid: testUuid } : {}),
        ...(linked ? { achilles_test_name: linked.name, achilles_test_kind: linked.kind } : {}),
      };
      if (typeof f0rtika.auto_resolved === 'boolean') {
        item.auto_resolved = f0rtika.auto_resolved;
        item.auto_resolved_at = f0rtika.auto_resolved_at ? String(f0rtika.auto_resolved_at) : null;
        const mode = f0rtika.auto_resolve_mode;
        item.auto_resolve_mode =
          mode === 'disabled' || mode === 'dry_run' || mode === 'enabled' ? mode : null;
        item.auto_resolve_error = f0rtika.auto_resolve_error ? String(f0rtika.auto_resolve_error) : null;
      }
      return item;
    });

    return { data, total, page, pageSize, counts: facets.read(result.aggregations) };
  }

  async getAlertTrend(days: number, window: TimeWindow | null = null): Promise<AlertTrendPoint[]> {
    const client = this.getEsClient();

    const interval = window ? trendInterval(window) : 'day';

    const result = await client.search({
      index: this.alertIndex,
      size: 0,
      query: window
        ? alertDocs(window)
        : {
            bool: {
              must: [
                { term: { doc_type: 'alert' } },
                { range: { created_at: { gte: `now-${days}d/d` } } },
              ],
            },
          },
      aggs: {
        by_day: {
          date_histogram: { field: 'created_at', calendar_interval: interval },
          aggs: {
            linked: { filter: LINKED },
            critical: { filter: { term: { severity: 'critical' } } },
            high: { filter: { term: { severity: 'high' } } },
            medium: { filter: { term: { severity: 'medium' } } },
            low: { filter: { term: { severity: 'low' } } },
          },
        },
      },
    });

    const aggs = result.aggregations as Record<string, unknown>;
    const buckets = ((aggs?.by_day as Record<string, unknown>)?.buckets as Array<{
      key_as_string: string;
      doc_count: number;
      linked: { doc_count: number };
      critical: { doc_count: number };
      high: { doc_count: number };
      medium: { doc_count: number };
      low: { doc_count: number };
    }>) ?? [];

    return buckets.map((b) => ({
      date: b.key_as_string,
      count: b.doc_count,
      linked: b.linked?.doc_count ?? 0,
      interval,
      critical: b.critical.doc_count,
      high: b.high.doc_count,
      medium: b.medium.doc_count,
      low: b.low.doc_count,
    }));
  }

  // ── Cross-correlation ────────────────────────────────────────

  async getScoreComparison(days: number): Promise<ScoreComparisonPoint[]> {
    const client = this.getEsClient();
    const settingsService = new SettingsService();
    const settings = settingsService.getSettings();

    // Vendor posture score trend (0–100), if the vendor has one.
    const ztaScores = await this.getPostureScoreTrend(days);
    const ztaMap = new Map(ztaScores.map((s) => [s.date.split('T')[0], s.score]));

    // Get Defense Score trend from the results index — attack simulations
    // only, so it lines up with the rest of the vendor's tab.
    const defenseResult = await client.search({
      index: settings.indexPattern,
      size: 0,
      query: {
        bool: {
          must: [{ range: { 'routing.event_time': { gte: `now-${days}d/d` } } }],
          must_not: attackSimulationExclusions(),
        },
      },
      aggs: {
        by_day: {
          date_histogram: { field: 'routing.event_time', calendar_interval: 'day' },
          aggs: {
            protected: { filter: { term: { 'f0rtika.is_protected': true } } },
          },
        },
      },
    });

    const defenseAggs = defenseResult.aggregations as Record<string, unknown>;
    const defenseBuckets = ((defenseAggs?.by_day as Record<string, unknown>)?.buckets as Array<{
      key_as_string: string;
      doc_count: number;
      protected: { doc_count: number };
    }>) ?? [];

    const defenseMap = new Map(defenseBuckets.map((b) => {
      const date = b.key_as_string.split('T')[0];
      const score = b.doc_count > 0 ? (b.protected.doc_count / b.doc_count) * 100 : null;
      return [date, score];
    }));

    // Merge dates
    const allDates = new Set([...ztaMap.keys(), ...defenseMap.keys()]);
    return Array.from(allDates)
      .sort()
      .map((date) => ({
        date,
        defenseScore: defenseMap.get(date) ?? null,
        ztaScore: ztaMap.get(date) ?? null,
      }));
  }

  async getTechniqueOverlap(): Promise<TechniqueOverlapItem[]> {
    const client = this.getEsClient();
    const settingsService = new SettingsService();
    const settings = settingsService.getSettings();

    // Get MITRE techniques from test results — attack simulations only,
    // so the overlap matches the rest of the vendor's tab.
    const testResult = await client.search({
      index: settings.indexPattern,
      size: 0,
      query: { bool: { filter: [NOT_STAGELESS], must_not: attackSimulationExclusions() } },
      aggs: {
        techniques: { terms: { field: 'f0rtika.techniques', size: 100 } },
      },
    });

    const testAggs = testResult.aggregations as Record<string, unknown>;
    const testBuckets = ((testAggs?.techniques as Record<string, unknown>)?.buckets as Array<{
      key: string;
      doc_count: number;
    }>) ?? [];

    // Get MITRE techniques from the vendor's alerts
    const alertResult = await client.search({
      index: this.alertIndex,
      size: 0,
      query: { term: { doc_type: 'alert' } },
      aggs: {
        techniques: { terms: { field: 'mitre_techniques', size: 100 } },
      },
    });

    const alertAggs = alertResult.aggregations as Record<string, unknown>;
    const alertBuckets = ((alertAggs?.techniques as Record<string, unknown>)?.buckets as Array<{
      key: string;
      doc_count: number;
    }>) ?? [];

    // Merge
    const testMap = new Map(testBuckets.map((b) => [b.key, b.doc_count]));
    const alertMap = new Map(alertBuckets.map((b) => [b.key, b.doc_count]));
    const allTechniques = new Set([...testMap.keys(), ...alertMap.keys()]);

    return Array.from(allTechniques)
      .map((technique) => ({
        technique,
        testResults: testMap.get(technique) ?? 0,
        crowdstrikeAlerts: alertMap.get(technique) ?? 0,
      }))
      .filter((item) => item.testResults > 0 && item.crowdstrikeAlerts > 0)
      .sort((a, b) => (b.testResults + b.crowdstrikeAlerts) - (a.testResults + a.crowdstrikeAlerts));
  }

  // ── Detection correlation ───────────────────────────────────

  /**
   * Evidence-based technique coverage: per-execution Detected / Prevented /
   * Missed from the enrichment-written Falcon flags on test docs, plus
   * Falcon alert counts per tested technique. Drives the tab's Detection
   * tile and Technique Coverage table. See analytics/technique-coverage.ts.
   */
  async getTechniqueCoverage(window: TimeWindow): Promise<TechniqueCoverageResponse> {
    const { client, settings } = this.getEsContext();
    // Count only the hosts this EDR covers (see edr/vendor-host-scope.ts).
    const hostScope = await resolveVendorHostScope(client, this.vendor, this.alertIndex);
    return getTechniqueCoverage(client, {
      vendor: this.vendor,
      resultsIndex: settings.indexPattern,
      alertIndex: this.alertIndex,
      window,
      hostScope,
    });
  }

  /**
   * Per-execution EDR detection rate: the share of attack-simulation
   * test executions that have a temporally-correlated Falcon alert.
   * See docs/crowdstrike-detection-rate.md for the metric definition,
   * MITRE roll-up semantics, and known approximations.
   */
  async getDetectionRate(days: number, windowMinutes: number): Promise<DetectionRateResponse> {
    const client = this.getEsClient();
    const settingsService = new SettingsService();
    const settings = settingsService.getSettings();

    // Query 1: test executions by technique with hourly buckets,
    // restricted to genuine attack simulations (see
    // attackSimulationExclusions).
    const testResult = await client.search({
      index: settings.indexPattern,
      size: 0,
      query: {
        bool: {
          must: [{ range: { 'routing.event_time': { gte: `now-${days}d/d` } } }],
          filter: [NOT_STAGELESS],
          must_not: attackSimulationExclusions(),
        },
      },
      aggs: {
        techniques: {
          terms: { field: 'f0rtika.techniques', size: 100 },
          aggs: {
            by_hour: {
              date_histogram: { field: 'routing.event_time', fixed_interval: '1h' },
            },
          },
        },
      },
    });

    // Query 2: vendor alerts by technique with hourly buckets
    const alertResult = await client.search({
      index: this.alertIndex,
      size: 0,
      query: {
        bool: {
          must: [
            { term: { doc_type: 'alert' } },
            { range: { created_at: { gte: `now-${days}d/d` } } },
          ],
        },
      },
      aggs: {
        techniques: {
          terms: { field: 'mitre_techniques', size: 100 },
          aggs: {
            by_hour: {
              date_histogram: { field: 'created_at', fixed_interval: '1h' },
            },
          },
        },
      },
    });

    type HourBucket = { key: number; doc_count: number };
    type TechniqueBucket = { key: string; doc_count: number; by_hour: { buckets: HourBucket[] } };

    const testAggs = testResult.aggregations as Record<string, unknown>;
    const testTechniques = ((testAggs?.techniques as Record<string, unknown>)?.buckets as TechniqueBucket[]) ?? [];

    const alertAggs = alertResult.aggregations as Record<string, unknown>;
    const alertTechniques = ((alertAggs?.techniques as Record<string, unknown>)?.buckets as TechniqueBucket[]) ?? [];

    // Build alert lookup: technique → set of hour keys (epoch ms)
    const alertHoursByTechnique = new Map<string, Set<number>>();
    for (const bucket of alertTechniques) {
      const hours = new Set<number>();
      for (const h of bucket.by_hour.buckets) {
        if (h.doc_count > 0) hours.add(h.key);
      }
      alertHoursByTechnique.set(bucket.key, hours);
    }

    const windowMs = windowMinutes * 60 * 1000;

    // Resolve the alert-hour set for a tested technique, applying MITRE
    // roll-up: a sub-technique test (e.g. T1574.002) is satisfied by an
    // alert tagged with its parent (T1574), because the sub-technique is
    // a specialization of the parent and Falcon frequently tags alerts
    // at parent granularity only. Roll-up is one-directional — a parent
    // test is NOT credited by a sibling sub-technique's alert, since that
    // would attribute detection of one specific behavior to a different
    // one.
    const rolledUpAlertHours = (technique: string): Set<number> => {
      const direct = alertHoursByTechnique.get(technique);
      const dot = technique.indexOf('.');
      const parentHours = dot > 0
        ? alertHoursByTechnique.get(technique.slice(0, dot))
        : undefined;
      if (!parentHours) return direct ?? new Set<number>();
      if (!direct) return parentHours;
      return new Set<number>([...direct, ...parentHours]);
    };

    // For each tested technique, sum the executions in test-hours that
    // fall within ±windowMinutes of a (rolled-up) alert hour.
    const byTechnique = testTechniques.map((testBucket) => {
      const technique = testBucket.key;
      const alertHours = rolledUpAlertHours(technique);
      let correlatedExecutions = 0;

      if (alertHours.size > 0) {
        const alertTimestamps = Array.from(alertHours).sort((a, b) => a - b);
        for (const testHour of testBucket.by_hour.buckets) {
          if (testHour.doc_count === 0) continue;
          for (const alertTs of alertTimestamps) {
            if (Math.abs(testHour.key - alertTs) <= windowMs) {
              correlatedExecutions += testHour.doc_count;
              break;
            }
          }
        }
      }

      return {
        technique,
        testExecutions: testBucket.doc_count,
        correlatedExecutions,
        detected: correlatedExecutions > 0,
      };
    });

    // Sort: detected first, then by test execution count desc
    byTechnique.sort((a, b) => {
      if (a.detected !== b.detected) return a.detected ? -1 : 1;
      return b.testExecutions - a.testExecutions;
    });

    const totalExecutions = byTechnique.reduce((sum, t) => sum + t.testExecutions, 0);
    const correlatedExecutions = byTechnique.reduce((sum, t) => sum + t.correlatedExecutions, 0);
    const detectionRate = totalExecutions > 0
      ? Math.round((correlatedExecutions / totalExecutions) * 1000) / 10
      : 0;
    const testedTechniques = byTechnique.length;
    const detectedTechniques = byTechnique.filter((t) => t.detected).length;

    return {
      overall: {
        detectionRate,
        totalExecutions,
        correlatedExecutions,
        testedTechniques,
        detectedTechniques,
      },
      byTechnique,
    };
  }

  private get alertsForTestDeps(): AlertsForTestDeps {
    return {
      index: this.alertIndex,
      buildEvidenceQuery: buildCrowdStrikeEvidenceQuery,
      buildTimeWindow: buildAlertTimeWindowQuery,
    };
  }

  /**
   * Alerts correlated to one test execution: evidence (binary + host), then
   * technique + host, then technique only when the host is unknown. See
   * services/alerts/alertsForTest.ts.
   */
  async getAlertsForTest(
    techniques: string[],
    timestamp: string,
    windowMinutes: number,
    hostname?: string,
    binaryName?: string,
    bundleName?: string,
  ): Promise<RelatedAlertsResponse> {
    return (await findAlertsForTest(
      this.getEsClient(),
      { techniques, timestamp, windowMinutes, hostname, binaryName, bundleName },
      this.alertsForTestDeps,
    )) as RelatedAlertsResponse;
  }

  /**
   * The same lookup for many executions (the stages of an Executions row),
   * one msearch per tier. Results in input order; null where a search failed.
   */
  async getAlertsForTests(requests: AlertsForTestRequest[]): Promise<Array<RelatedAlertsResponse | null>> {
    return (await findAlertsForTests(this.getEsClient(), requests, this.alertsForTestDeps)) as Array<RelatedAlertsResponse | null>;
  }
}

/** @deprecated use EdrAlertItem (kept for older imports). */
export type CrowdStrikeAlertItem = EdrAlertItem;
