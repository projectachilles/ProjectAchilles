import { apiClient } from '@/hooks/useAuthenticatedApi';
import type { ConfirmedCount, EdrGroupRollup, EdrResultFlags } from '@/lib/edrVendors';

export interface AnalyticsSettings {
  configured: boolean;
  connectionType?: 'cloud' | 'direct';
  indexPattern?: string;
  cloudId?: string;
  node?: string;
  /** '***' placeholder when a CA cert is saved; undefined otherwise. Real PEM is never echoed. */
  caCert?: string;
  tlsInsecureSkipVerify?: boolean;
  writeIndexPrefix?: string;
  writeIndexRollover?: 'none' | 'daily' | 'monthly';
}

export interface DefenseScore {
  /** null when no scored data exists (basis=latest with no pairs). */
  score: number | null;
  basis?: 'latest' | 'executions';
  /** Distinct test x endpoint pairs behind the score (basis=latest). */
  pairCount?: number;
  protectedCount: number;
  /** Documents where defender_detected:true AND is_protected:false. Populated by the dual-query introduced in Wave 5. */
  detectedCount?: number;
  unprotectedCount: number;
  totalExecutions: number;
  /** EDR-only (strict) score; null when there is nothing to score (basis=latest with no pairs). */
  realScore?: number | null;
  realProtectedCount?: number;
  realUnprotectedCount?: number;
  realTotalExecutions?: number;
  /** Combined score against the unfiltered (pre-risk-acceptance) base. Equals `score` when riskAcceptedCount === 0; null when there is nothing to score. */
  rawScore?: number | null;
  riskAcceptedCount?: number;
  /** basis=latest with withNoConclusive: pairs with results but no conclusive one yet. */
  noConclusiveCount?: number;
  /** Confirmed overrides in effect on the results of the period and filters asked for. Absent when none is. */
  confirmed?: ConfirmedCount;
}

export interface TrendDataPoint {
  timestamp: string;
  score: number | null;
  total: number;
  protected: number;
  /** Pre-risk-acceptance "Actual" score; present only when exclusions are active. */
  realScore?: number | null;
  realTotal?: number;
  realProtected?: number;
}

export interface TestBreakdown {
  testUuid: string;
  testName: string;
  protectedCount: number;
  unprotectedCount: number;
  score: number;
}

export interface TechniqueBreakdown {
  technique: string;
  protectedCount: number;
  unprotectedCount: number;
  score: number;
}

export interface BreakdownItem {
  name: string;
  score: number;
  count: number;
  protected: number;
}

export interface OrgBreakdownItem {
  org: string;
  orgName: string;
  score: number;
  count: number;
  protected: number;
}

export interface Execution {
  timestamp: string;
  testUuid: string;
  testName: string;
  hostname: string;
  outcome: string;
  error: number;
  organization?: string;
}

/** Where a result's test version stands against the synced library (absent: the backend could not evaluate it). */
export type ResultVersionState = 'current' | 'older' | 'unknown' | 'not_recorded';

/** The version of the test that produced a result; absent on results recorded before versions were tracked. */
export interface ResultTestVersion {
  built_at: string;
  build_source?: 'built' | 'uploaded';
  commit?: string;
  commit_date?: string;
  fingerprint?: string;
}

export interface TestExecution {
  test_uuid: string;
  test_name: string;
  hostname: string;
  is_protected: boolean;
  org: string;
  timestamp: string;
  error_code?: number;
  error_name?: string;
  test_version?: ResultTestVersion;
  version_state?: ResultVersionState;
}

export interface ErrorTypeBreakdown {
  name: string;
  code: number;
  count: number;
}

export interface TestCoverageItem {
  name: string;
  protected: number;
  unprotected: number;
}

export interface TechniqueDistributionItem {
  technique: string;
  protected: number;
  unprotected: number;
}

export interface HostTestMatrixCell {
  hostname: string;
  testName: string;
  count: number;
}

export interface OrganizationInfo {
  uuid: string;
  shortName: string;
  fullName: string;
}

// ============================================
// New Types for Enhanced Analytics
// ============================================

export type CategoryType = 'intel-driven' | 'mitre-top10' | 'cyber-hygiene' | 'phase-aligned';

