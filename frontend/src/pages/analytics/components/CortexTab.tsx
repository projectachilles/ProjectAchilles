import { useState, useEffect, useRef, useCallback } from 'react';
import { Gauge, ShieldCheck } from 'lucide-react';
import type { CrowdStrikeAlertSummary, CrowdStrikeAlertTrendPoint } from '@/services/api/crowdstrike';
import { cortexAnalyticsApi, type CortexProtectionScoreResponse } from '@/services/api/cortexAnalytics';
import { cortexApi } from '@/services/api/cortex';
import type { TechniqueCoverageResponse } from '@/services/api/integrationTypes';
import type { DateRangeValue } from '@/lib/timeRange';
import IntegrationTabHeader from './integrations/IntegrationTabHeader';
import AutoResolveStatTile from './AutoResolveStatTile';
import HeroStatTile from './HeroStatTile';
import EndpointAlertDetailsDrawer from './integrations/EndpointAlertDetailsDrawer';
import IntegrationTimelineCard from './integrations/IntegrationTimelineCard';
import IntegrationAlertFeed from './integrations/IntegrationAlertFeed';
import TechniqueCoverageCard from './integrations/TechniqueCoverageCard';
import { AlertsHeroTile, CoverageHeroTile } from './integrations/IntegrationHeroTiles';
import { firstToLastDelta, formatScore, stillOpenFootnote, ztaTrendDays } from './integrations/heroMetrics';
import { useTabWindow } from './integrations/useTabWindow';
import { VENDORS } from './integrations/vendorConfig';
import { CortexEndpointHealthCard, CortexExclusionGapCard, CortexProfilesTable, CortexProtectionCard } from './CortexPostureCards';
import { describeMissing, fmt, noScoreReason, partReading, unscoredText, type PostureStatusState } from './cortexPostureState';

const vendor = VENDORS.cortex;
const DAY_MS = 86_400_000;

interface TabData {
  summary: CrowdStrikeAlertSummary | null;
  summaryFailed: boolean;
  trend: CrowdStrikeAlertTrendPoint[];
  coverage: TechniqueCoverageResponse | null;
  coverageFailed: boolean;
  protection: CortexProtectionScoreResponse | null;
  protectionFailed: boolean;
  posture: PostureStatusState;
}

interface CortexTabProps {
  /** Page date range: the window every card on the tab uses. */
  dateRange: DateRangeValue;
}

/**
 * Cortex XDR analytics tab: the SentinelOne tab's layout over
 * /api/analytics/cortex/*. The posture tile shows the Achilles protection
 * score, labelled as ours. Each posture card says how its part was last read.
 */
