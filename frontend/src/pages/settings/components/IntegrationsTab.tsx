import { useState, useCallback, useEffect } from 'react';
import { Database, Cloud, Bell, MailCheck, FileSearch } from 'lucide-react';
import { CortexLogo, CrowdStrikeLogo, DefenderLogo, SentinelOneLogo, SophosLogo } from '@/components/shared/VendorLogos';
import { useAnalyticsAuth } from '@/hooks/useAnalyticsAuth';
import type { IntegrationStatus } from './IntegrationCard';
import { IntegrationGridCard } from './IntegrationGridCard';
import { AnalyticsConfig } from './AnalyticsConfig';
import { AzureConfig } from './AzureConfig';
import { DefenderConfig } from './DefenderConfig';
import { CrowdStrikeConfig } from './CrowdStrikeConfig';
import { SentinelOneConfig } from './SentinelOneConfig';
import { SophosConfig } from './SophosConfig';
import { CortexConfig } from './CortexConfig';
import { AlertsConfig } from './AlertsConfig';
import { PreExecutionNoticesConfig } from './PreExecutionNoticesConfig';
import { RunReadingsConfig } from './RunReadingsConfig';
import { useCapabilities } from '@/hooks/useCapabilities';
import { integrationsApi } from '@/services/api/integrations';
import { alertsApi } from '@/services/api/alerts';
import { sentinelOneApi } from '@/services/api/sentinelone';
import { sophosApi } from '@/services/api/sophos';
import { cortexApi } from '@/services/api/cortex';
import { noticesApi } from '@/services/api/notices';
import { runReadingsApi } from '@/services/api/runReadings';