/**
 * `EdrResultFlags` adds, per EDR registry vendor (lib/edrVendors.ts):
 * `<key>_detected` (an alert matched this doc's bundle UUID + hostname + time
 * window; BUNDLE-LEVEL, propagates across a bundle's stages),
 * `<key>_stage_detected` (the alert names THIS stage's own binary; drives the
 * per-stage "Detected" badge; may be undefined on old docs, the UI then falls
 * back to the bundle flag), `<key>_prevented` (vendor-confirmed prevention,
 * subset of detected; drives "Prevented"), `<key>_prevention_action`
 * ('quarantined' | 'process_killed' | 'blocked') and `<key>_stage_prevented`
 * (the action came from an alert naming THIS stage; absent on older rows).
 */
export interface EnrichedTestExecution extends TestExecution, EdrResultFlags {
  /** The task that produced the result, from the document's id. Absent when the id is no task's (a seeded document, a legacy bundle document). */
  task_id?: string;
  /** When the run started (`routing.run_started_at`); absent on older results. */
  run_started_at?: string;
  category?: CategoryType;
  subcategory?: string;
  techniques?: string[];
  tactics?: string[];
  target?: string;
  complexity?: 'low' | 'medium' | 'high';
  threat_actor?: string;
  tags?: string[];
  score?: number;
  // Bundle control fields (present when is_bundle_control === true)
  bundle_id?: string;
  bundle_name?: string;
  control_id?: string;
  control_validator?: string;
  /** What the stage does (from bundle_results.json); absent on older documents. */
  control_description?: string;
  is_bundle_control?: boolean;
  /** The test explicitly marked this control as not applicable; meaningful with exit code 0. */
  skipped?: boolean;
  /** The EDR killed the Achilles agent mid-run: protected as a whole, stages unknown. */
  edr_terminated?: boolean;
  /** Vendors that killed the agent, earliest first ('defender' | 'crowdstrike' | 'sentinelone'). */
  edr_terminated_vendors?: string[];
  /** Alert ids that are the evidence for the kill. */
  edr_terminated_alert_ids?: string[];
  stages_unknown?: boolean;
  /**
   * An EDR blocked the test at launch (the agent reported exit 260) and the
   * EDR's own prevention alert proves it: protected as a whole, no stage ran.
   */
  edr_launch_blocked?: boolean;
  /** Vendors whose alert proves the launch block, earliest first. */
  launch_block_vendors?: string[];
  /** Ids of the proving alert docs. */
  launch_block_alert_ids?: string[];
}

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
    hasNext: boolean;
    hasPrevious: boolean;
  };
}

export interface FilterOption {
  value: string;
  label: string;
  count: number;
}

/** Every filter-dropdown list, from GET /analytics/filter-options (one ES query). */
export interface FilterOptionsResponse {
  tests: string[];
  techniques: string[];
  hostnames: FilterOption[];
  categories: FilterOption[];
  threatActors: FilterOption[];
  tags: FilterOption[];
  errorNames: FilterOption[];
  errorCodes: FilterOption[];
  bundleNames: FilterOption[];
}

export interface CategoryBreakdownItem {
  category: CategoryType;
  score: number;
  count: number;
  protected: number;
  unprotected: number;
}

export interface ThreatActorCoverageItem {
  threatActor: string;
  coverage: number;
  testCount: number;
  protectedCount: number;
  totalExecutions: number;
  /** basis=latest only: test x endpoint pairs. */
  pairCount?: number;
  /** basis=latest only: ISO time of the actor's most recent pair result. */
  lastTestedAt?: string;
}

/** Fleet result of one test (or bundle) over the last 90 days, latest pair per host. */
export interface TestResultItem {
  testUuid: string;
  pairCount: number;
  protectedCount: number;
  hostCount: number;
  lastRunAt: string;
}

/** Per-technique latest-result outcomes (per-stage test x endpoint pairs). */
export interface TechniqueOutcomeItem {
  technique: string;
  protected: number;
  detected: number;
  unprotected: number;
  lastTestedAt: string;
}

/** One "blocked at stage N" row of the chain-depth card; stage 4 = "4+". */
export interface ChainDepthBucket {
  stage: 1 | 2 | 3 | 4;
  blocked: number;
  alertedNotBlocked: number;
  bundleNames: string[];
}

