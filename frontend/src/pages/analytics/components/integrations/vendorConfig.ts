// Per-vendor copy and defaults for the shared integration (CrowdStrike / Defender / SentinelOne / Sophos / Cortex XDR) tab components.

import { cortexApi } from '@/services/api/cortex';
import { cortexAnalyticsApi } from '@/services/api/cortexAnalytics';
import { crowdstrikeApi } from '@/services/api/crowdstrike';
import { DEFAULT_FALCON_CONSOLE_BASE, falconAlertUrl, resolveFalconConsoleBase } from '../../utils/falconConsole';
import { defenderApi } from '@/services/api/defender';
import { integrationsApi } from '@/services/api/integrations';
import { sentinelOneApi } from '@/services/api/sentinelone';
import { sentineloneAnalyticsApi } from '@/services/api/sentineloneAnalytics';
import { sophosApi } from '@/services/api/sophos';
import { sophosAnalyticsApi } from '@/services/api/sophosAnalytics';

import type { AutoResolveSource, IntegrationApi } from '@/services/api/integrationTypes';

export type { TimeWindow } from '@/services/api/integrationTypes';

export type VendorId = 'crowdstrike' | 'defender' | 'sentinelone' | 'sophos' | 'cortex';

export interface SeveritySegment {
  key: string;
  label: string;
  /** null = no severity filter. */
  severities: string[] | null;
}

/** Optional record-type filter (e.g. SentinelOne threats vs detection alerts). */
export interface AlertTypeSegment {
  key: string;
  label: string;
  /** null = no filter. */
  sourceType: string | null;
}

/** Badge on alerts of one `source_type` (AlertSourceMark). */
export interface AlertSourceMarkCopy {
  label: string;
  title: string;
}

/**
 * How to build an alert's console link when the stored portal_url isn't
 * enough (CrowdStrike: fall back to the configured region's console).
 */
export interface ConsoleLink {
  defaultBase: string;
  resolveBase: () => Promise<string>;
  url: (portalUrl: string | null | undefined, base: string) => string;
}

export interface IntegrationVendor {
  id: VendorId;
  /** Full product name (tab header). */
  name: string;
  /** Short name for copy: "Recent <x> Alerts", "<x> sync failed". */
  shortName: string;
  /** Tab header subtitle. */
  tabSubtitle: string;
  /** Product label in the alert feed's empty / count copy. */
  product: string;
  /**
   * Endpoint-EDR alert docs (host column, prevention facet, the
   * EndpointAlertDetailsDrawer): CrowdStrike and SentinelOne.
   */
  endpointEdr: boolean;
  consoleLink?: ConsoleLink;
  alertsTitle: string;
  portalLabel: string;
  responseLabel: string;
  knownSeverities: string[];
  severitySegments: SeveritySegment[];
  defaultSeverityKey: string;
  alertTypeSegments?: AlertTypeSegment[];
  /** By `source_type`: alerts that need a mark because they count differently. */
  sourceMarks?: Record<string, AlertSourceMarkCopy>;
  api: IntegrationApi;
  /** Status + receipts behind the auto-resolve hero tile. */
  autoResolve: AutoResolveSource;
}