export function IntegrationsTab() {
  const { configured: analyticsConfigured } = useAnalyticsAuth();
  const { preExecutionNotices, sentinelone, sophos, cortex, alerting, runReadings } = useCapabilities();
  const [readingsStatus, setReadingsStatus] = useState<IntegrationStatus>('not-configured');
  const handleReadingsStatusChange = useCallback((enabled: boolean) => {
    setReadingsStatus(enabled ? 'connected' : 'not-configured');
  }, []);
  const [noticesStatus, setNoticesStatus] = useState<IntegrationStatus>('not-configured');
  const handleNoticesStatusChange = useCallback((enabled: boolean) => {
    setNoticesStatus(enabled ? 'connected' : 'not-configured');
  }, []);

  // Local state to track status changes from config forms
  const [analyticsStatus, setAnalyticsStatus] = useState<IntegrationStatus>(
    analyticsConfigured ? 'connected' : 'not-configured'
  );
  const [azureStatus, setAzureStatus] = useState<IntegrationStatus>('not-configured');
  const [defenderStatus, setDefenderStatus] = useState<IntegrationStatus>('not-configured');
  const [crowdstrikeStatus, setCrowdStrikeStatus] = useState<IntegrationStatus>('not-configured');
  const [sentinelOneStatus, setSentinelOneStatus] = useState<IntegrationStatus>('not-configured');
  const [sophosStatus, setSophosStatus] = useState<IntegrationStatus>('not-configured');
  const [cortexStatus, setCortexStatus] = useState<IntegrationStatus>('not-configured');
  const [alertsStatus, setAlertsStatus] = useState<IntegrationStatus>('not-configured');

  const handleAnalyticsStatusChange = useCallback((configured: boolean) => {
    setAnalyticsStatus(configured ? 'connected' : 'not-configured');
  }, []);

  const handleAzureStatusChange = useCallback((configured: boolean) => {
    setAzureStatus(configured ? 'connected' : 'not-configured');
  }, []);

  const handleDefenderStatusChange = useCallback((configured: boolean) => {
    setDefenderStatus(configured ? 'connected' : 'not-configured');
  }, []);

  const handleCrowdStrikeStatusChange = useCallback((configured: boolean) => {
    setCrowdStrikeStatus(configured ? 'connected' : 'not-configured');
  }, []);

  const handleSentinelOneStatusChange = useCallback((configured: boolean) => {
    setSentinelOneStatus(configured ? 'connected' : 'not-configured');
  }, []);

  const handleSophosStatusChange = useCallback((configured: boolean) => {
    setSophosStatus(configured ? 'connected' : 'not-configured');
  }, []);

  const handleCortexStatusChange = useCallback((configured: boolean) => {
    setCortexStatus(configured ? 'connected' : 'not-configured');
  }, []);

  const handleAlertsStatusChange = useCallback((configured: boolean) => {
    setAlertsStatus(configured ? 'connected' : 'not-configured');
  }, []);

  // Pre-fetch Azure + Defender + CrowdStrike status for the card badges
  useEffect(() => {
    integrationsApi.getAzureSettings().then((settings) => {
      setAzureStatus(settings.configured ? 'connected' : 'not-configured');
    }).catch(() => {});

    integrationsApi.getDefenderSettings().then((settings) => {
      setDefenderStatus(settings.configured ? 'connected' : 'not-configured');
    }).catch(() => {});

    integrationsApi.getCrowdStrikeSettings().then((settings) => {
      setCrowdStrikeStatus(settings.configured ? 'connected' : 'not-configured');
    }).catch(() => {});

  }, []);

  useEffect(() => {
    if (!alerting) return;
    alertsApi.getAlertSettings().then((settings) => {
      setAlertsStatus(settings.configured ? 'connected' : 'not-configured');
    }).catch(() => {});
  }, [alerting]);

  useEffect(() => {
    if (!sentinelone) return;
    sentinelOneApi.getSettings().then((settings) => {
      setSentinelOneStatus(settings.configured ? 'connected' : 'not-configured');
    }).catch(() => {});
  }, [sentinelone]);

  useEffect(() => {
    if (!sophos) return;
    sophosApi.getSettings().then((settings) => {
      setSophosStatus(settings.configured ? 'connected' : 'not-configured');
    }).catch(() => {});
  }, [sophos]);

  useEffect(() => {
    if (!cortex) return;
    cortexApi.getSettings().then((settings) => {
      setCortexStatus(settings.configured ? 'connected' : 'not-configured');
    }).catch(() => setCortexStatus('error'));
  }, [cortex]);

  // The config form only reports its status once its dialog opens, so fetch it for the badge.
  useEffect(() => {
    if (!preExecutionNotices) return;
    noticesApi.getSettings().then((settings) => {
      setNoticesStatus(settings.enabled ? 'connected' : 'not-configured');
    }).catch(() => {});
  }, [preExecutionNotices]);

  // As for notices: the badge says "connected" only while readings are switched on.
  useEffect(() => {
    if (!runReadings) return;
    runReadingsApi.getSettings().then((settings) => {
      setReadingsStatus(settings.enabled && settings.configured ? 'connected' : 'not-configured');
    }).catch(() => {});
  }, [runReadings]);

  return (
    <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(280px,1fr))]">
      <IntegrationGridCard
        icon={Database}
        title="Analytics (Elasticsearch)"
        description="Elasticsearch cluster connection for test results and analytics"
        status={analyticsStatus}
      >
        <AnalyticsConfig onStatusChange={handleAnalyticsStatusChange} />
      </IntegrationGridCard>

      <IntegrationGridCard
        icon={Cloud}
        title="Azure / Entra ID"
        description="Service principal for cloud identity tenant security assessments"
        status={azureStatus}
      >
        <AzureConfig onStatusChange={handleAzureStatusChange} />
      </IntegrationGridCard>

      <IntegrationGridCard
        icon={DefenderLogo}
        title="Microsoft Defender"
        description="Secure Score, alerts, and security controls via Microsoft Graph"
        status={defenderStatus}
      >
        <DefenderConfig onStatusChange={handleDefenderStatusChange} />
      </IntegrationGridCard>

      <IntegrationGridCard
        icon={CrowdStrikeLogo}
        title="CrowdStrike Falcon"
        description="Alerts, posture scores, and detection correlation via CrowdStrike Falcon"
        status={crowdstrikeStatus}
      >
        <CrowdStrikeConfig onStatusChange={handleCrowdStrikeStatusChange} />
      </IntegrationGridCard>

      {sentinelone && (
        <IntegrationGridCard
          icon={SentinelOneLogo}
          title="SentinelOne"
          description="Threats and detection alerts via the SentinelOne API, with opt-in auto-resolve"
          status={sentinelOneStatus}
        >
          <SentinelOneConfig onStatusChange={handleSentinelOneStatusChange} />
        </IntegrationGridCard>
      )}

      {sophos && (
        <IntegrationGridCard
          icon={SophosLogo}
          title="Sophos Intercept X"
          description="Alerts, XDR detections and Health Check posture via Sophos Central, with opt-in auto-resolve"
          status={sophosStatus}
        >
          <SophosConfig onStatusChange={handleSophosStatusChange} />
        </IntegrationGridCard>
      )}

      {cortex && (
        <IntegrationGridCard
          icon={CortexLogo}
          title="Palo Alto Cortex XDR"
          description="Alerts and endpoint posture via the Cortex XDR API, with opt-in auto-resolve"
          status={cortexStatus}
        >
          <CortexConfig onStatusChange={handleCortexStatusChange} />
        </IntegrationGridCard>
      )}

      {alerting && (
        <IntegrationGridCard
          icon={Bell}
          title="Alerts & Notifications"
          description="Threshold-based alerting via Slack and email on score changes"
          status={alertsStatus}
        >
          <AlertsConfig onStatusChange={handleAlertsStatusChange} />
        </IntegrationGridCard>
      )}

      {preExecutionNotices && (
        <IntegrationGridCard
          icon={MailCheck}
          title="Pre-execution notices"
          description="Email security engineers before tests run and hold tests until the notice is accepted"
          status={noticesStatus}
        >
          <PreExecutionNoticesConfig onStatusChange={handleNoticesStatusChange} />
        </IntegrationGridCard>
      )}

      {runReadings && (
        <IntegrationGridCard
          icon={FileSearch}
          title="Run readings"
          description="A model reads the evidence of each finished attack-test run and explains it. The verdict by rule is unchanged"
          status={readingsStatus}
        >
          <RunReadingsConfig onStatusChange={handleReadingsStatusChange} />
        </IntegrationGridCard>
      )}
    </div>
  );
}