/** How deep attack chains get: latest run per (org, bundle, host), non-cyber-hygiene bundles. */
export interface ChainDepthResponse {
  chains: number;
  buckets: ChainDepthBucket[];
  endToEnd: number;
  endToEndAlerted: number;
  endToEndBundleNames: string[];
  /** End-to-end chains where an EDR alerted; a bundle can also be in the undetected list. */
  endToEndAlertedBundleNames: string[];
  /** End-to-end chains with no alert. */
  endToEndUndetectedBundleNames: string[];
  /** Latest run had an errored / pre-execution-blocked stage: in no row. */
  inconclusive: number;
  /** Of inconclusive: latest run had a stage blocked before it ran (260); technique not evaluated. Absent on older backends. */
  blockedBeforeRun?: number;
  blockedBeforeRunBundleNames?: string[];
  /** Of inconclusive: latest run had a stage error (e.g. 999). Absent on older backends. */
  stageErrors?: number;
  /** Latest run's agent was killed by the EDR: counted in `chains`, but in no stage row and not end to end. Absent on older backends. */
  agentTerminated?: number;
  agentTerminatedBundleNames?: string[];
}

/** A group of chains on the Stage coverage card. */
export interface StageCoverageGroup {
  count: number;
  /** Distinct bundle names, sorted. */
  bundleNames: string[];
}

/**
 * Stages caught in each attack chain's latest run: the chains of chain depth,
 * minus runs with no stages (EDR killed the agent, or blocked the test at
 * launch). The four groups add up to `chains`.
 */
export interface StageCoverageResponse {
  chains: number;
  /** Of those, protected under the Defense Score's any-stage rule. */
  chainsProtected: number;
  stagesRan: number;
  blocked: number;
  /** Stages an EDR alert named itself, not blocked. */
  detected: number;
  through: number;
  /** Percent of stages caught; null when no stage ran. */
  coverage: number | null;
  /** Ran every stage, exactly one caught. */
  singleStage: StageCoverageGroup;
  /** One stage caught, later stages skipped: stopped at its first block. */
  depthNotTested: StageCoverageGroup;
  layered: StageCoverageGroup;
  noneCaught: StageCoverageGroup;
}

// Score movement (GET /api/analytics/score-movement)

/** Where a failure in play came from, decided at its first failing moment. */
export type MovementOrigin = 'open_at_start' | 'older_retested' | 'regression' | 'new_test' | 'first_on_endpoint';
/** What became of a failure in play by the end of the period. */
export type MovementOutcome = 'fixed' | 'still_failing' | 'not_retested' | 'left_untested';

/** One test on one endpoint in a score movement list. */
export interface MovementRow {
  testUuid: string;
  /** Bundle name for a bundle pair. */
  testName: string;
  controlId?: string;
  hostname: string;
  /** Absent on newStopped rows. */
  origin?: MovementOrigin;
  /** First result of the failing run the row describes (ISO); null when openBeforePeriod or never failing. */
  failingSince: string | null;
  /** That failing run includes the result before the period, so its true start was not read. */
  openBeforePeriod?: true;
  /** First protected result after that failing run (ISO). */
  fixedAt?: string;
  lastResultAt: string;
}
/** At most MOVEMENT_LIST_LIMIT rows; total is the full count. */
export interface MovementList {
  total: number;
  rows: MovementRow[];
}
export type MovementListKey = 'fixed' | 'stillFailing' | 'notRetested' | 'leftUntested' | 'newStopped' | 'newGotThrough';
/** The work lists a re-test plan is offered for. */
export type RetestListKey = 'stillFailing' | 'notRetested' | 'leftUntested';
/** One failed test with the distinct hostnames it failed on. */
export interface RetestPlanTest {
  testUuid: string;
  testName: string;
  hostnames: string[];
}
export interface RetestPlan {
  tests: RetestPlanTest[];
  runs: number;
  truncated?: true;
}
export interface ScoreMovementResponse {
  window: { from: string; to: string; label: string };
  /** Score pairs in the score at from / at to. */
  pairs: { start: number; end: number };
  /** Unprotected score pairs at from / at to (the score's own counts). */
  failing: { start: number; end: number };
  /** failing.end = stillFailing + notRetested + fixedButCounted + countedTwice. */
  scoreDifference: { fixedButCounted: number; countedTwice: number };
  failures: {
    total: number;
    fixed: number;
    stillFailing: number;
    notRetested: number;
    leftUntested: number;
    fixRate: number | null;
    origins: { openAtStart: number; olderRetested: number; regression: number; newTest: number; firstOnEndpoint: number };
  };
  /** First period result of every pair of a new attack test (cyber-hygiene left out). */
  newTests: {
    tests: number;
    pairs: number;
    stopped: number;
    gotThrough: number;
    rate: number | null;
    gotThroughFixed: number;
    gotThroughOpen: number;
  };
  regressed: { total: number; fixed: number };
  /** Pairs with no prior result that are not new-test pairs. */
  firstOnEndpoint: { pairs: number; stopped: number };
  /** Open failures a risk acceptance removes entirely; null when nothing is excluded. */
  riskAccepted: number | null;
  lists: Record<MovementListKey, MovementList>;
  /** Re-test plan per work list; absent from an older server. */
  retest?: Record<RetestListKey, RetestPlan>;
}