export default function CortexTab({ dateRange }: CortexTabProps) {
  const { window, windowLabel, refreshKey, refresh } = useTabWindow(dateRange);
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<TabData | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTechniques, setDrawerTechniques] = useState<string[] | undefined>(undefined);
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    // StrictMode runs the cleanup once before the real mount.
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  function openDrawerForTechnique(t: string) {
    setDrawerTechniques([t]);
    setDrawerOpen(true);
  }

  useEffect(() => {
    const seq = ++loadSeq.current;
    setLoading(true);
    (async () => {
      const [summaryR, trendR, coverageR, protectionR, postureR] = await Promise.allSettled([
        cortexAnalyticsApi.getAlertSummary(window),
        cortexAnalyticsApi.getAlertTrend(30, window),
        cortexAnalyticsApi.getTechniqueCoverage(window),
        cortexAnalyticsApi.getProtectionScore(ztaTrendDays(window)),
        cortexAnalyticsApi.getPostureStatus(),
      ]);
      if (seq !== loadSeq.current) return;

      if (summaryR.status === 'rejected') console.error('Failed to load Cortex XDR alert summary:', summaryR.reason);
      if (trendR.status === 'rejected') console.error('Failed to load Cortex XDR alert trend:', trendR.reason);
      if (coverageR.status === 'rejected') console.error('Failed to load Cortex XDR technique coverage:', coverageR.reason);
      if (protectionR.status === 'rejected') console.error('Failed to load the Cortex XDR protection score:', protectionR.reason);
      if (postureR.status === 'rejected') console.error('Failed to load the Cortex XDR posture status:', postureR.reason);

      setData({
        summary: summaryR.status === 'fulfilled' ? summaryR.value : null,
        summaryFailed: summaryR.status === 'rejected',
        trend: trendR.status === 'fulfilled' ? trendR.value : [],
        coverage: coverageR.status === 'fulfilled' ? coverageR.value : null,
        coverageFailed: coverageR.status === 'rejected',
        protection: protectionR.status === 'fulfilled' ? protectionR.value : null,
        protectionFailed: protectionR.status === 'rejected',
        posture: postureR.status === 'fulfilled' ? postureR.value : 'failed',
      });
      setLoading(false);
    })();
  }, [window]);

  useEffect(() => {
    loadSyncStatus();
  }, []);

  async function loadSyncStatus() {
    try {
      const status = await cortexApi.getSyncStatus();
      if (!mounted.current) return;
      setLastSync(status.lastAlertSync);
      setSyncError(status.lastError ? `${status.lastError.stage}: ${status.lastError.message || 'unknown error'}` : null);
    } catch (err) {
      console.error('Failed to load Cortex XDR sync status:', err);
    }
  }

  async function handleSync() {
    setSyncing(true);
    setSyncError(null);
    try {
      await cortexApi.triggerSync();
      // The sync runs in the background (202): refresh the cards once it finishes.
      const done = await cortexApi.waitForSync({ isCancelled: () => !mounted.current });
      if (!mounted.current) return;
      if (done) refresh();
      await loadSyncStatus();
    } catch (err) {
      const apiError = (err as { response?: { data?: { error?: string } } }).response?.data?.error;
      if (mounted.current) setSyncError(apiError ?? (err instanceof Error ? err.message : 'Sync failed'));
    } finally {
      if (mounted.current) setSyncing(false);
    }
  }

  // The Achilles protection score, refreshed by the 6-hourly posture pass.
  const protection = data?.protection?.latest ?? null;
  const protectionSeries = (data?.protection?.trend ?? []).map((p) => p.score).filter((v): v is number => typeof v === 'number');
  const posture = data?.posture ?? null;
  const reading = partReading(posture, 'endpoints');
  const noScore = protection === null ? describeMissing(reading) : protection.score === null ? noScoreReason(protection) : undefined;
  const unscored = protection ? unscoredText(protection) : null;
  // After a refused or failed read the score is what the one before left. Its
  // age also shows when it is over a day old, or when nothing says how the last read went.
  const scoreAge = protection === null ? null
    : reading.state === 'refused' || reading.state === 'error' ? `from the last good read, ${fmt(protection.timestamp)}`
    : reading.state === 'unknown' || Date.now() - Date.parse(protection.timestamp) > DAY_MS ? `read ${fmt(protection.timestamp)}`
    : null;

  const prevention = data?.summary?.counts?.byPrevention;
  const responseTotal = prevention ? prevention.prevented + prevention.detected_only + prevention.kill_failed : 0;

  const alertTotal = data?.summary?.counts?.bySource.all ?? 0;
  const coverageRows = data?.coverage?.byTechnique ?? [];
  const noTechniques = alertTotal > 0 && coverageRows.length > 0 && coverageRows.every((t) => t.alerts === 0);

  return (
    <div className="space-y-6">
      <IntegrationTabHeader
        vendor={vendor}
        lastSync={lastSync}
        syncing={syncing}
        syncError={syncError}
        onSync={handleSync}
      />

      {/* Hero row: 5 tiles */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <div>
          <HeroStatTile
            title="Achilles protection score"
            icon={<Gauge className="w-4 h-4 text-primary" />}
            value={protection?.score != null ? formatScore(protection.score) : '—'}
            valueSuffix="%"
            subValue={
              protection ? (
                <span className="flex flex-col gap-0.5">
                  <span>{`${protection.protected.toLocaleString()} of ${protection.scored.toLocaleString()} endpoints pass every check they report`}</span>
                  {unscored && <span className="text-warning">{unscored}</span>}
                  {scoreAge && <span className="text-warning">{scoreAge}</span>}
                </span>
              ) : undefined
            }
            sparklineData={noScore ? undefined : protectionSeries}
            sparklineClass="text-emerald-500"
            delta={noScore ? undefined : firstToLastDelta(protectionSeries)}
            deltaLabel={`pts over last ${ztaTrendDays(window)}d`}
            loading={loading}
            error={data?.protectionFailed ? 'Protection score unavailable' : undefined}
            emptyState={noScore}
          />
        </div>
        <div>
          <AlertsHeroTile
            vendor={vendor}
            summary={data?.summary ?? null}
            trend={data?.trend ?? []}
            window={window}
            loading={loading}
            failed={!!data?.summaryFailed}
            windowLabel={windowLabel}
          />
        </div>
        <div>
          <CoverageHeroTile
            vendor={vendor}
            coverage={data?.coverage ?? null}
            loading={loading}
            failed={!!data?.coverageFailed}
            windowLabel={windowLabel}
          />
        </div>
        <div>
          <HeroStatTile
            title="Cortex XDR response"
            icon={<ShieldCheck className="w-4 h-4 text-primary" />}
            value={prevention ? prevention.prevented.toLocaleString() : '—'}
            subValue={
              prevention
                ? `blocked by the endpoint agent · ${prevention.detected_only.toLocaleString()} detected only`
                : undefined
            }
            loading={loading}
            error={data?.summaryFailed ? 'Alert summary unavailable' : undefined}
            emptyState={!loading && (!prevention || responseTotal === 0) ? `No Cortex XDR alerts in ${windowLabel}` : undefined}
          />
        </div>
        <div>
          <AutoResolveStatTile vendor={vendor} footnote={stillOpenFootnote(data?.summary?.counts)} />
        </div>
      </div>

      <CortexProtectionCard data={protection} loading={loading} failed={!!data?.protectionFailed} status={posture} />

      <CortexEndpointHealthCard refreshKey={refreshKey} status={posture} />

      <IntegrationTimelineCard vendor={vendor} window={window} refreshKey={refreshKey} />

      <div className="space-y-2">
        <IntegrationAlertFeed
          key={vendor.id}
          vendor={vendor}
          window={window}
          windowLabel={windowLabel}
          refreshKey={refreshKey}
        />
        <p className="text-xs text-muted-foreground">
          Only an alert of the endpoint agent can count as prevented. Alerts from firewalls, analytics, correlation rules
          and third parties count as Detected at most; the filter "Other sources" lists them.
        </p>
      </div>

      <div className="space-y-2">
        <TechniqueCoverageCard
          vendor={vendor}
          data={data?.coverage ?? null}
          loading={loading}
          error={!!data?.coverageFailed}
          onSelectTechnique={openDrawerForTechnique}
        />
        {noTechniques && (
          <p className="text-xs text-muted-foreground">
            {`None of the ${alertTotal.toLocaleString()} Cortex XDR alerts in this range names a tested technique. If this tenant sends alerts without ATT&CK techniques, the Alerts column stays at 0.`}
          </p>
        )}
      </div>

      <CortexExclusionGapCard window={window} windowLabel={windowLabel} refreshKey={refreshKey} status={posture} />

      <CortexProfilesTable refreshKey={refreshKey} status={posture} />

      <EndpointAlertDetailsDrawer
        vendor="cortex"
        open={drawerOpen}
        onClose={closeDrawer}
        techniques={drawerTechniques}
        window={window}
      />
    </div>
  );
}
