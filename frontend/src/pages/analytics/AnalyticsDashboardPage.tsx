import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AddressWriterProvider, useAddressWriter } from '@/hooks/useAddressWriter';
import { LayoutDashboard, Table, Filter, ChevronUp, ChevronDown, RefreshCw, Settings, ShieldOff, MessageSquareText } from 'lucide-react';
import { joinFilterList } from '@/lib/filterList';
import type { ConfirmedCount } from '@/lib/edrVendors';
import { CortexLogo, CrowdStrikeLogo, DefenderLogo, SentinelOneLogo, SophosLogo } from '@/components/shared/VendorLogos';
import { PageHeader } from '@/components/layout/PageHeader';
import { pillClass } from '@/components/shared/ui/pillStyles';
import { Button } from '@/components/ui/button';
import SettingsModal from './components/SettingsModal';
import FilterBar from './components/FilterBar';
import { VERSION_FILTER_OPTIONS } from './components/executions/versionLabels';
import DateRangePicker from './components/DateRangePicker';
import HeroMetricsCard from './components/HeroMetricsCard';
import TrendChart from './components/TrendChart';
import ErrorTypePieChart from './components/ErrorTypePieChart';
import OutcomeBreakdownCard from './components/OutcomeBreakdownCard';
import StackedBarChart from './components/StackedBarChart';
import TechniqueDistributionCard from './components/TechniqueDistributionCard';
import CoverageTreemap from './components/CoverageTreemap';
import DefenseScoreByHostChart from './components/DefenseScoreByHostChart';
import ChainDepthCard from './components/ChainDepthCard';
import StageCoverageCard from './components/StageCoverageCard';
import TestActivityCard from './components/TestActivityCard';
import { mapGroupsToDisplayRows, type DisplayRow } from './components/executions/shared';
import ExecutionsView from './components/ExecutionsView';
import { ExecutionsActivity } from './components/ExecutionsActivity';
import { useActivityBucket } from './components/executions/useActivityBucket';
import { Toast } from '@/components/shared/ui/Alert';
import RiskAcceptancesTab from './components/RiskAcceptancesTab';
import ProposalsTab from './components/ProposalsTab';
import { useProposalsSummary } from '@/components/readings/useProposalsSummary';
import DefenderTab from './components/DefenderTab';
import CrowdStrikeTab from './components/CrowdStrikeTab';
import SentinelOneTab from './components/SentinelOneTab';
import SophosTab from './components/SophosTab';
import CortexTab from './components/CortexTab';
import { buildValidTabs } from './validTabs';
import SecureScoreCard from './components/SecureScoreCard';
import ZtaScoreCard from './components/ZtaScoreCard';
import TopControlsCard from './components/TopControlsCard';
import { useAnalyticsFilters, serializeToUrlParams } from '@/hooks/useAnalyticsFilters';
import { pickCurrentScore, postureWindowLabel, seriesDelta } from '@/lib/posture';
import { resolveTimeWindow, timeRangeDays } from '@/lib/timeRange';
import { useAnalyticsAuth } from '@/hooks/useAnalyticsAuth';
import { useDefenderConfig } from '@/hooks/useDefenderConfig';
import { useCrowdStrikeConfig } from '@/hooks/useCrowdStrikeConfig';
import { useSentinelOneConfig } from '@/hooks/useSentinelOneConfig';
import { sentineloneAnalyticsApi } from '../../services/api/sentineloneAnalytics';
import { useSophosConfig } from '@/hooks/useSophosConfig';
import { sophosAnalyticsApi } from '../../services/api/sophosAnalytics';
import { useCortexConfig } from '@/hooks/useCortexConfig';
import { cortexAnalyticsApi } from '../../services/api/cortexAnalytics';
import { useScoringMode } from '@/hooks/useScoringMode';
import { useCapabilities } from '@/hooks/useCapabilities';
import { analyticsApi } from '../../services/api/analytics';
import { agentApi } from '../../services/api/agent';
import type { AgentSummary } from '@/types/agent';
import { selectEnrolledHostnames } from './components/testBreadth';
import { reportsApi } from '../../services/api/reports';
import { defenderApi, type SecureScoreSummary, type SecureScoreTrendPoint } from '../../services/api/defender';
import { crowdstrikeApi, type ZtaScoreSummary, type ZtaScoreTrendPoint } from '../../services/api/crowdstrike';
import type {
  TrendDataPoint,
  ErrorTypeBreakdown,
  OutcomeBreakdown,
  ExecutionVerdict,
  ResultVersionState,
  TestCoverageItem,
  TechniqueDistributionItem,
  HostTestMatrixCell,
  FilterOption,
  ChainDepthResponse,
  StageCoverageResponse,
  DefenseScoreByHostItem,
  ErrorRateTrendDataPoint,
  GroupedPaginatedResponse,
  EnrichedTestExecution,
  RiskAcceptance,
} from '../../services/api/analytics';

/** CSV/JSON export: groups per request, and the most result docs one export holds. */
const EXPORT_PAGE_GROUPS = 200;
const EXPORT_MAX_DOCS = 10_000;
/** In the address, the bucket selected on the activity strip. It belongs to the date range: a new range drops it. */
const RANGE_BOUND_PARAMS = ['bucketFrom', 'bucketTo'] as const;

type TabType = 'dashboard' | 'executions' | 'risk-acceptances' | 'proposals' | 'defender' | 'crowdstrike' | 'sentinelone' | 'sophos' | 'cortex';

interface DefenseScoreData {
  overall: number | null;
  delta: number | null;
  total: number;
  protected: number;
  realScore?: number | null;
  rawScore?: number | null;
  riskAcceptedCount?: number;
  /** Confirmed overrides in effect on the window's results; absent when none is. */
  confirmed?: ConfirmedCount;
  /** Test x endpoint pairs behind the tile score (basis=latest). */
  pairCount?: number;
  /** Pairs with results but no conclusive one yet (basis=latest). */
  noConclusiveCount?: number;
}

const VERDICT_LABELS: Record<ExecutionVerdict, string> = {
  protected: 'Protected',
  prevented: 'Prevented',
  detected: 'Detected only',
  silent: 'Silent',
};

/**
 * Every writer of this page's address (the tab, the filters, the list's selected
 * run, the matrix, the activity strip's bucket) goes through one writer, so a
 * write made before the page redraws never erases another.
 */
export default function AnalyticsDashboardPage() {
  return (
    <AddressWriterProvider>
      <AnalyticsDashboard />
    </AddressWriterProvider>
  );
}

