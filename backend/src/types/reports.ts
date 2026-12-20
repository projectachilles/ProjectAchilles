// Execution report payload — GET /api/reports/executions.
// Mirrored in frontend/src/services/api/reports.ts; change both together.

import type { EdrVendorKey } from '../services/outcomes/vendors.js';
import type { StageCoverageResponse } from './analytics.js';
import type { ResultVersionState } from './testVersion.js';

export type StageOutcome =
  | 'protected'
  | 'prevented'
  | 'detected'
  | 'unprotected'
  | 'inconclusive'
  | 'skipped';

export type OutcomeCounts = Record<StageOutcome, number>;

export type TimeBucket = 'hour' | 'day' | 'week' | 'month';

export interface ReportWindow {
  /** '1d' | '7d' | '30d' | '90d' | 'all' | 'custom', derived from the bounds. */
  preset: string;
  /** e.g. 'Last 30 days', 'All time', 'Custom range'. */
  label: string;
  /** Absolute bounds every query used (resolved once at request start). */
  effectiveFrom: string;
  effectiveTo: string;
  /** Timeline axis (spec §5.5 rule 4). */
  axisFrom: string;
  axisTo: string;
  bucket: TimeBucket;
  firstExecution: string | null;
  lastExecution: string | null;
}

/** Optional report sections that depend on a fallible lookup outside the required queries. */
export type ReportEnrichment = 'defenseScore' | 'stageCoverage' | 'alerts' | 'startTimes' | 'acceptedRisks' | 'readings';

export interface ReportMeta {
  reportId: string;
  generatedAt: string;
  tz: string;
  /** id: the agent-org filter from the URL. name: that org's short name or, with no org in the URL,
   *  the console identity's full name (saved in Settings, else CONSOLE_ORG_NAME / ORGANIZATION_NAME);
   *  null when neither applies. */
  org: { id: string | null; name: string | null };
  /** Applied filter-bar params, echoed (non-empty values only). */
  filters: Record<string, string>;
  /** Active outcome-selecting filters, e.g. ['result=unprotected']. */
  outcomeFiltered: string[];
  window: ReportWindow;
  truncation: { runs: boolean; tests: boolean; lanes: boolean };
  /** Section-level degradations, human readable. */
  warnings: string[];
  /**
   * Optional enrichments that failed or timed out (spec §5.7). The matching section says
   * the data is unavailable or incomplete; for `'alerts'` the alerts that were found are
   * still listed and unchecked runs are marked via `ReportRun.alertsChecked`. Empty when
   * everything succeeded or was not applicable.
   */
  /**
   * Set when the report was asked for run readings: `included` when the listed runs carry the ones they
   * have, `not_listed` when the report has too many runs for the per-run pages the readings are printed on.
   * Absent otherwise (every report nobody asked readings for).
   */
  readings?: 'included' | 'not_listed';
  unavailable: ReportEnrichment[];
  /** Set when part of the data in scope could not be read (partial shard failure); the cover shows a banner. */
  partial: { failedShards: number; totalShards: number } | null;
  /** EDR vendors configured for this report; empty means EDR content is omitted silently (matching the console). */
  edrVendors: EdrVendorKey[];
}

export interface ReportTotals {
  runs: number;
  /** True above 10,000 runs, where the count comes from HyperLogLog. */
  runsApproximate: boolean;
  /** Stage results excluding skipped stages. */
  stageResults: number;
  endpoints: number;
  tests: number;
  techniques: number;
  tactics: number;
  actors: number;
  outcomes: OutcomeCounts;
  highImpactUnprotected: number;
  /**
   * Confirmed overrides in effect on the results in scope (run readings: a person confirmed what a
   * reading proposed, and the outcomes above count it). Absent when there is none. `setAside`: of
   * those, the ones that set an EDR's evidence aside.
   */
  confirmed?: { overrides: number; setAside: number };
}

export interface ReportDefenseScore {
  score: number | null;
  /** Score before accepted-risk exclusion; null when nothing is excluded. */
  rawScore: number | null;
  riskAcceptedCount: number;
}

export interface ReportTimelineLane {
  testKey: string;
  name: string;
  runs: number;
}

export interface ReportTimelineBucket {
  start: string;
  lanes: { testKey: string; runs: number; outcomes: OutcomeCounts }[];
}

export interface ReportTimeline {
  lanes: ReportTimelineLane[];
  buckets: ReportTimelineBucket[];
}

export interface ReportStage {
  controlId: string | null;
  name: string;
  order: number;
  techniques: string[];
  tactics: string[];
  outcomes: OutcomeCounts;
  /** Correlated alert counts from the runs list (the newest RUNS_CAP runs). */
  alerts: Record<EdrVendorKey, number>;
}

export interface ReportTest {
  testKey: string;
  name: string;
  isBundle: boolean;
  category: string | null;
  subcategory: string | null;
  severity: string | null;
  score: number | null;
  target: string[];
  complexity: string | null;
  threatActor: string | null;
  tags: string[];
  description: string | null;
  runs: number;
  endpoints: number;
  lastRun: string | null;
  outcomes: OutcomeCounts;
  stages: ReportStage[];
}

