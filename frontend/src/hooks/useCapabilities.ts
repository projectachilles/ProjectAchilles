import { useState, useEffect } from 'react';
import { apiClient } from './useAuthenticatedApi';

export interface Capabilities {
  build: boolean;
  buildUpload: boolean;
  certGenerate: boolean;
  certUpload: boolean;
  gitSync: boolean;
  agentBuild: boolean;
  preExecutionNotices: boolean;
  campaigns: boolean;
  /** Console identity (/api/settings/identity; backend-only; backend-serverless has none) */
  consoleIdentity: boolean;
  /** SentinelOne integration routes (backend-only; backend-serverless has none) */
  sentinelone: boolean;
  /** Sophos Central integration routes (backend-only; backend-serverless has none) */
  sophos: boolean;
  /** Palo Alto Cortex XDR integration routes (backend-only; backend-serverless has none) */
  cortex: boolean;
  /** Threshold alerting (/api/integrations/alerts; backend-only; backend-serverless has none) */
  alerting: boolean;
  /** Random timing for one-off ("Once") schedules (backend-only; backend-serverless runs them at the fixed time) */
  randomizedOnce: boolean;
  /** Latest-basis outcome breakdown (/api/analytics/outcome-breakdown; backend-only; backend-serverless has none) */
  outcomeBreakdown: boolean;
  /** Per-test fleet results (/api/analytics/test-results/:uuid/stages; backend-only) */
  testFleet: boolean;
  /** Stage coverage card (/api/analytics/stage-coverage; backend-only; backend-serverless has none) */
  stageCoverage: boolean;
  /** "What moved the score" card (/api/analytics/score-movement; backend-only; backend-serverless has none) */
  scoreMovement: boolean;
  /** Coverage matrix of All Executions (/api/analytics/coverage-matrix; backend-only; backend-serverless has none) */
  coverageMatrix: boolean;
  /** Runs per time bucket for the strip above All Executions (backend/ only). */
  activityStrip: boolean;
  /** Per-agent last run of a test (/api/agent/admin/tasks/test-recency; backend-only) */
  testRunRecency: boolean;
  /** A task's verdict by the rule Analytics shares (/api/agent/admin/tasks/:id/verdict; backend-only) */
  taskVerdict: boolean;
  /** Run readings: the Settings card for the model that reads finished runs. Backend-only. */
  runReadings: boolean;
  /** A person can change a run's verdict by hand on this install (MANUAL_VERDICT_OVERRIDES=true; backend-only). */
  manualOverrides: boolean;
  /** About dialog (/api/about: running release, notes, official agent version; backend-only) */
  about: boolean;
  /** Per-test version status (/api/browser/tests/versions; backend-only; backend-serverless has none) */
  testVersions: boolean;
  platform: string;
  /** false until /api/capabilities has resolved (or failed); values are defaults before then */
  loaded?: boolean;
}

// Default capabilities: assume all features available (Docker/Railway/Render backends)
const DEFAULT_CAPABILITIES: Capabilities = {
  build: true,
  buildUpload: true,
  certGenerate: true,
  certUpload: true,
  gitSync: true,
  agentBuild: true,
  preExecutionNotices: false,
  campaigns: false,
  consoleIdentity: false,
  sentinelone: false,
  sophos: false,
  cortex: false,
  // Alerting predates /api/capabilities: a Docker backend that doesn't report
  // the flag still has it.
  alerting: true,
  randomizedOnce: false,
  outcomeBreakdown: false,
  testFleet: false,
  stageCoverage: false,
  scoreMovement: false,
  coverageMatrix: false,
  activityStrip: false,
  testRunRecency: false,
  taskVerdict: false,
  runReadings: false,
  manualOverrides: false,
  about: false,
  testVersions: false,
  platform: 'docker',
};

let cachedCapabilities: Capabilities | null = null;

export function useCapabilities(): Capabilities {
  const [capabilities, setCapabilities] = useState<Capabilities>(
    cachedCapabilities ? { ...cachedCapabilities, loaded: true } : { ...DEFAULT_CAPABILITIES, loaded: false },
  );

  useEffect(() => {
    if (cachedCapabilities) return;

    let cancelled = false;
    apiClient.get('/capabilities')
      .then((res) => {
        if (!cancelled) {
          const caps = { ...DEFAULT_CAPABILITIES, ...res.data };
          cachedCapabilities = caps;
          setCapabilities({ ...caps, loaded: true });
        }
      })
      .catch(() => {
        // Older backends may not have /api/capabilities — fall back to defaults
        if (!cancelled) {
          cachedCapabilities = DEFAULT_CAPABILITIES;
          setCapabilities({ ...DEFAULT_CAPABILITIES, loaded: true });
        }
      });

    return () => { cancelled = true; };
  }, []);

  return capabilities;
}