export const VENDORS: Record<VendorId, IntegrationVendor> = {
  crowdstrike: {
    id: 'crowdstrike',
    name: 'CrowdStrike Falcon',
    shortName: 'CrowdStrike',
    tabSubtitle: 'Zero Trust posture score, security alerts, and detection correlation',
    product: 'Falcon',
    endpointEdr: true,
    consoleLink: { defaultBase: DEFAULT_FALCON_CONSOLE_BASE, resolveBase: resolveFalconConsoleBase, url: falconAlertUrl },
    alertsTitle: 'Falcon Alerts',
    portalLabel: 'Open in Falcon console',
    responseLabel: 'Falcon response',
    knownSeverities: ['critical', 'high', 'medium', 'low', 'informational'],
    severitySegments: [
      { key: 'all', label: 'All severities', severities: null },
      { key: 'hc', label: 'High & critical', severities: ['critical', 'high'] },
    ],
    defaultSeverityKey: 'all',
    api: {
      getAlerts: crowdstrikeApi.getAlerts,
      getAlertTrend: crowdstrikeApi.getAlertTrend,
      getAlertSummary: crowdstrikeApi.getAlertSummary,
      getTechniqueCoverage: crowdstrikeApi.getTechniqueCoverage,
      getAlertsForTest: (...args) => crowdstrikeApi.getAlertsForTest(...args),
      getAlertsForTests: (items) => crowdstrikeApi.getAlertsForTests(items),
    },
    autoResolve: {
      getStatus: () => integrationsApi.getCrowdStrikeAutoResolveStatus(),
      getReceipts: (limit, offset) => integrationsApi.getCrowdStrikeAutoResolveReceipts(limit, offset),
    },
  },
  defender: {
    id: 'defender',
    name: 'Microsoft Defender',
    shortName: 'Defender',
    tabSubtitle: 'Secure Score, security alerts, and remediation controls',
    product: 'Defender',
    endpointEdr: false,
    alertsTitle: 'Defender Alerts',
    portalLabel: 'Open in Defender portal',
    responseLabel: 'Defender response',
    knownSeverities: ['high', 'medium', 'low', 'informational'],
    severitySegments: [
      { key: 'hm', label: 'High & medium', severities: ['high', 'medium'] },
      { key: 'all', label: 'All severities', severities: null },
    ],
    defaultSeverityKey: 'hm',
    api: {
      getAlerts: defenderApi.getAlerts,
      getAlertTrend: defenderApi.getAlertTrend,
      getAlertSummary: defenderApi.getAlertSummary,
      getTechniqueCoverage: defenderApi.getTechniqueCoverage,
    },
    autoResolve: {
      getStatus: () => integrationsApi.getAutoResolveStatus(),
      getReceipts: (limit, offset) => integrationsApi.getAutoResolveReceipts(limit, offset),
    },
  },
  sentinelone: {
    id: 'sentinelone',
    name: 'SentinelOne Singularity',
    shortName: 'SentinelOne',
    tabSubtitle: 'Threats, detection alerts, and detection correlation',
    product: 'SentinelOne',
    endpointEdr: true,
    alertsTitle: 'SentinelOne Alerts',
    portalLabel: 'Open in SentinelOne console',
    responseLabel: 'SentinelOne response',
    knownSeverities: ['critical', 'high', 'medium', 'low', 'informational'],
    severitySegments: [
      { key: 'all', label: 'All severities', severities: null },
      { key: 'hc', label: 'High & critical', severities: ['critical', 'high'] },
    ],
    defaultSeverityKey: 'all',
    alertTypeSegments: [
      { key: 'all', label: 'All types', sourceType: null },
      { key: 'threats', label: 'Threats', sourceType: 'threats' },
      { key: 'alerts', label: 'Detection alerts', sourceType: 'cloud_detection_alerts' },
    ],
    api: {
      getAlerts: sentineloneAnalyticsApi.getAlerts,
      getAlertTrend: sentineloneAnalyticsApi.getAlertTrend,
      getAlertSummary: sentineloneAnalyticsApi.getAlertSummary,
      getTechniqueCoverage: sentineloneAnalyticsApi.getTechniqueCoverage,
      getAlertsForTest: (...args) => sentineloneAnalyticsApi.getAlertsForTest(...args),
      getAlertsForTests: (items) => sentineloneAnalyticsApi.getAlertsForTests(items),
    },
    autoResolve: {
      getStatus: async () => {
        const status = await sentinelOneApi.getAutoResolveStatus();
        return {
          mode: status.mode,
          counts: status.counts,
          // The pass writes nothing with a read-only token, even when enabled.
          writesBlocked: status.mode === 'enabled' && status.permission_mode === 'read_only',
        };
      },
      getReceipts: (limit, offset) => sentinelOneApi.getAutoResolveReceipts(limit, offset),
    },
  },
  sophos: {
    id: 'sophos',
    name: 'Sophos Intercept X',
    shortName: 'Sophos',
    tabSubtitle: 'Alerts, XDR detections, SIEM events, and Health Check posture',
    product: 'Sophos',
    endpointEdr: true,
    alertsTitle: 'Sophos Alerts',
    portalLabel: 'Open in Sophos Central',
    responseLabel: 'Sophos response',
    knownSeverities: ['critical', 'high', 'medium', 'low', 'informational'],
    severitySegments: [
      { key: 'all', label: 'All severities', severities: null },
      { key: 'hc', label: 'High & critical', severities: ['critical', 'high'] },
    ],
    defaultSeverityKey: 'all',
    alertTypeSegments: [
      { key: 'all', label: 'All types', sourceType: null },
      { key: 'alerts', label: 'Alerts', sourceType: 'alert' },
      { key: 'detections', label: 'XDR detections', sourceType: 'xdr_detection' },
      { key: 'events', label: 'SIEM events', sourceType: 'siem_event' },
    ],
    api: {
      getAlerts: sophosAnalyticsApi.getAlerts,
      getAlertTrend: sophosAnalyticsApi.getAlertTrend,
      getAlertSummary: sophosAnalyticsApi.getAlertSummary,
      getTechniqueCoverage: sophosAnalyticsApi.getTechniqueCoverage,
      getAlertsForTest: (...args) => sophosAnalyticsApi.getAlertsForTest(...args),
      getAlertsForTests: (items) => sophosAnalyticsApi.getAlertsForTests(items),
    },
    autoResolve: {
      getStatus: async () => {
        const status = await sophosApi.getAutoResolveStatus();
        return {
          mode: status.mode,
          counts: status.counts,
          // The pass writes nothing with a read-only credential, even when enabled.
          writesBlocked: status.mode === 'enabled' && status.permission_mode === 'read_only',
        };
      },
      getReceipts: (limit, offset) => sophosApi.getAutoResolveReceipts(limit, offset),
    },
  },
  cortex: {
    id: 'cortex',
    name: 'Palo Alto Cortex XDR',
    shortName: 'Cortex XDR',
    tabSubtitle: 'Alerts, detection correlation, and endpoint posture',
    product: 'Cortex XDR',
    endpointEdr: true,
    alertsTitle: 'Cortex XDR Alerts',
    portalLabel: 'Open in Cortex XDR',
    responseLabel: 'Cortex XDR response',
    knownSeverities: ['critical', 'high', 'medium', 'low', 'informational'],
    severitySegments: [
      { key: 'all', label: 'All severities', severities: null },
      { key: 'hc', label: 'High & critical', severities: ['critical', 'high'] },
    ],
    defaultSeverityKey: 'all',
    alertTypeSegments: [
      { key: 'all', label: 'All sources', sourceType: null },
      { key: 'agent', label: 'Endpoint agent', sourceType: 'agent' },
      { key: 'other', label: 'Other sources', sourceType: 'other' },
    ],
    sourceMarks: {
      other: {
        label: 'Not the endpoint agent',
        title: 'Raised by a firewall, analytics, a correlation rule or a third party. It counts as Detected at most.',
      },
    },
    api: {
      getAlerts: cortexAnalyticsApi.getAlerts,
      getAlertTrend: cortexAnalyticsApi.getAlertTrend,
      getAlertSummary: cortexAnalyticsApi.getAlertSummary,
      getTechniqueCoverage: cortexAnalyticsApi.getTechniqueCoverage,
      getAlertsForTest: (...args) => cortexAnalyticsApi.getAlertsForTest(...args),
      getAlertsForTests: (items) => cortexAnalyticsApi.getAlertsForTests(items),
    },
    autoResolve: {
      getStatus: async () => {
        const status = await cortexApi.getAutoResolveStatus();
        return {
          mode: status.mode,
          counts: status.counts,
          writesBlocked: status.mode === 'enabled' && status.permission_mode === 'read_only',
        };
      },
      getReceipts: (limit, offset) => cortexApi.getAutoResolveReceipts(limit, offset),
    },
  },
};

/** Vendors whose alert docs share the CrowdStrike alert shape (`endpointEdr`). */
export type EndpointVendorId = 'crowdstrike' | 'sentinelone' | 'sophos' | 'cortex';

/** Endpoint-EDR vendor ids in display order, derived from the registry. */
export const ENDPOINT_VENDOR_IDS = (Object.keys(VENDORS) as VendorId[]).filter(
  (id): id is EndpointVendorId => VENDORS[id].endpointEdr,
);