export interface ReportOtherTest {
  testKey: string;
  name: string;
  runs: number;
  outcomes: OutcomeCounts;
}

export interface ReportTechnique {
  id: string;
  name: string | null;
  tactic: string | null;
  outcomes: OutcomeCounts;
  testKeys: string[];
}

export interface ReportActor {
  name: string;
  testKeys: string[];
  runs: number;
  outcomes: OutcomeCounts;
}

export interface ReportHost {
  hostname: string;
  runs: number;
  outcomes: OutcomeCounts;
}

export interface ReportFinding {
  techniqueId: string;
  techniqueName: string | null;
  tactic: string | null;
  highImpact: boolean;
  outcomes: OutcomeCounts;
  testKeys: string[];
  testNames: string[];
  acceptedRisk: boolean;
  guidance: { testKey: string; testName: string; excerpt: string | null } | null;
}

/**
 * name, techniques and tactics are present only when the report has at most
 * RUN_STRIP_MAX_RUNS runs (the run-strip appendix); above that they are omitted
 * to keep the payload under the 4.5 MB serverless response limit. Read them
 * from tests[].stages by controlId instead.
 */
export interface ReportRunStage {
  controlId: string | null;
  name?: string;
  order: number;
  outcome: StageOutcome;
  exitCode: number | null;
  techniques?: string[];
  tactics?: string[];
  highImpact: boolean;
  /**
   * Set when a person's confirmation is why the stage reads as it does: the EDRs' own evidence alone
   * gives another outcome. `prevented` / `detected`: evidence a person confirmed. `not_prevented` /
   * `not_detected`: evidence of an EDR a person set aside. The report marks such a stage.
   */
  confirmed?: 'prevented' | 'detected' | 'not_prevented' | 'not_detected';
}

export interface ReportAlert {
  vendor: EdrVendorKey;
  title: string;
  severity: string;
  status: string;
  createdAt: string;
  /** Lowercased control token from the evidence binary; null = bundle-level. The first of `stageControlIds`. */
  stageControlId: string | null;
  /**
   * Every stage token the evidence names (the run's own evidence when the run records its start),
   * in evidence order; [] = bundle-level. The alert is credited to each.
   */
  stageControlIds: string[];
  preventionAction: string | null;
  portalUrl: string | null;
  autoResolvedAt: string | null;
}

/** The version of the test that produced a run, from its documents' f0rtika.test_version. */
export interface ReportRunVersion {
  /** Full commit the test binary was built from; null for a custom test, an unstamped build or no record. */
  commit: string | null;
  /** Omitted when the synced library could not be read while the report was built. */
  state?: ResultVersionState;
}

export interface ReportRun {
  key: string;
  testKey: string;
  testName: string;
  hostname: string;
  completedAt: string;
  startedAt: string | null;
  taskId: string | null;
  stages: ReportRunStage[];
  /** Stage docs beyond MEMBERS_CAP that were not fetched. */
  moreStages: number;
  alerts: ReportAlert[];
  /**
   * True when every configured EDR vendor completed a search for this run.
   * False means not (fully) checked, which is not the same as "no alerts".
   */
  alertsChecked: boolean;
  /** Set when the EDR killed the agent during this run: protected as a whole, stages unknown. */
  agentTerminated?: { vendors: EdrVendorKey[]; alertIds: string[] };
  /** Compared with the test library synced on the console when the report was generated. */
  version: ReportRunVersion;
  /** A model's explanation of the run, when the report was asked for run readings and the run has one. */
  reading?: ReportRunReading;
}

/**
 * A model's explanation of one run's evidence, as the console's reading card shows it: the text, and the
 * facts decided in code that go with it. Never the reading's proposal: what a reading proposes counts only
 * once a person confirms it, and then the run's stages say so.
 */
export interface ReportRunReading {
  text: string;
  causeEstablished: boolean;
  /** The reading concludes something the console's own check of the evidence did not support. */
  unsupported: boolean;
  /** The evidence items the text cites (`E3`): for an alert, whether it is inside the run and whether its action was Achilles' own. */
  cited: Array<{ id: string; kind: string; title: string; inRun?: boolean; ownMitigation?: true }>;
  model: string;
  readAt: string;
}

export interface AcceptedRiskRow {
  testName: string;
  controlId: string | null;
  hostname: string | null;
  scope: 'host' | 'global';
  justification: string;
  acceptedBy: string;
  acceptedAt: string;
}

export interface ExecutionReport {
  meta: ReportMeta;
  totals: ReportTotals;
  defenseScore: ReportDefenseScore | null;
  /**
   * Stage coverage of the attack chains for the report's filters: the latest run of each chain in
   * the window, like the dashboard card (not every run, unlike the rest of the report). null when
   * the lookup failed ('stageCoverage' in meta.unavailable) or the report is empty.
   */
  stageCoverage: StageCoverageResponse | null;
  timeline: ReportTimeline;
  tests: ReportTest[];
  otherTests: ReportOtherTest[];
  techniques: ReportTechnique[];
  actors: ReportActor[];
  hosts: ReportHost[];
  findings: ReportFinding[];
  runs: ReportRun[];
  /** null when the caller lacks analytics:risk:read. */
  acceptedRisks: AcceptedRiskRow[] | null;
}