export interface ExecutionActivityDay {
  date: string;
  protected: number;
  unprotected: number;
  inconclusive: number;
}

export interface ExecutionActivityResponse {
  days: ExecutionActivityDay[];
  lastExecutionAt: string | null;
  executions7d: number;
  protectedPct7d: number | null;
  endpointsTested7d: number;
}

export interface DefenseScoreByHostItem {
  hostname: string;
  score: number;
  protected: number;
  unprotected: number;
  total: number;
}

export interface CanonicalTestCount {
  count: number;
  tests: string[];
  days: number;
}

export interface ErrorRateResponse {
  errorRate: number;
  errorCount: number;
  conclusiveCount: number;
  totalTestActivity: number;
}

export interface ErrorRateTrendDataPoint {
  timestamp: string;
  errorRate: number | null; // percentage 0-100; null = no data
  errorCount: number;     // rolling window error count
  conclusiveCount: number; // rolling window conclusive count
  total: number;          // errorCount + conclusiveCount
}

export interface ExtendedFilterParams {
  org?: string;
  from?: string;
  to?: string;
  tests?: string;
  techniques?: string;
  hostnames?: string;
  categories?: string;
  threatActors?: string;
  tags?: string;
  errorNames?: string;
  errorCodes?: string;
  bundleNames?: string;
  result?: 'all' | 'protected' | 'unprotected' | 'inconclusive';
  scoringMode?: 'all-stages' | 'any-stage';
}

/** One time bucket of the activity strip: its two instants (both inclusive) and its runs by outcome. */
export interface ExecutionsActivityBucket {
  from: string;
  to: string;
  protected: number;
  unprotected: number;
  noVerdict: number;
}

export interface ExecutionsActivityResponse {
  interval: 'hour' | 'day' | 'week';
  /** The IANA zone the buckets were cut in. */
  timeZone: string;
  /** Oldest first, zero-filled. */
  buckets: ExecutionsActivityBucket[];
  /** The window was longer than 365 days: only its last 365 are here. */
  capped?: true;
  /** The bundle-run limit was reached: the counts are a lower bound. */
  truncated?: true;
}

/** Verdict filter for the executions table (latest-basis outcome breakdown rows). */
export type ExecutionVerdict = 'protected' | 'prevented' | 'detected' | 'silent';

export interface OutcomeBreakdown {
  pairCount: number;
  protected: number;
  prevented: number;
  detected: number;
  silent: number;
  noConclusive: number;
  riskAccepted: number;
  windowLabel: string;
}

export interface PaginatedExecutionsParams extends ExtendedFilterParams {
  verdict?: ExecutionVerdict;
  /** Only results whose test version is in this state (400/503 from the backend when it cannot evaluate versions). */
  versionState?: ResultVersionState;
  page?: number;
  pageSize?: number;
  sortField?: string;
  sortOrder?: 'asc' | 'desc';
  grouped?: boolean;
  /** Only this test: its id, or a bundle's id. `tests` matches names; this is exact (a coverage matrix pair's runs). */
  testUuid?: string;
}

// ── Coverage matrix (GET /analytics/coverage-matrix) ───────────────────────
// Mirrors backend/src/types/analytics.ts. Every value is the server's: the
// page draws a state, it never works one out.

/** What a cell shows. "Caught" is protected + detected. */
export type MatrixVerdict = 'protected' | 'detected' | 'unprotected' | 'no_verdict' | 'risk_accepted';

/** A cyber-hygiene bundle on one host (or summed): its controls' latest results. */
export interface MatrixRatio {
  compliant: number;
  evaluated: number;
  notAssessed: number;
  accepted: number;
}

export interface MatrixCell {
  /** Index into `hosts` (rows = tests) or into `tests` (rows = hosts). */
  i: number;
  /** Absent on a cell that has `ratio`. */
  verdict?: MatrixVerdict;
  ratio?: MatrixRatio;
  /** Time of the result shown. */
  at: string;
  /** Earlier conclusive verdicts of the pair, one per day, newest first, at most 6. */
  earlier?: MatrixVerdict[];
  /** The result shown reads as it does because a person confirmed a reading's proposal. Absent otherwise. */
  confirmed?: true;
}