function AnalyticsDashboard() {
  // Performance measurement (dev only)
  useEffect(() => {
    if (import.meta.env.DEV) {
      performance.mark('analytics-mount');
    }
  }, []);

  // URL state for tab
  const [searchParams] = useSearchParams();
  const address = useAddressWriter();
  const tabFromUrl = searchParams.get('tab') as TabType | null;
  const expandedFromUrl = searchParams.get('expanded');

  // Defender integration status (Approach A: hidden when not configured)
  const { configured: defenderConfigured } = useDefenderConfig();
  // CrowdStrike integration status (same hidden-until-configured pattern)
  const { configured: crowdstrikeConfigured } = useCrowdStrikeConfig();
  // SentinelOne integration status (same hidden-until-configured pattern)
  const { configured: sentineloneConfigured } = useSentinelOneConfig();
  // Sophos integration status (same hidden-until-configured pattern)
  const { configured: sophosConfigured } = useSophosConfig();
  // Cortex XDR integration status (same hidden-until-configured pattern)
  const { configured: cortexConfigured } = useCortexConfig();
  // What run readings propose, for reviewers: a tab only when the install shows proposals.
  const proposals = useProposalsSummary();
  const { scoringMode } = useScoringMode();

  // UI State
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const validTabs: TabType[] = buildValidTabs({
    defender: defenderConfigured,
    crowdstrike: crowdstrikeConfigured,
    sentinelone: sentineloneConfigured,
    sophos: sophosConfigured,
    cortex: cortexConfigured,
  }, proposals.shown);
  const [activeTab, setActiveTab] = useState<TabType>(
    tabFromUrl && validTabs.includes(tabFromUrl) ? tabFromUrl : 'dashboard'
  );

  // Defender dashboard data (loaded alongside main dashboard when configured)
  const [secureScore, setSecureScore] = useState<SecureScoreSummary | null>(null);
  const [defenderAlertTechniques, setDefenderAlertTechniques] = useState<string[]>([]);
  const [secureScoreTrendData, setSecureScoreTrendData] = useState<SecureScoreTrendPoint[]>([]);

  // CrowdStrike dashboard data (loaded alongside main dashboard when configured)
  const [ztaScore, setZtaScore] = useState<ZtaScoreSummary | null>(null);
  const [crowdstrikeAlertTechniques, setCrowdStrikeAlertTechniques] = useState<string[]>([]);
  const [ztaScoreTrendData, setZtaScoreTrendData] = useState<ZtaScoreTrendPoint[]>([]);

  // SentinelOne dashboard data: technique overlap only (no posture-score equivalent).
  const [sentineloneAlertTechniques, setSentinelOneAlertTechniques] = useState<string[]>([]);

  // Sophos dashboard data: technique overlap badge only (the Health Check series is on the main dashboard).
  const [sophosAlertTechniques, setSophosAlertTechniques] = useState<string[]>([]);

  // Cortex XDR dashboard data: technique overlap badge only (the protection score is on the main dashboard).
  const [cortexAlertTechniques, setCortexAlertTechniques] = useState<string[]>([]);

  // Risk acceptances tab badge count
  const [activeRiskCount, setActiveRiskCount] = useState(0);
  const proposalsWaiting = proposals.counts ? proposals.counts.waiting.accepted + proposals.counts.waiting.dropped : 0;

  // Sync tab state with URL changes
  useEffect(() => {
    const urlTab = searchParams.get('tab') as TabType | null;
    const resolved = urlTab && validTabs.includes(urlTab) ? urlTab : 'dashboard';
    if (resolved !== activeTab) {
      setActiveTab(resolved);
    }
  }, [searchParams, defenderConfigured, crowdstrikeConfigured, sentineloneConfigured, sophosConfigured, cortexConfigured, proposals.shown]);

  // Handle tab change with URL sync
  const handleTabChange = useCallback((tab: TabType) => {
    setActiveTab(tab);
    if (tab !== 'executions') setExecutionsVerdict(null);
    address.update((next) => {
      // What the matrix view keeps in the address means nothing on another tab,
      // and would reopen a pair on the way back.
      if (tab !== 'executions') for (const key of ['view', 'rows', 'pairTest', 'pairHost', 'run', 'bucketFrom', 'bucketTo']) next.delete(key);
      if (tab === 'dashboard') next.delete('tab');
      else next.set('tab', tab);
    }, { replace: true });
  }, [address]);

  // Master-detail selection deep link (?expanded=<groupKey>)
  const handleExpandedChange = useCallback((key: string | null) => {
    address.update((next) => {
      if (key) next.set('expanded', key);
      else next.delete('expanded');
    }, { replace: true });
  }, [address]);

  // Filter state (with URL sync)
  const filterState = useAnalyticsFilters(true, { rangeBoundParams: RANGE_BOUND_PARAMS });

  // Same filters as the tab, serialized the same way, so the report is
  // bookmarkable and regenerates the same scope.
  const reportHref = useMemo(() => {
    const qs = new URLSearchParams(serializeToUrlParams({ ...filterState.filters, versionState: null })).toString();
    return `/analytics/report${qs ? `?${qs}` : ''}`;
  }, [filterState.filters]);

  // Watch for settings changes (e.g., index pattern change)
  const { settingsVersion } = useAnalyticsAuth();

  // The matrix view of All Executions reads the same filters; it sends their scope only.
  const { getApiParams } = filterState;
  // The activity strip of All Executions reads the filter bar's whole window. The views under it
  // (the matrix, the list, the export) read the bucket selected on the strip, when there is one:
  // its two instants replace the window's. The bucket is not a filter of the filter bar.
  const capabilities = useCapabilities();
  const { bucket: bucketInAddress, setBucket: setActivityBucket } = useActivityBucket();
  // Only where the strip is drawn: without it nothing on screen would show the narrowing, or clear it
  // (a link from another install, opened on a server that has no strip).
  const activityBucket = capabilities.activityStrip ? bucketInAddress : null;
  const stripParams = useMemo(() => getApiParams(), [getApiParams]);
  const matrixParams = useMemo(
    () => (activityBucket ? { ...stripParams, from: activityBucket.from, to: activityBucket.to } : stripParams),
    [stripParams, activityBucket],
  );
  /** Archives made on this page: the strip's bars are read again after each. */
  const [archivedCount, setArchivedCount] = useState(0);
  // Sent to the Executions endpoints only; never without the capability, even from a stale URL
  const versionStateParam = useMemo(
    () => (capabilities.testVersions && filterState.filters.versionState
      ? { versionState: filterState.filters.versionState }
      : {}),
    [capabilities.testVersions, filterState.filters.versionState],
  );
  // The Version filter only applies on the Executions tab with the capability. Anywhere else a
  // versionState left in the URL is ignored: it is not counted, shown or sent.
  const versionFilterApplies = capabilities.testVersions && activeTab === 'executions';
  const activeFilterCount =
    filterState.activeFilterCount - (filterState.filters.versionState && !versionFilterApplies ? 1 : 0);
  // A version filter change and the page reset are one state update (one batched render, one fetch).
  const { setVersionState } = filterState;
  const handleVersionStateChange = useCallback((versionState: ResultVersionState | null) => {
    setExecutionsPage(1);
    setVersionState(versionState);
  }, [setVersionState]);
  // Newest executions request wins; a slower, older one must not touch the list.
  const executionsRequestRef = useRef(0);
  const versionFilterLabel =
    VERSION_FILTER_OPTIONS.find((o) => o.value === filterState.filters.versionState)?.label ?? '';

  // Load active risk count on mount for tab badge
  useEffect(() => {
    analyticsApi.listAcceptances({ status: 'active', page: 1, pageSize: 1 })
      .then((result) => setActiveRiskCount(result.total))
      .catch(() => {});
  }, [settingsVersion]);

  // Filter options data
  const [availableHostnames, setAvailableHostnames] = useState<FilterOption[]>([]);
  const [availableTests, setAvailableTests] = useState<string[]>([]);
  const [availableTechniques, setAvailableTechniques] = useState<string[]>([]);
  const [availableCategories, setAvailableCategories] = useState<FilterOption[]>([]);
  const [availableThreatActors, setAvailableThreatActors] = useState<FilterOption[]>([]);
  const [availableTags, setAvailableTags] = useState<FilterOption[]>([]);
  const [availableErrorNames, setAvailableErrorNames] = useState<FilterOption[]>([]);
  const [availableErrorCodes, setAvailableErrorCodes] = useState<FilterOption[]>([]);
  const [availableBundleNames, setAvailableBundleNames] = useState<FilterOption[]>([]);

  // Dashboard Data State
  const [defenseScore, setDefenseScore] = useState<DefenseScoreData | null>(null);
  const [uniqueHostnames, setUniqueHostnames] = useState<number>(0);
  const [uniqueTestCount, setUniqueTestCount] = useState<number>(0);
  const [trendData, setTrendData] = useState<TrendDataPoint[]>([]);
  const [errorRateTrendData, setErrorRateTrendData] = useState<ErrorRateTrendDataPoint[]>([]);
  const [errorTypeData, setErrorTypeData] = useState<ErrorTypeBreakdown[]>([]);
  // null after a failed fetch (the card shows its error state)
  const [outcomeBreakdown, setOutcomeBreakdown] = useState<OutcomeBreakdown | null>(null);
  const [testCoverageData, setTestCoverageData] = useState<TestCoverageItem[]>([]);
  const [techniqueDistData, setTechniqueDistData] = useState<TechniqueDistributionItem[]>([]);
  const [hostTestMatrix, setHostTestMatrix] = useState<HostTestMatrixCell[]>([]);

  // New visualization data
  // null after a failed fetch (the card shows its error state)
  const [chainDepth, setChainDepth] = useState<ChainDepthResponse | null>(null);
  const [stageCoverage, setStageCoverage] = useState<StageCoverageResponse | null>(null);
  const [loadingStageCoverage, setLoadingStageCoverage] = useState(true);
  const [recentRuns, setRecentRuns] = useState<DisplayRow[]>([]);
  const [recentRunsTotal, setRecentRunsTotal] = useState<number | null>(null);
  const [defenseScoreByHost, setDefenseScoreByHost] = useState<DefenseScoreByHostItem[]>([]);
  // Test Breadth by Host: the tests run in the last 90 / 30 days (the baselines hosts are
  // measured against) and the active agents (null = the agent list could not be read).
  const [baselineTests90d, setBaselineTests90d] = useState<string[]>([]);
  const [baselineTests30d, setBaselineTests30d] = useState<string[]>([]);
  const [enrolledAgents, setEnrolledAgents] = useState<AgentSummary[] | null>(null);

  // Executions tab data
  const [executionsData, setExecutionsData] = useState<GroupedPaginatedResponse | null>(null);
  /** Which view All Executions shows, as ExecutionsView reports it; null until it has. */
  const [executionsView, setExecutionsView] = useState<'matrix' | 'list' | null>(null);
  /** Bumped by Refresh on the executions tab, for the matrix view. */
  const [refreshCount, setRefreshCount] = useState(0);
  const [executionsPage, setExecutionsPage] = useState(1);
  // Another stretch of time starts at its first page. Decided while rendering, from the bucket itself:
  // the bucket arrives with the address (a navigation), and a page reset made in the click handler ran
  // a render earlier, asked for the window's first page, and let the list write its selected run to
  // the address before the bucket was in it, which wrote the bucket away.
  const bucketKey = activityBucket ? `${activityBucket.from}|${activityBucket.to}` : '';
  const [pageBucketKey, setPageBucketKey] = useState(bucketKey);
  if (pageBucketKey !== bucketKey) {
    setPageBucketKey(bucketKey);
    setExecutionsPage(1);
  }
  // Page state set by the Outcome breakdown card; not a filter, not in the URL
  const [executionsVerdict, setExecutionsVerdict] = useState<ExecutionVerdict | null>(null);
  // Filters the list is asked with and the strip's bars are not. In the matrix view the matrix says so itself, about its own marks.
  const stripListOnlyNote = useMemo(() => {
    if (executionsView !== 'list') return null;
    const outcome = executionsVerdict !== null || Boolean(stripParams.result || stripParams.errorCodes || stripParams.errorNames);
    const version = 'versionState' in versionStateParam;
    if (outcome && version) return 'Outcome and version filters narrow the list, not the bars.';
    if (outcome) return 'Outcome filters narrow the list, not the bars.';
    return version ? 'The version filter narrows the list, not the bars.' : null;
  }, [executionsView, executionsVerdict, stripParams, versionStateParam]);
  const [executionsPageSize, setExecutionsPageSize] = useState(25);
  // Why the list could not load under a version filter (shown instead of an unexplained empty list)
  const [executionsError, setExecutionsError] = useState<string | null>(null);
  const [executionsSortField, setExecutionsSortField] = useState<string>('routing.event_time');
  const [executionsSortOrder, setExecutionsSortOrder] = useState<'asc' | 'desc'>('desc');

  // Archive state
  const [archiving, setArchiving] = useState(false);
  const [archiveToast, setArchiveToast] = useState<{ message: string; variant: 'success' | 'destructive' } | null>(null);
  const [sbReportExporting, setSbReportExporting] = useState(false);
  const [sbReportToast, setSbReportToast] = useState<{ message: string; variant: 'success' | 'destructive' } | null>(null);
  // Ref to latest loadExecutionsData so archive handlers always call the current version
  const loadExecutionsDataRef = useRef<() => Promise<void>>(undefined);

  // Risk acceptance state
  const [acceptingRisk, setAcceptingRisk] = useState(false);
  const [riskAcceptances, setRiskAcceptances] = useState<Map<string, RiskAcceptance[]>>(new Map());

  // Loading States
  const [loadingFilters, setLoadingFilters] = useState(true);
  const [loadingDashboard, setLoadingDashboard] = useState(true);
  const [loadingSlot, setLoadingSlot] = useState(true);
  const [loadingExecutions, setLoadingExecutions] = useState(false);

  // Load filter options on mount and when settings change
  useEffect(() => {
    loadFilterOptions();
  }, [settingsVersion]);

  // The baselines follow the organization filter: another organization's tests are not
  // tests this one's hosts are missing.
  const orgFilter = filterState.filters.org || undefined;
  // Only the latest request may write: an answer for the organization selected before must
  // not replace the current one's. A failure clears the baseline (the card then measures
  // against the window's own tests and says so) instead of keeping an older one.
  const baselineRequest = useRef(0);
  const loadBaselineTests = useCallback(async () => {
    const request = ++baselineRequest.current;
    try {
      const [result90d, result30d] = await Promise.all([
        analyticsApi.getCanonicalTestCount({ org: orgFilter, days: 90 }),
        analyticsApi.getCanonicalTestCount({ org: orgFilter, days: 30 }),
      ]);
      if (request !== baselineRequest.current) return;
      setBaselineTests90d(result90d.tests ?? []);
      setBaselineTests30d(result30d.tests ?? []);
    } catch (error) {
      if (request !== baselineRequest.current) return;
      console.error('Failed to load baseline tests:', error);
      setBaselineTests90d([]);
      setBaselineTests30d([]);
    }
  }, [orgFilter]);

  useEffect(() => {
    loadBaselineTests();
  }, [loadBaselineTests, settingsVersion]);

  // Every active agent of the selected organization, so hosts with no result still get a
  // tile. The server narrows by organization (an agent in the list has no organization id).
  // A user without agent access (or a failed request) gets null: the card then shows tested
  // hosts only. Only the latest request may write, as for the baseline.
  const agentsRequest = useRef(0);
  const loadEnrolledAgents = useCallback(async () => {
    const PAGE = 1000;
    const request = ++agentsRequest.current;
    try {
      const all: AgentSummary[] = [];
      for (;;) {
        const page = await agentApi.listAgents({ org_id: orgFilter, status: 'active', limit: PAGE, offset: all.length });
        if (request !== agentsRequest.current) return;
        all.push(...page.agents);
        if (page.agents.length === 0 || all.length >= page.total) break;
      }
      setEnrolledAgents(all);
    } catch {
      if (request === agentsRequest.current) setEnrolledAgents(null);
    }
  }, [orgFilter]);

  useEffect(() => {
    if (activeTab === 'dashboard') {
      loadEnrolledAgents();
    }
  }, [activeTab, settingsVersion, loadEnrolledAgents]);

  const enrolledHostnames = useMemo(
    () => enrolledAgents && selectEnrolledHostnames(enrolledAgents, { hostnames: filterState.filters.hostnames }),
    [enrolledAgents, filterState.filters.hostnames],
  );
  // The hostname filter only narrows the fleet; any other filter means a hollow tile is
  // "no result matching the filters", not "never tested".
  const breadthFiltered =
    activeFilterCount - (filterState.filters.hostnames.length > 0 ? 1 : 0) > 0;

  // Load dashboard data when filters, settings or scoring mode change. The
  // vendor summaries load in their own effects (below), so a vendor's
  // "configured" flag resolving after mount no longer re-runs these 13
  // requests, and the vendor cards don't wait for them.
  useEffect(() => {
    if (activeTab === 'dashboard') {
      loadDashboardData();
    }
  }, [filterState.filters, activeTab, settingsVersion, scoringMode]);

  // The top-left slot (Outcome breakdown or Results by error type) depends on
  // /api/capabilities. It loads on its own so the other cards never wait for it.
  useEffect(() => {
    if (activeTab === 'dashboard' && capabilities.loaded) {
      loadSlotData();
    }
  }, [filterState.filters, activeTab, settingsVersion, scoringMode, capabilities.loaded, capabilities.outcomeBreakdown]);

  // Stage coverage is capability-gated like the slot above and loads on its
  // own: a failure (or an older backend without the endpoint) blanks only
  // this card.
  useEffect(() => {
    if (activeTab === 'dashboard' && capabilities.loaded && capabilities.stageCoverage) {
      loadStageCoverage();
    }
  }, [filterState.filters, activeTab, settingsVersion, capabilities.loaded, capabilities.stageCoverage]);

  // Leaving Executions (tab click, URL, back button) drops the outcome chip
  useEffect(() => {
    if (activeTab !== 'executions') setExecutionsVerdict(null);
  }, [activeTab]);

  // Load executions data when tab/filters/pagination/settings change
  useEffect(() => {
    // Only while the list is on screen: the matrix view reads its own data.
    if (activeTab === 'executions' && executionsView === 'list') {
      loadExecutionsData();
    }
  }, [filterState.filters, activityBucket, activeTab, executionsView, executionsPage, executionsPageSize, executionsSortField, executionsSortOrder, executionsVerdict, versionStateParam, settingsVersion]);

  // Load filter dropdown options
  async function loadFilterOptions() {
    setLoadingFilters(true);
    try {
      // One request and one ES query for all ten lists (was ten of each).
      const { tests, techniques, hostnames, categories, threatActors, tags, errorNames, errorCodes, bundleNames } =
        await analyticsApi.getFilterOptions();

      setAvailableTests(tests);
      setAvailableTechniques(techniques);
      setAvailableHostnames(hostnames);
      setAvailableCategories(categories);
      setAvailableThreatActors(threatActors);
      setAvailableTags(tags);
      setAvailableErrorNames(errorNames);
      setAvailableErrorCodes(errorCodes);
      setAvailableBundleNames(bundleNames);
    } catch (error) {
      console.error('Failed to load filter options:', error);
    } finally {
      setLoadingFilters(false);
    }
  }

  // Load the capability-dependent slot (see the effect above)
  const loadSlotData = useCallback(async () => {
    setLoadingSlot(true);
    const params = filterState.getApiParams();
    try {
      if (capabilities.outcomeBreakdown) {
        const scoreParams = { ...params, scoringMode, basis: 'latest' as const };
        setOutcomeBreakdown(
          await analyticsApi.getOutcomeBreakdown(scoreParams).catch((err: unknown) => {
            console.error('Failed to load outcome breakdown:', err);
            return null;
          }),
        );
      } else {
        setErrorTypeData(await analyticsApi.getResultsByErrorType(params));
      }
    } catch (error) {
      console.error('Failed to load error types:', error);
    } finally {
      setLoadingSlot(false);
    }
  }, [filterState, scoringMode, capabilities.outcomeBreakdown]);

  // Load the Stage coverage card (see the effect above)
  const loadStageCoverage = useCallback(async () => {
    setLoadingStageCoverage(true);
    try {
      setStageCoverage(await analyticsApi.getStageCoverage(filterState.getApiParams()));
    } catch (error) {
      console.error('Failed to load stage coverage:', error);
      setStageCoverage(null);
    } finally {
      setLoadingStageCoverage(false);
    }
  }, [filterState]);

  // Load dashboard data
  const loadDashboardData = useCallback(async () => {
    setLoadingDashboard(true);
    const params = filterState.getApiParams();
    // Score-bearing endpoints report the latest result per test x endpoint pair.
    const scoreParams = { ...params, scoringMode, basis: 'latest' as const };

    try {
      const [
        score,
        hostnameCount,
        testCount,
        trend,
        coverage,
        techDist,
        matrix,
        chainDepthData,
        recentRunsData,
        hostScores,
        errorRateTrend,
      ] = await Promise.all([
        analyticsApi.getDefenseScore({ ...scoreParams, withNoConclusive: true }),
        analyticsApi.getUniqueHostnames(params),
        analyticsApi.getUniqueTests(params),
        analyticsApi.getDefenseScoreTrend({ ...scoreParams, interval: 'day' }),
        analyticsApi.getTestCoverage(scoreParams),
        analyticsApi.getTechniqueDistribution(scoreParams),
        analyticsApi.getHostTestMatrix(params),
        // Its own failure only blanks its card, not the whole dashboard.
        analyticsApi.getChainDepth(scoreParams).catch((err: unknown) => {
          console.error('Failed to load chain depth:', err);
          return null;
        }),
        // Runs, as All Executions groups them; 12 = TestActivityCard's FitList max
        analyticsApi.getGroupedPaginatedExecutions({ ...params, page: 1, pageSize: 12, sortField: 'routing.event_time', sortOrder: 'desc' }),
        analyticsApi.getDefenseScoreByHostname(scoreParams),
        analyticsApi.getErrorRateTrend({ ...params, interval: 'day' }),
      ]);

      setDefenseScore({
        overall: score.score,
        delta: null,
        total: score.totalExecutions,
        protected: score.protectedCount,
        realScore: score.realScore,
        rawScore: score.rawScore,
        riskAcceptedCount: score.riskAcceptedCount,
        confirmed: score.confirmed,
        pairCount: score.pairCount,
        noConclusiveCount: score.noConclusiveCount,
      });
      setUniqueHostnames(hostnameCount);
      setUniqueTestCount(testCount);
      setTrendData(trend);
      setTestCoverageData(coverage.slice(0, 10));
      setTechniqueDistData(techDist.slice(0, 10));
      setHostTestMatrix(matrix);
      setChainDepth(chainDepthData);
      setRecentRuns(mapGroupsToDisplayRows(recentRunsData.groups));
      setRecentRunsTotal(recentRunsData.pagination.totalGroups);
      setDefenseScoreByHost(hostScores);
      setErrorRateTrendData(errorRateTrend);

    } catch (error) {
      console.error('Failed to load dashboard data:', error);
    } finally {
      setLoadingDashboard(false);
      if (import.meta.env.DEV) {
        performance.mark('analytics-data-ready');
        if (performance.getEntriesByName('analytics-mount').length) {
          performance.measure('analytics-time-to-data', 'analytics-mount', 'analytics-data-ready');
          const m = performance.getEntriesByName('analytics-time-to-data').pop();
          if (m) {
            // eslint-disable-next-line no-console
            console.log(`%c[Perf] Analytics time-to-data: ${m.duration.toFixed(0)}ms`, 'color: #10b981; font-weight: bold');
          }
        }
      }
    }
  }, [filterState, scoringMode]);

  // Vendor summaries for the dashboard cards. Each is independent of the
  // core load and of the other vendors; their endpoints only take the date
  // range, so other filter changes don't refetch them. Failures are
  // supplementary: the card hides or shows its empty state.
  const trendDays = timeRangeDays(filterState.filters.dateRange);

  const loadDefenderSummary = useCallback(async () => {
    if (!defenderConfigured) {
      setSecureScoreTrendData([]);
      return;
    }
    try {
      const [defScore, defTechniques, defTrend] = await Promise.all([
        defenderApi.getSecureScore(),
        defenderApi.getTechniqueOverlap(),
        defenderApi.getSecureScoreTrend(trendDays),
      ]);
      setSecureScore(defScore);
      setDefenderAlertTechniques(defTechniques.map((t) => t.technique));
      setSecureScoreTrendData(defTrend);
    } catch {
      setSecureScoreTrendData([]);
    }
  }, [defenderConfigured, trendDays]);

  const loadCrowdStrikeSummary = useCallback(async () => {
    if (!crowdstrikeConfigured) {
      setZtaScore(null);
      setZtaScoreTrendData([]);
      return;
    }
    try {
      const [csScore, csTechniques, csTrend] = await Promise.all([
        crowdstrikeApi.getZtaScore(),
        crowdstrikeApi.getTechniqueOverlap(),
        crowdstrikeApi.getZtaScoreTrend(trendDays),
      ]);
      setZtaScore(csScore);
      setCrowdStrikeAlertTechniques(csTechniques.map((t) => t.technique));
      setZtaScoreTrendData(csTrend);
    } catch {
      // ZTA may be unlicensed (403) in some tenants; the card hides then.
      setZtaScore(null);
      setZtaScoreTrendData([]);
    }
  }, [crowdstrikeConfigured, trendDays]);

  // SentinelOne: technique overlap badge only — there is no ZTA-style score to show.
  const loadSentinelOneSummary = useCallback(async () => {
    if (!sentineloneConfigured) {
      setSentinelOneAlertTechniques([]);
      return;
    }
    try {
      const s1Techniques = await sentineloneAnalyticsApi.getTechniqueOverlap();
      setSentinelOneAlertTechniques(s1Techniques.map((t) => t.technique));
    } catch {
      setSentinelOneAlertTechniques([]);
    }
  }, [sentineloneConfigured]);

  // Sophos: technique overlap badge only.
  const loadSophosSummary = useCallback(async () => {
    if (!sophosConfigured) {
      setSophosAlertTechniques([]);
      return;
    }
    try {
      const sxTechniques = await sophosAnalyticsApi.getTechniqueOverlap();
      setSophosAlertTechniques(sxTechniques.map((t) => t.technique));
    } catch {
      setSophosAlertTechniques([]);
    }
  }, [sophosConfigured]);

  // Cortex XDR: technique overlap badge only.
  const loadCortexSummary = useCallback(async () => {
    if (!cortexConfigured) {
      setCortexAlertTechniques([]);
      return;
    }
    try {
      const techniques = await cortexAnalyticsApi.getTechniqueOverlap();
      setCortexAlertTechniques(techniques.map((t) => t.technique));
    } catch {
      setCortexAlertTechniques([]);
    }
  }, [cortexConfigured]);

  // Each vendor reloads when its own flag, the date range or the settings change.
  useEffect(() => {
    if (activeTab === 'dashboard') loadDefenderSummary();
  }, [loadDefenderSummary, activeTab, settingsVersion]);

  useEffect(() => {
    if (activeTab === 'dashboard') loadCrowdStrikeSummary();
  }, [loadCrowdStrikeSummary, activeTab, settingsVersion]);

  useEffect(() => {
    if (activeTab === 'dashboard') loadSentinelOneSummary();
  }, [loadSentinelOneSummary, activeTab, settingsVersion]);

  useEffect(() => {
    if (activeTab === 'dashboard') loadSophosSummary();
  }, [loadSophosSummary, activeTab, settingsVersion]);

  useEffect(() => {
    if (activeTab === 'dashboard') loadCortexSummary();
  }, [loadCortexSummary, activeTab, settingsVersion]);

  // Load executions data
  const loadExecutionsData = useCallback(async () => {
    const requestId = ++executionsRequestRef.current;
    const isLatest = () => requestId === executionsRequestRef.current;
    setLoadingExecutions(true);
    const params = { ...filterState.getApiParams(), ...(activityBucket ? { from: activityBucket.from, to: activityBucket.to } : {}) };
    const versionParam = versionStateParam;
    setExecutionsError(null);

    try {
      const data = await analyticsApi.getGroupedPaginatedExecutions({
        ...params,
        page: executionsPage,
        pageSize: executionsPageSize,
        sortField: executionsSortField,
        sortOrder: executionsSortOrder,
        ...(executionsVerdict ? { verdict: executionsVerdict } : {}),
        ...versionParam,
      });
      if (isLatest()) setExecutionsData(data);
    } catch (error) {
      console.error('Failed to load executions:', error);
      // A failed version filter must say why the list is empty, never fall back to an unfiltered one.
      if (isLatest() && versionParam.versionState) {
        setExecutionsData(null);
        setExecutionsError((error as { message?: string })?.message || 'Could not load executions');
      }
    } finally {
      if (isLatest()) setLoadingExecutions(false);
    }
  }, [filterState, activityBucket, executionsPage, executionsPageSize, executionsSortField, executionsSortOrder, executionsVerdict, versionStateParam]);

  // Keep ref in sync with latest loadExecutionsData
  loadExecutionsDataRef.current = loadExecutionsData;

  // CSV/JSON export: every result matching the table's filters, sort and
  // verdict, newest groups first, up to EXPORT_MAX_DOCS (the SB export's cap).
  const fetchExecutionsForExport = useCallback(async () => {
    // Export follows what is on screen: the filters, and the strip's bucket when one is selected.
    const params = { ...filterState.getApiParams(), ...(activityBucket ? { from: activityBucket.from, to: activityBucket.to } : {}) };
    const executions: EnrichedTestExecution[] = [];
    for (let page = 1; ; page++) {
      const res = await analyticsApi.getGroupedPaginatedExecutions({
        ...params,
        page,
        pageSize: EXPORT_PAGE_GROUPS,
        sortField: executionsSortField,
        sortOrder: executionsSortOrder,
        ...(executionsVerdict ? { verdict: executionsVerdict } : {}),
        ...versionStateParam,
      });
      for (const group of res.groups) executions.push(...group.members);
      if (!res.pagination.hasNext || executions.length >= EXPORT_MAX_DOCS) {
        return { executions: executions.slice(0, EXPORT_MAX_DOCS), total: res.pagination.totalDocuments };
      }
    }
  }, [activityBucket, filterState, executionsSortField, executionsSortOrder, executionsVerdict, versionStateParam]);

  // Archive handlers
  const handleArchive = useCallback(async (groupKeys: string[]) => {
    setArchiving(true);
    try {
      const result = await analyticsApi.archiveExecutions(groupKeys);
      setArchivedCount((n) => n + 1);
      await loadExecutionsDataRef.current?.();
      setArchiveToast({
        message: result.archived === 0
          ? 'Archive call succeeded but matched 0 documents — nothing was moved.'
          : `Archived ${result.archived} document${result.archived === 1 ? '' : 's'}.`,
        variant: result.archived === 0 ? 'destructive' : 'success',
      });
    } catch (error) {
      // Axios interceptor in useAuthenticatedApi promotes server's response.data.error to error.message,
      // so this surfaces e.g. ES "security_exception: action [indices:admin/create] is unauthorized" verbatim.
      const detail = (error as { message?: string })?.message || 'Unknown error';
      console.error('Failed to archive executions:', error);
      setArchiveToast({ message: `Archive failed: ${detail}`, variant: 'destructive' });
      // The confirmation stays open, and a drawer on that run stays too.
      return false;
    } finally {
      setArchiving(false);
    }
  }, []);

  const handleArchiveByDate = useCallback(async (before: string) => {
    setArchiving(true);
    try {
      const result = await analyticsApi.archiveExecutionsByDate(before);
      setArchivedCount((n) => n + 1);
      await loadExecutionsDataRef.current?.();
      setArchiveToast({
        message: result.archived === 0
          ? 'Archive-by-date call succeeded but matched 0 documents.'
          : `Archived ${result.archived} document${result.archived === 1 ? '' : 's'} before ${before}.`,
        variant: result.archived === 0 ? 'destructive' : 'success',
      });
    } catch (error) {
      const detail = (error as { message?: string })?.message || 'Unknown error';
      console.error('Failed to archive executions by date:', error);
      setArchiveToast({ message: `Archive failed: ${detail}`, variant: 'destructive' });
      // The question stays open, and the matrix is not read again.
      return false;
    } finally {
      setArchiving(false);
    }
  }, []);

  // Auto-dismiss the archive toast after 8s — long enough for users to read a multi-line ES error
  // (e.g. "security_exception: action [indices:admin/create] is unauthorized..."), but not permanent.
  useEffect(() => {
    if (!archiveToast) return;
    const timer = globalThis.setTimeout(() => setArchiveToast(null), 8000);
    return () => globalThis.clearTimeout(timer);
  }, [archiveToast]);

  // ── SB report export ─────────────────────────────────────────────
  // The report endpoint validates from/to as concrete ISO datetimes, so the
  // date-range filter (which may be ES date math like 'now-90d') is resolved
  // to an absolute window here. The 'all' preset maps to the last 90 days,
  // matching the trend-window convention used elsewhere on this page.
  const sbReportWindow = useMemo(
    () => resolveTimeWindow(filterState.filters.dateRange),
    [filterState.filters.dateRange],
  );

  const handleExportSbReport = useCallback(async () => {
    if (!sbReportWindow) {
      setSbReportToast({
        message: 'SB report needs a concrete date range — pick a custom range or a relative preset.',
        variant: 'destructive',
      });
      return;
    }
    // Forward the active analytics filter-bar scope filters so the export
    // matches what the operator is looking at. Outcome/result filters are
    // deliberately NOT forwarded — they would falsify a compliance report.
    const joinOrUndefined = (values: string[]) => (values.length > 0 ? joinFilterList(values) : undefined);
    setSbReportExporting(true);
    try {
      const report = await reportsApi.getSbPc2026001Report({
        ...sbReportWindow,
        org: filterState.filters.org || undefined,
        tags: joinOrUndefined(filterState.filters.tags),
        hostnames: joinOrUndefined(filterState.filters.hostnames),
        tests: joinOrUndefined(filterState.filters.tests),
        bundleNames: joinOrUndefined(filterState.filters.bundleNames),
      });
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sb_export_${sbReportWindow.from.slice(0, 10)}_${sbReportWindow.to.slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setSbReportToast({
        message: `SB Export downloaded (${report.executions.length} execution rows).`,
        variant: 'success',
      });
    } catch (error) {
      const detail = (error as { message?: string })?.message || 'Unknown error';
      console.error('Failed to export SB report:', error);
      setSbReportToast({ message: `SB report export failed: ${detail}`, variant: 'destructive' });
    } finally {
      setSbReportExporting(false);
    }
  }, [sbReportWindow, filterState.filters.org, filterState.filters.tags, filterState.filters.hostnames, filterState.filters.tests, filterState.filters.bundleNames]);

  useEffect(() => {
    if (!sbReportToast) return;
    const timer = globalThis.setTimeout(() => setSbReportToast(null), 8000);
    return () => globalThis.clearTimeout(timer);
  }, [sbReportToast]);

  // Risk acceptance handlers
  const loadRiskAcceptances = useCallback(async (groups: GroupedPaginatedResponse | null) => {
    if (!groups || groups.groups.length === 0) return;

    // Collect unique test_names from current page
    const testNames = new Set<string>();
    for (const g of groups.groups) {
      for (const m of g.members) {
        testNames.add(m.test_name);
      }
    }

    try {
      const result = await analyticsApi.lookupAcceptances([...testNames]);
      setRiskAcceptances(new Map(Object.entries(result)));
    } catch (error) {
      console.error('Failed to load risk acceptances:', error);
    }
  }, []);

  const handleAcceptRisk = useCallback(async (items: { test_name: string; control_id?: string; hostname?: string; scope?: 'host' | 'global' }[], justification: string) => {
    setAcceptingRisk(true);
    try {
      // Accept risk for each item
      for (const item of items) {
        await analyticsApi.acceptRisk({ ...item, justification });
      }
      // Reload both executions (for badge updates) and dashboard (Defense Score changes)
      await loadExecutionsDataRef.current?.();
      if (executionsData) await loadRiskAcceptances(executionsData);
    } catch (error) {
      console.error('Failed to accept risk:', error);
    } finally {
      setAcceptingRisk(false);
    }
  }, [executionsData, loadRiskAcceptances]);

  const handleRevokeRisk = useCallback(async (acceptanceId: string, reason: string) => {
    setAcceptingRisk(true);
    try {
      await analyticsApi.revokeRisk(acceptanceId, reason);
      // Reload both executions (for badge updates) and dashboard (Defense Score changes)
      await loadExecutionsDataRef.current?.();
      if (executionsData) await loadRiskAcceptances(executionsData);
    } catch (error) {
      console.error('Failed to revoke risk acceptance:', error);
    } finally {
      setAcceptingRisk(false);
    }
  }, [executionsData, loadRiskAcceptances]);

  // Load risk acceptances when executions data changes
  useEffect(() => {
    if (executionsData) {
      loadRiskAcceptances(executionsData);
    }
  }, [executionsData, loadRiskAcceptances]);

  // Refresh handler
  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    await loadFilterOptions();
    if (activeTab === 'dashboard') {
      await Promise.all([
        loadDashboardData(),
        loadBaselineTests(),
        loadEnrolledAgents(),
        capabilities.loaded ? loadSlotData() : Promise.resolve(),
        capabilities.loaded && capabilities.stageCoverage ? loadStageCoverage() : Promise.resolve(),
        loadDefenderSummary(),
        loadCrowdStrikeSummary(),
        loadSentinelOneSummary(),
        loadSophosSummary(),
        loadCortexSummary(),
      ]);
    } else {
      // The matrix view reads its own data: tell it to read again.
      setRefreshCount((n) => n + 1);
      if (executionsView === 'list') await loadExecutionsData();
    }
    setIsRefreshing(false);
  }, [activeTab, loadDashboardData, loadBaselineTests, loadEnrolledAgents, loadStageCoverage, capabilities.loaded, capabilities.stageCoverage, loadDefenderSummary, loadCrowdStrikeSummary, loadSentinelOneSummary, loadSophosSummary, loadCortexSummary, loadExecutionsData, executionsView]);

  // Handle sort change
  const handleSort = (field: string, order: 'asc' | 'desc') => {
    setExecutionsSortField(field);
    setExecutionsSortOrder(order);
    setExecutionsPage(1); // Reset to first page when sorting changes
  };

  // Handle page change
  const handlePageChange = (page: number) => {
    setExecutionsPage(page);
  };

  // Handle page size change
  const handlePageSizeChange = (size: number) => {
    setExecutionsPageSize(size);
    setExecutionsPage(1); // Reset to first page when page size changes
  };

  // Active-range label for the Defense ledger, e.g. "90d window"
  const windowLabel = postureWindowLabel(filterState.filters.dateRange);
  // Ring + pair count follow the trend's last point so the tile and the line never disagree.
  const currentPosture = pickCurrentScore(
    defenseScore ? { score: defenseScore.overall, pairCount: defenseScore.pairCount } : null,
    trendData.length > 0 ? trendData : null,
  );

  return (
    <>
      <div>
        <PageHeader
          title="Analytics"
          description="Detection depth across outcomes, techniques, and attack chains"
        >
          <Button
            variant={filterState.isExpanded || activeFilterCount > 0 ? 'secondary' : 'outline'}
            size="sm"
            onClick={filterState.toggleExpanded}
          >
            <Filter />
            Filters
            {activeFilterCount > 0 && (
              <span className="rounded border border-accent/30 bg-accent-dim px-1.5 font-mono text-[10px] text-accent">
                {activeFilterCount}
              </span>
            )}
            {filterState.isExpanded ? <ChevronUp className="!size-3" /> : <ChevronDown className="!size-3" />}
          </Button>
          <DateRangePicker value={filterState.filters.dateRange} onChange={filterState.setDateRange} />
          <Button variant="secondary" size="sm" onClick={handleRefresh} disabled={isRefreshing}>
            <RefreshCw className={isRefreshing ? 'animate-spin' : ''} />
            Refresh
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={() => setSettingsOpen(true)} title="Analytics settings">
            <Settings />
          </Button>
        </PageHeader>

        {/* Pill sub-tabs */}
        <div className="mb-6 flex flex-wrap items-center gap-2">
          {([
            { id: 'dashboard' as const, label: 'Dashboard', icon: LayoutDashboard, badge: null },
            { id: 'executions' as const, label: 'All Executions', icon: Table, badge: executionsData?.pagination ? executionsData.pagination.totalDocuments.toLocaleString() : null },
            { id: 'risk-acceptances' as const, label: 'Risk Acceptances', icon: ShieldOff, badge: activeRiskCount > 0 ? String(activeRiskCount) : null },
            ...(proposals.shown ? [{ id: 'proposals' as const, label: proposals.review ? 'Proposals' : 'Overrides', icon: MessageSquareText, badge: proposalsWaiting > 0 ? String(proposalsWaiting) : null }] : []),
            ...(defenderConfigured ? [{ id: 'defender' as const, label: 'Defender', icon: DefenderLogo, badge: null }] : []),
            ...(crowdstrikeConfigured ? [{ id: 'crowdstrike' as const, label: 'CrowdStrike', icon: CrowdStrikeLogo, badge: null }] : []),
            ...(sentineloneConfigured ? [{ id: 'sentinelone' as const, label: 'SentinelOne', icon: SentinelOneLogo, badge: null }] : []),
            ...(sophosConfigured ? [{ id: 'sophos' as const, label: 'Sophos', icon: SophosLogo, badge: null }] : []),
            ...(cortexConfigured ? [{ id: 'cortex' as const, label: 'Cortex XDR', icon: CortexLogo, badge: null }] : []),
          ]).map(tab => (
            <button
              key={tab.id}
              onClick={() => handleTabChange(tab.id)}
              className={pillClass(activeTab === tab.id)}
            >
              <tab.icon className="h-4 w-4" />
              {tab.label}
              {tab.badge && (
                <span className="rounded border border-border bg-surface px-1.5 font-mono text-[10px] text-faint">
                  {tab.badge}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Shared Filters (visible on both tabs) */}
        {filterState.isExpanded && (
          <FilterBar
            filterState={{ ...filterState, activeFilterCount, hasActiveFilters: activeFilterCount > 0, setVersionState: handleVersionStateChange }}
            availableHostnames={availableHostnames}
            availableTests={availableTests}
            availableTechniques={availableTechniques}
            availableCategories={availableCategories}
            availableThreatActors={availableThreatActors}
            availableTags={availableTags}
            availableErrorNames={availableErrorNames}
            availableErrorCodes={availableErrorCodes}
            availableBundleNames={availableBundleNames}
            loading={loadingFilters}
            showVersionFilter={versionFilterApplies}
          />
        )}

        {/* Tab Content */}
        {activeTab === 'defender' ? (
          /* Defender Tab (full-page view) */
          <DefenderTab dateRange={filterState.filters.dateRange} />
        ) : activeTab === 'crowdstrike' ? (
          /* CrowdStrike Tab (full-page view) */
          <CrowdStrikeTab dateRange={filterState.filters.dateRange} />
        ) : activeTab === 'sentinelone' ? (
          /* SentinelOne Tab (full-page view) */
          <SentinelOneTab dateRange={filterState.filters.dateRange} />
        ) : activeTab === 'sophos' ? (
          /* Sophos Tab (full-page view) */
          <SophosTab dateRange={filterState.filters.dateRange} />
        ) : activeTab === 'cortex' ? (
          /* Cortex XDR Tab (full-page view) */
          <CortexTab dateRange={filterState.filters.dateRange} />
        ) : activeTab === 'risk-acceptances' ? (
          /* Risk Acceptances Tab */
          <RiskAcceptancesTab onActiveCountChange={setActiveRiskCount} />
        ) : activeTab === 'proposals' ? (
          /* What run readings propose, for reviewers */
          <ProposalsTab
            counts={proposals.counts}
            onChanged={proposals.reload}
            review={proposals.review}
            confirming={proposals.confirming}
            counted={proposals.counted}
            overrides={proposals.overrides}
          />
        ) : activeTab === 'dashboard' ? (
          /* Dashboard Tab */
          <div className="flex flex-col gap-4">
            {/* Analytic trio — a clean full row (Test activity lives below,
                in the posture section per the approved Analyst Columns
                redesign, so this grid can never orphan a card) */}
            <div className="grid gap-4 md:grid-cols-3 max-lg:[&>*]:min-w-0">
              {capabilities.outcomeBreakdown ? (
                <OutcomeBreakdownCard
                  data={outcomeBreakdown}
                  loading={loadingSlot || !capabilities.loaded}
                  onSelect={(verdict) => {
                    setExecutionsVerdict(verdict);
                    setExecutionsPage(1);
                    handleTabChange('executions');
                  }}
                />
              ) : (
                <ErrorTypePieChart
                  data={errorTypeData}
                  loading={loadingSlot || !capabilities.loaded}
                  title="Results by error type"
                />
              )}
              <TechniqueDistributionCard
                data={techniqueDistData}
                loading={loadingDashboard}
                defenderAlertTechniques={defenderAlertTechniques}
                crowdstrikeAlertTechniques={crowdstrikeAlertTechniques}
                sentineloneAlertTechniques={sentineloneAlertTechniques}
                sophosAlertTechniques={sophosAlertTechniques}
                cortexAlertTechniques={cortexAlertTechniques}
                onTechniqueClick={(technique) => {
                  filterState.setTechniques([technique]);
                  handleTabChange('executions');
                }}
              />
              <ChainDepthCard
                data={chainDepth}
                loading={loadingDashboard}
                onRowClick={(bundleNames) => {
                  filterState.setBundleNames(bundleNames);
                  handleTabChange('executions');
                }}
              />
            </div>

            {/* Stage coverage — full width under the trio, so that row stays
                a clean three. The Defense Score counts a chain once any stage
                is caught; this shows how many stages were. */}
            {capabilities.stageCoverage && (
              <StageCoverageCard
                data={stageCoverage}
                loading={loadingStageCoverage}
                onRowClick={(bundleNames) => {
                  filterState.setBundleNames(bundleNames);
                  handleTabChange('executions');
                }}
              />
            )}

            {/* Posture section — a true two-row 3-column grid so the
                horizontal seams align across columns:
                · row 1: ledger (+ Secure with Defender) | trend — the trend
                  cell is position:absolute-filled so it ADOPTS the rail's
                  height instead of contributing recharts' own ~590px
                  aspect height; trend bottom === Secure card bottom.
                · row 2 (Defender only): Test activity | Top Controls —
                  activity stretches to the controls' height. */}
            <div className="grid items-stretch gap-4 md:grid-cols-3 max-lg:[&>*]:min-w-0">
              <div className="flex min-w-0 flex-col gap-4">
                <HeroMetricsCard
                  defenseScore={currentPosture.score}
                  pairCount={currentPosture.pairCount}
                  tileScore={defenseScore?.overall ?? null}
                  delta={seriesDelta(trendData)}
                  uniqueEndpoints={uniqueHostnames}
                  executedTests={uniqueTestCount}
                  totalResults={defenseScore?.total ?? null}
                  noConclusiveCount={defenseScore?.noConclusiveCount ?? null}
                  realScore={defenseScore?.realScore ?? null}
                  rawScore={defenseScore?.rawScore ?? null}
                  riskAcceptedCount={defenseScore?.riskAcceptedCount}
                  confirmed={defenseScore?.confirmed}
                  windowLabel={windowLabel}
                  loading={loadingDashboard}
                />
                {defenderConfigured && secureScore && (
                  <SecureScoreCard data={secureScore} loading={loadingDashboard} />
                )}
                {crowdstrikeConfigured && ztaScore && (
                  <ZtaScoreCard data={ztaScore} loading={loadingDashboard} />
                )}
              </div>

              <div className="relative h-[340px] min-w-0 md:col-span-2 md:h-auto">
                <div className="h-full min-w-0 overflow-hidden md:absolute md:inset-0">
                  <TrendChart
                    data={trendData}
                    errorRateData={errorRateTrendData}
                    secureScoreTrendData={secureScoreTrendData}
                    ztaScoreTrendData={ztaScoreTrendData}
                    loading={loadingDashboard}
                    title="Trend Overview"
                  />
                </div>
              </div>

              {defenderConfigured && (
                <>
                  <TestActivityCard
                    runs={recentRuns}
                    runCount={recentRunsTotal}
                    loading={loadingDashboard}
                    title="Test activity"
                    className="h-full"
                  />
                  <div className="min-w-0 md:col-span-2">
                    <TopControlsCard compact />
                  </div>
                </>
              )}
            </div>

            {/* Coverage + by-host: last full-width row with Defender, or a
                3-up row alongside Test activity without it */}
            {defenderConfigured ? (
              <div className="grid gap-4 lg:grid-cols-2 max-lg:[&>*]:min-w-0">
                <StackedBarChart
                  data={testCoverageData}
                  loading={loadingDashboard}
                  title="Test Coverage"
                  description="Protected vs unprotected hosts"
                  unit="hosts"
                />
                <DefenseScoreByHostChart
                  data={defenseScoreByHost}
                  loading={loadingDashboard}
                  title="Defense Score by Host"
                />
              </div>
            ) : (
              <div className="grid items-stretch gap-4 md:grid-cols-3 max-lg:[&>*]:min-w-0">
                <TestActivityCard
                  runs={recentRuns}
                  runCount={recentRunsTotal}
                  loading={loadingDashboard}
                  title="Test activity"
                  className="h-full"
                />
                <StackedBarChart
                  data={testCoverageData}
                  loading={loadingDashboard}
                  title="Test Coverage"
                  description="Protected vs unprotected hosts"
                  unit="hosts"
                />
                <DefenseScoreByHostChart
                  data={defenseScoreByHost}
                  loading={loadingDashboard}
                  title="Defense Score by Host"
                />
              </div>
            )}

            <CoverageTreemap
              data={hostTestMatrix}
              loading={loadingDashboard}
              title="Test Breadth by Host"
              baselineTests90d={baselineTests90d}
              baselineTests30d={baselineTests30d}
              enrolledHostnames={enrolledHostnames}
              filtered={breadthFiltered}
              hostScores={defenseScoreByHost}
            />
          </div>
        ) : (
          /* All Executions Tab */
          <div className="flex flex-col gap-3">
            {executionsVerdict && (
              <div>
                <button
                  type="button"
                  onClick={() => { setExecutionsVerdict(null); setExecutionsPage(1); }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-accent/25 bg-accent-dim px-3 py-1 text-xs font-medium text-accent hover:bg-overlay"
                  aria-label={`Remove outcome filter: ${VERDICT_LABELS[executionsVerdict]}`}
                >
                  Outcome: {VERDICT_LABELS[executionsVerdict]}
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
            )}
            {versionFilterApplies && filterState.filters.versionState && (
              <div>
                <button
                  type="button"
                  onClick={() => handleVersionStateChange(null)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-accent/25 bg-accent-dim px-3 py-1 text-xs font-medium text-accent hover:bg-overlay"
                  aria-label={`Remove version filter: ${versionFilterLabel}`}
                >
                  Version: {versionFilterLabel}
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
            )}
            {executionsError && (
              <div role="alert" className="rounded-md border border-warning/40 bg-warning-dim px-3 py-2 text-xs text-warning">
                {executionsError}
              </div>
            )}
            <ExecutionsView
              filterParams={matrixParams}
              reloadToken={settingsVersion + refreshCount}
              // The list is the view for a deep-linked run and for the Outcome card's filter.
              forceList={Boolean(expandedFromUrl) || executionsVerdict !== null}
              onReleaseList={() => { setExecutionsVerdict(null); setExecutionsPage(1); }}
              onViewChange={setExecutionsView}
              data={executionsData}
              loading={loadingExecutions}
              onPageChange={handlePageChange}
              onPageSizeChange={handlePageSizeChange}
              onSort={handleSort}
              sortField={executionsSortField}
              sortOrder={executionsSortOrder}
              onArchive={handleArchive}
              onArchiveByDate={handleArchiveByDate}
              archiving={archiving}
              onAcceptRisk={handleAcceptRisk}
              onRevokeRisk={handleRevokeRisk}
              riskAcceptances={riskAcceptances}
              acceptingRisk={acceptingRisk}
              selectedKey={expandedFromUrl}
              onSelectedKeyChange={handleExpandedChange}
              onExportSbReport={handleExportSbReport}
              sbReportExporting={sbReportExporting}
              reportHref={reportHref}
              onFetchAllExecutions={fetchExecutionsForExport}
              strip={capabilities.activityStrip ? (
                <ExecutionsActivity
                  params={stripParams}
                  reloadToken={settingsVersion + refreshCount + archivedCount}
                  selected={activityBucket}
                  onSelect={setActivityBucket}
                  listOnlyNote={stripListOnlyNote}
                />
              ) : undefined}
            />
          </div>
        )}
      </div>

      {/* Settings Modal */}
      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSave={handleRefresh}
      />

      {/* Archive result toast — fixed bottom-right so it overlays the table without shifting layout */}
      {archiveToast && (
        <div className="fixed bottom-4 right-4 z-50 max-w-md">
          <Toast
            variant={archiveToast.variant}
            message={archiveToast.message}
            onClose={() => setArchiveToast(null)}
          />
        </div>
      )}
      {sbReportToast && (
        <div className="fixed bottom-4 right-4 z-50 max-w-md">
          <Toast
            variant={sbReportToast.variant}
            message={sbReportToast.message}
            onClose={() => setSbReportToast(null)}
          />
        </div>
      )}
    </>
  );
}
