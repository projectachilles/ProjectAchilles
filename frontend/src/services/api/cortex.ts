// Palo Alto Cortex XDR: settings, connection test, sync and auto-resolve
// (/api/integrations/cortex). Shapes mirror backend/src/types/cortex.ts.

import { apiClient } from '@/hooks/useAuthenticatedApi';
import type { EdrEsReadiness } from '@/services/api/edrReadiness';
import { waitForSync } from '@/services/api/waitForSync';
import type { WaitForSyncOptions } from '@/services/api/waitForSync';

export type CortexKeyType = 'standard' | 'advanced';
export type CortexPermissionMode = 'read_only' | 'response';
export type CortexAutoMode = 'disabled' | 'dry_run' | 'enabled';
/** `other`: a firewall, analytics, a correlation rule or a third party. Those never count as a prevention. */
export type CortexSourceType = 'agent' | 'other';

export interface CortexSettingsMasked {
  configured: boolean;
  env_configured: boolean;
  api_url?: string;
  api_key_id?: string;
  api_key_set?: boolean;
  key_type?: CortexKeyType;
  permission_mode?: CortexPermissionMode;
  label?: string;
  poll_interval_minutes?: number;
  backfill_days?: number;
  /** For the saved tenant; another tenant has its own. */
  auto_resolve_mode?: CortexAutoMode;
}

export interface CortexConnection {
  api_url?: string;
  api_key_id?: string;
  /** Leave out to use the saved key, which works only with the saved URL and key ID. */
  api_key?: string;
  key_type?: CortexKeyType;
}

export interface SaveCortexSettingsRequest extends CortexConnection {
  label?: string;
  permission_mode?: CortexPermissionMode;
  poll_interval_minutes?: number;
  backfill_days?: number;
}

export interface CortexProbe { ok: boolean; detail: string }

/** `success` says whether alerts could be read. */
export type CortexTestResult = { alerts: CortexProbe; endpoints: CortexProbe } & (
  | { success: true; message: string }
  | { success: false; error: string }
);

export type CortexPosturePart = 'endpoints' | 'profiles' | 'prevention_rules' | 'legacy_exceptions';

export interface CortexPosturePartStatus {
  /** `not_available`: the tenant does not have it. `refused` and `error` keep what the last good read stored. */
  state: 'ok' | 'not_available' | 'refused' | 'error';
  /** Null unless `ok`. */
  count: number | null;
  error?: string;
  at: string;
}

export type CortexPostureParts = Record<CortexPosturePart, CortexPosturePartStatus>;

export interface CortexAutoResolvePass {
  mode: CortexAutoMode;
  candidates: number;
  patched: number;
  wouldPatch: number;
  skipped: number;
  errors: string[];
  /** Candidates a pass that ended early did not get to. */
  leftForNextPass?: number;
  durationMs: number;
}

export interface CortexSyncResult {
  timestamp: string;
  alerts?: { fetched: number; synced: number; filtered: number; duplicates: number; errors: string[] };
  autoResolve?: CortexAutoResolvePass;
  /** Present only when the posture pass was due (every 6 hours). */
  posture?: { parts: CortexPostureParts | null; protectionScore: number | null; error?: string; durationMs: number };
}

export interface CortexSyncStatus {
  lastAlertSync: string | null;
  /** An alert that reaches Cortex more than 14 days after its creation is missed. */
  late_alerts_limited: boolean;
  /** Alerts the last sync skipped: they name neither a host nor an endpoint. */
  skippedAlerts: number;
  /** Repeated alerts in the last read that had any, since the last reset: one may be missing. */
  duplicateAlerts: number;
  duplicateAlertsAt: string | null;
  lastSyncResult: CortexSyncResult | null;
  lastAttemptAt: string | null;
  lastError: { stage: 'setup' | 'alerts'; message: string; at: string } | null;
  inProgress: boolean;
}

export interface CortexReceiptCounts { last24h: number; last7d: number; last30d: number }

export interface CortexAutoResolveStatus {
  mode: CortexAutoMode;
  permission_mode: CortexPermissionMode;
  /** Real resolutions only, without those that have an error. */
  counts: CortexReceiptCounts;
  dry_run_counts: CortexReceiptCounts;
  lastAutoResolve: CortexAutoResolvePass | null;
}

export interface CortexReceipt {
  alert_id: string;
  alert_title: string;
  severity: string;
  source_type: CortexSourceType | null;
  achilles_test_uuid: string | null;
  auto_resolved_at: string | null;
  auto_resolve_dry_run_at: string | null;
  auto_resolve_mode: CortexAutoMode | null;
  auto_resolve_error: string | null;
}

export interface CortexReceiptPage { items: CortexReceipt[]; total: number; limit: number; offset: number }

const BASE = '/integrations/cortex';

export const cortexApi = {
  /** Throws when the settings can't be read: "not configured" would be a wrong answer. */
  async getSettings(): Promise<CortexSettingsMasked> {
    const response = await apiClient.get(BASE);
    return response.data;
  },

  async saveSettings(settings: SaveCortexSettingsRequest): Promise<{ success: boolean; elasticsearch?: EdrEsReadiness }> {
    const response = await apiClient.post(BASE, settings);
    return response.data;
  },

  async testConnection(connection: CortexConnection): Promise<CortexTestResult> {
    const response = await apiClient.post(`${BASE}/test`, connection);
    return response.data;
  },

  async deleteSettings(): Promise<{ success: boolean }> {
    const response = await apiClient.delete(BASE);
    return response.data;
  },

  /** Starts a sync in the background (202); `started: false` while one runs, and then nothing is reset. */
  async triggerSync(reset = false): Promise<{ started: boolean; inProgress: boolean }> {
    const response = await apiClient.post(`${BASE}/sync`, { reset });
    return response.data.data;
  },

  async getSyncStatus(): Promise<CortexSyncStatus> {
    const response = await apiClient.get(`${BASE}/sync/status`);
    return response.data;
  },

  /** Poll /sync/status until the background sync finishes; null when `isCancelled()` turns true. */
  waitForSync(opts: WaitForSyncOptions<CortexSyncStatus> = {}): Promise<CortexSyncStatus | null> {
    return waitForSync(() => cortexApi.getSyncStatus(), opts);
  },

  async getAutoResolveStatus(): Promise<CortexAutoResolveStatus> {
    const response = await apiClient.get(`${BASE}/auto-resolve/status`);
    return response.data.data;
  },

  async setAutoResolveMode(mode: CortexAutoMode): Promise<{ mode: CortexAutoMode }> {
    const response = await apiClient.put(`${BASE}/auto-resolve/mode`, { mode });
    return response.data.data;
  },

  async getAutoResolveReceipts(limit = 20, offset = 0): Promise<CortexReceiptPage> {
    const response = await apiClient.get(`${BASE}/auto-resolve/receipts`, { params: { limit, offset } });
    return response.data.data;
  },
};