export interface MatrixCounts {
  protected: number;
  detected: number;
  unprotected: number;
  noVerdict: number;
  riskAccepted: number;
  neverRun: number;
}

export interface MatrixHost {
  /** `<organization id>|<hostname>`. */
  key: string;
  hostname: string;
  org: string | null;
  counts: MatrixCounts;
  ratio: MatrixRatio;
}

export interface MatrixTest {
  key: string;
  testUuid: string;
  name: string;
  /** A standalone test, a multi-stage attack chain, or a cyber-hygiene bundle (ratio cells). */
  kind: 'test' | 'chain' | 'controls';
  category?: string;
  counts: MatrixCounts;
  ratio?: MatrixRatio;
}

export type MatrixTestRow = MatrixTest & { cells: MatrixCell[] | null };

export interface CoverageMatrixTestsResponse {
  rows: 'tests';
  windowLabel: string;
  /** Most exposed first; empty when `cellsIncluded` is false. */
  hosts: MatrixHost[];
  hostCount: number;
  tests: MatrixTestRow[];
  testCount: number;
  /** False above the server's host limit: counts only, no cells, no hosts. */
  cellsIncluded: boolean;
  truncated: boolean;
}

export type MatrixHostRow = MatrixHost & { cells: MatrixCell[] };

export interface CoverageMatrixHostsResponse {
  rows: 'hosts';
  windowLabel: string;
  tests: MatrixTest[];
  testCount: number;
  hosts: MatrixHostRow[];
  hostCount: number;
  page: number;
  pageSize: number;
  truncated: boolean;
}

// Grouped execution result (one per collapsed display row)
/** `EdrGroupRollup`: per registry vendor, `<key>Detected` / `<key>Prevented` when any member is. */
export interface ExecutionGroup extends EdrGroupRollup {
  groupKey: string;
  type: 'bundle' | 'standalone';
  representative: EnrichedTestExecution;
  members: EnrichedTestExecution[];
  protectedCount: number;
  unprotectedCount: number;
  totalCount: number;
}

// Response shape for grouped/collapsed pagination
export interface GroupedPaginatedResponse {
  groups: ExecutionGroup[];
  pagination: {
    page: number;
    pageSize: number;
    totalGroups: number;
    totalDocuments: number;
    totalPages: number;
    hasNext: boolean;
    hasPrevious: boolean;
  };
}

export interface IndexInfo {
  name: string;
  docsCount: number;
  storeSize: number;
  status: string;
}

export interface ArchiveResult {
  success: boolean;
  archived: number;
  errors: string[];
}

// ============================================
// Risk Acceptance Types
// ============================================

export type RiskScope = 'host' | 'global';

export interface RiskAcceptance {
  acceptance_id: string;
  test_name: string;
  control_id?: string;
  hostname?: string;
  scope?: RiskScope;
  justification: string;
  accepted_by: string;
  accepted_by_name: string;
  accepted_at: string;
  status: 'active' | 'revoked';
  revoked_at?: string;
  revoked_by?: string;
  revoked_by_name?: string;
  revocation_reason?: string;
}

export interface AcceptRiskRequest {
  test_name: string;
  control_id?: string;
  hostname?: string;
  scope?: RiskScope;
  justification: string;
}

export interface TestFleetStage {
  controlId: string;
  validator?: string;
  description?: string;
  blocked: number;
  detected: number;
  through: number;
  hosts: number;
  lastRunAt: string;
}

export interface TestFleetResponse {
  headline: { hostCount: number; pairCount: number; stoppedCount: number; lastRunAt: string | null };
  stages: TestFleetStage[];
  stoppedBeforeStage: number;
}

export const analyticsApi = {
  // Settings
  async getSettings(): Promise<AnalyticsSettings> {
    const response = await apiClient.get('/analytics/settings');
    return response.data;
  },

  async saveSettings(settings: {
    connectionType: 'cloud' | 'direct';
    cloudId?: string;
    apiKey?: string;
    node?: string;
    username?: string;
    password?: string;
    indexPattern?: string;
    caCert?: string;
    tlsInsecureSkipVerify?: boolean;
    writeIndexPrefix?: string;
    writeIndexRollover?: 'none' | 'daily' | 'monthly';
  }): Promise<{ success: boolean }> {
    const response = await apiClient.post('/analytics/settings', settings);
    return response.data;
  },

  async testConnection(settings: {
    connectionType: 'cloud' | 'direct';
    cloudId?: string;
    apiKey?: string;
    node?: string;
    username?: string;
    password?: string;
    caCert?: string;
    tlsInsecureSkipVerify?: boolean;
  }): Promise<{ success: boolean; version?: string; error?: string }> {
    const response = await apiClient.post('/analytics/settings/test', settings);
    return response.data;
  },

  // Analytics endpoints
  async getDefenseScore(params?: {
    org?: string;
    from?: string;
    to?: string;
    scoringMode?: 'all-stages' | 'any-stage';
    basis?: 'latest' | 'executions';
    /** basis=latest: also count pairs with no conclusive result (one more query). */
    withNoConclusive?: boolean;
  }): Promise<DefenseScore> {
    const response = await apiClient.get('/analytics/defense-score', { params });
    return response.data;
  },

  async getDefenseScoreTrend(params?: {
    org?: string;
    from?: string;
    to?: string;
    interval?: 'hour' | 'day' | 'week';
    windowDays?: number;
    scoringMode?: 'all-stages' | 'any-stage';
    /** Attack-simulation-only scoping — drops cyber-hygiene + skipped stages. */
    excludeCyberHygiene?: boolean;
    basis?: 'latest' | 'executions';
  }): Promise<TrendDataPoint[]> {
    const response = await apiClient.get('/analytics/defense-score/trend', { params });
    return response.data;
  },

  async getDefenseScoreByTest(params?: {
    org?: string;
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<TestBreakdown[]> {
    const response = await apiClient.get('/analytics/defense-score/by-test', { params });
    return response.data;
  },

  async getDefenseScoreByTechnique(params?: {
    org?: string;
    from?: string;
    to?: string;
  }): Promise<TechniqueBreakdown[]> {
    const response = await apiClient.get('/analytics/defense-score/by-technique', { params });
    return response.data;
  },

  async getRecentExecutions(params?: {
    org?: string;
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<TestExecution[]> {
    const response = await apiClient.get('/analytics/executions', { params });
    return response.data;
  },

  async getOrganizations(): Promise<(string | OrganizationInfo)[]> {
    const response = await apiClient.get('/analytics/organizations');
    return response.data;
  },

  async getUniqueHostnames(params?: { org?: string }): Promise<number> {
    const response = await apiClient.get('/analytics/unique-hostnames', { params });
    return response.data.count;
  },

  async getUniqueTests(params?: { org?: string }): Promise<number> {
    const response = await apiClient.get('/analytics/unique-tests', { params });
    return response.data.count;
  },

  // New endpoints for advanced visualizations
  async getResultsByErrorType(params?: {
    org?: string;
    from?: string;
    to?: string;
    tests?: string;
    techniques?: string;
  }): Promise<ErrorTypeBreakdown[]> {
    const response = await apiClient.get('/analytics/results-by-error-type', { params });
    return response.data;
  },

  async getTestCoverage(params?: {
    org?: string;
    from?: string;
    to?: string;
    tests?: string;
    techniques?: string;
    basis?: 'latest' | 'executions';
  }): Promise<TestCoverageItem[]> {
    const response = await apiClient.get('/analytics/test-coverage', { params });
    return response.data;
  },

  async getTechniqueDistribution(params?: {
    org?: string;
    from?: string;
    to?: string;
    tests?: string;
    techniques?: string;
    basis?: 'latest' | 'executions';
  }): Promise<TechniqueDistributionItem[]> {
    const response = await apiClient.get('/analytics/technique-distribution', { params });
    return response.data;
  },

  async getHostTestMatrix(params?: {
    org?: string;
    from?: string;
    to?: string;
    tests?: string;
    techniques?: string;
  }): Promise<HostTestMatrixCell[]> {
    const response = await apiClient.get('/analytics/host-test-matrix', { params });
    return response.data;
  },

  async getAvailableTests(): Promise<string[]> {
    const response = await apiClient.get('/analytics/available-tests');
    return response.data;
  },

  async getAvailableTechniques(): Promise<string[]> {
    const response = await apiClient.get('/analytics/available-techniques');
    return response.data;
  },

  async getExecutedTestUuids(): Promise<string[]> {
    const response = await apiClient.get('/analytics/executed-test-uuids');
    return response.data.uuids;
  },

  // ============================================
  // New Endpoints for Enhanced Analytics
  // ============================================

  async getPaginatedExecutions(params: PaginatedExecutionsParams): Promise<PaginatedResponse<EnrichedTestExecution>> {
    const response = await apiClient.get('/analytics/executions/paginated', { params });
    return response.data;
  },

  async getGroupedPaginatedExecutions(params: PaginatedExecutionsParams): Promise<GroupedPaginatedResponse> {
    const response = await apiClient.get('/analytics/executions/paginated', {
      params: { ...params, grouped: true },
    });
    return response.data;
  },

  async getAvailableHostnames(params?: { org?: string; from?: string; to?: string }): Promise<FilterOption[]> {
    const response = await apiClient.get('/analytics/available-hostnames', { params });
    return response.data;
  },

  async getAvailableCategories(params?: { org?: string; from?: string; to?: string }): Promise<FilterOption[]> {
    const response = await apiClient.get('/analytics/available-categories', { params });
    return response.data;
  },

  async getAvailableThreatActors(params?: { org?: string; from?: string; to?: string }): Promise<FilterOption[]> {
    const response = await apiClient.get('/analytics/available-threat-actors', { params });
    return response.data;
  },

  async getAvailableTags(params?: { org?: string; from?: string; to?: string }): Promise<FilterOption[]> {
    const response = await apiClient.get('/analytics/available-tags', { params });
    return response.data;
  },

  async getAvailableErrorNames(params?: { org?: string; from?: string; to?: string }): Promise<FilterOption[]> {
    const response = await apiClient.get('/analytics/available-error-names', { params });
    return response.data;
  },

  async getAvailableErrorCodes(params?: { org?: string; from?: string; to?: string }): Promise<FilterOption[]> {
    const response = await apiClient.get('/analytics/available-error-codes', { params });
    return response.data;
  },

  async getFilterOptions(params?: { org?: string; from?: string; to?: string }): Promise<FilterOptionsResponse> {
    const response = await apiClient.get('/analytics/filter-options', { params });
    return response.data;
  },

  async getAvailableBundleNames(params?: { org?: string; from?: string; to?: string }): Promise<FilterOption[]> {
    const response = await apiClient.get('/analytics/available-bundle-names', { params });
    return response.data;
  },

  async getDefenseScoreByCategory(params?: { org?: string; from?: string; to?: string }): Promise<CategoryBreakdownItem[]> {
    const response = await apiClient.get('/analytics/defense-score/by-category', { params });
    return response.data;
  },

  async getThreatActorCoverage(params?: {
    org?: string;
    from?: string;
    to?: string;
    scoringMode?: 'all-stages' | 'any-stage';
    basis?: 'latest' | 'executions';
  }): Promise<ThreatActorCoverageItem[]> {
    const response = await apiClient.get('/analytics/threat-actor-coverage', { params });
    return response.data;
  },

  /** Per-test fleet results (last 90 days, latest pair per host) for the test library. */
  async getTestResults(params?: ExtendedFilterParams): Promise<TestResultItem[]> {
    const response = await apiClient.get('/analytics/test-results', { params });
    return response.data;
  },

  /** Per-stage fleet split for one test (latest pair per host, 90 days). */
  async getTestFleet(uuid: string): Promise<TestFleetResponse> {
    const response = await apiClient.get(`/analytics/test-results/${encodeURIComponent(uuid)}/stages`);
    return response.data;
  },

  async getTechniqueOutcomes(params?: { org?: string; from?: string; to?: string }): Promise<TechniqueOutcomeItem[]> {
    const response = await apiClient.get('/analytics/technique-outcomes', { params });
    return response.data;
  },

  /** Always latest-result posture; takes every filter-bar param. */
  async getChainDepth(params?: ExtendedFilterParams & { basis?: 'latest' | 'executions' }): Promise<ChainDepthResponse> {
    const response = await apiClient.get('/analytics/chain-depth', { params });
    return response.data;
  },

  async getStageCoverage(params?: ExtendedFilterParams): Promise<StageCoverageResponse> {
    const response = await apiClient.get('/analytics/stage-coverage', { params });
    return response.data;
  },

  async getScoreMovement(params?: ExtendedFilterParams): Promise<ScoreMovementResponse> {
    const response = await apiClient.get('/analytics/score-movement', { params });
    return response.data;
  },

  /** The latest result per test and host: rows of tests. */
  async getCoverageMatrix(params?: ExtendedFilterParams): Promise<CoverageMatrixTestsResponse> {
    const response = await apiClient.get('/analytics/coverage-matrix', { params: { ...params, rows: 'tests' } });
    return response.data;
  },

  /**
   * One page of the matrix's hosts, most exposed first. With `test` (and
   * `state`) the hosts that have a cell for that test (in that state). The
   * filter is `state`: `verdict` is the executions list's, with other values.
   */
  async getCoverageMatrixHosts(
    params: ExtendedFilterParams | undefined,
    view: { page: number; pageSize: number; test?: string; state?: MatrixVerdict },
  ): Promise<CoverageMatrixHostsResponse> {
    const response = await apiClient.get('/analytics/coverage-matrix', { params: { ...params, rows: 'hosts', ...view } });
    return response.data;
  },

  /**
   * Runs per time bucket over the filter window, for the strip above All
   * Executions. `tz` is the IANA zone the buckets are cut in. The server
   * ignores the outcome filters here, as for the coverage matrix.
   */
  async getExecutionsActivity(params: ExtendedFilterParams | undefined, tz: string): Promise<ExecutionsActivityResponse> {
    const response = await apiClient.get('/analytics/executions/activity', { params: { ...params, tz } });
    return response.data;
  },

  async getOutcomeBreakdown(
    params?: ExtendedFilterParams & { scoringMode?: 'all-stages' | 'any-stage'; basis?: 'latest' },
  ): Promise<OutcomeBreakdown> {
    const response = await apiClient.get('/analytics/outcome-breakdown', { params });
    return response.data;
  },

  async getExecutionActivity(params?: { org?: string; days?: number }): Promise<ExecutionActivityResponse> {
    const response = await apiClient.get('/analytics/execution-activity', { params });
    return response.data;
  },

  async getDefenseScoreByHostname(params?: {
    org?: string;
    from?: string;
    to?: string;
    limit?: number;
    scoringMode?: 'all-stages' | 'any-stage';
    basis?: 'latest' | 'executions';
  }): Promise<DefenseScoreByHostItem[]> {
    const response = await apiClient.get('/analytics/defense-score/by-hostname', { params });
    return response.data;
  },

  async getCanonicalTestCount(params?: { org?: string; days?: number }): Promise<CanonicalTestCount> {
    const response = await apiClient.get('/analytics/canonical-test-count', { params });
    return response.data;
  },

  async getErrorRate(params?: { org?: string; from?: string; to?: string }): Promise<ErrorRateResponse> {
    const response = await apiClient.get('/analytics/error-rate', { params });
    return response.data;
  },

  async getErrorRateTrend(params?: {
    org?: string;
    from?: string;
    to?: string;
    interval?: 'hour' | 'day' | 'week';
    windowDays?: number;
  }): Promise<ErrorRateTrendDataPoint[]> {
    const response = await apiClient.get('/analytics/error-rate/trend', { params });
    return response.data;
  },

  // Index management
  async listIndices(pattern?: string): Promise<IndexInfo[]> {
    const response = await apiClient.get('/analytics/indices', {
      params: pattern ? { pattern } : undefined,
    });
    return response.data.indices;
  },

  // Archive operations
  async archiveExecutions(groupKeys: string[]): Promise<ArchiveResult> {
    const response = await apiClient.post('/analytics/executions/archive', { groupKeys });
    return response.data;
  },

  async archiveExecutionsByDate(before: string): Promise<ArchiveResult> {
    const response = await apiClient.post('/analytics/executions/archive-by-date', { before });
    return response.data;
  },

  // Risk acceptance operations
  async acceptRisk(request: AcceptRiskRequest): Promise<RiskAcceptance> {
    const response = await apiClient.post('/risk-acceptances', request);
    return response.data.data;
  },

  async revokeRisk(id: string, reason: string): Promise<RiskAcceptance> {
    const response = await apiClient.post(`/risk-acceptances/${id}/revoke`, { reason });
    return response.data.data;
  },

  async listAcceptances(filters?: {
    status?: 'active' | 'revoked';
    test_name?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ data: RiskAcceptance[]; total: number }> {
    const response = await apiClient.get('/risk-acceptances', { params: filters });
    return { data: response.data.data, total: response.data.total };
  },

  async lookupAcceptances(testNames: string[]): Promise<Record<string, RiskAcceptance[]>> {
    const response = await apiClient.post('/risk-acceptances/lookup', { test_names: testNames });
    return response.data.data;
  },
};
