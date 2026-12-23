// Palo Alto Cortex XDR public API. The integration reads, and in Response mode it can resolve test alerts.

import type { AutoResolveMode, EnrichmentPassResult } from './edr.js';
import type { AgentKillPassResult } from './agent-kill.js';
import type { LaunchBlockPassResult } from './launch-block.js';

export type CortexKeyType = 'standard' | 'advanced';

export type CortexPermissionMode = 'read_only' | 'response';

export interface CortexCredentials {
  api_url: string;
  api_key_id: string;
  api_key: string;
  key_type: CortexKeyType;
  permission_mode: CortexPermissionMode;
}

/** What the sync has learned and done so far, plus the auto-resolve mode (never credentials). */
export interface CortexSyncState {
  /** Checkpoint of the incremental fetch (ISO). */
  last_alert_sync?: string;
  /** Last hourly re-read of recent alerts (ISO). */
  last_reread?: string;
  /** Last daily re-read, for tenants fetched by `creation_time` (ISO). */
  last_long_reread?: string;
  sync_version?: number;
  /** The time field and API version this tenant accepts. */
  time_field?: CortexTimeField;
  alerts_api?: CortexAlertsApi;
  /**
   * Repeated alerts in the last clean read that had any, and its time (ISO).
   * Kept until a reset or another tenant: later reads can't find an alert that
   * one left out.
   */
  duplicate_alerts?: number;
  duplicate_alerts_at?: string;
  /**
   * The normalized API URL everything above belongs to. Not `api_url`: this
   * state is stored in the section that holds the credentials.
   */
  synced_api_url?: string;
  auto_resolve_mode?: AutoResolveMode;
  /** The normalized API URL of the tenant the mode was chosen for; for any other the mode reads as disabled. */
  auto_resolve_api_url?: string;
}

/** Persisted settings (api_key stored AES-256-GCM encrypted as `enc:...`). */
export interface CortexIntegrationSettings extends CortexCredentials, CortexSyncState {
  configured: boolean;
  label?: string;
  poll_interval_minutes?: number;
  backfill_days?: number;
}

/** Masked view for API responses: never includes the key. */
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
  auto_resolve_mode?: AutoResolveMode;
}

export type CortexRawAlert = Record<string, unknown>;

export type CortexTimeField = 'server_creation_time' | 'creation_time';

/** v1 is Palo Alto's legacy alerts API, for tenants without v2. */
export type CortexAlertsApi = 'v2' | 'v1';

export interface CortexAlertSyncResult {
  fetched: number;
  synced: number;
  /** Alerts skipped: they name neither a host nor an endpoint (firewall, identity), or have no id. */
  filtered: number;
  /** Alerts sent again within one window: the list may have shifted while it was paged. */
  duplicates: number;
  errors: string[];
}

export interface CortexSyncResult {
  timestamp: string;
  /** The API URL changed mid-run: nothing was checkpointed, a fresh sync follows. */
  tenantChanged?: boolean;
  /** The checkpoints were reset mid-run: nothing was checkpointed, a fresh sync follows. */
  checkpointsReset?: boolean;
  alerts?: CortexAlertSyncResult;
  /** The passes after the alerts; absent until every stored alert has the current shape. */
  enrichment?: EnrichmentPassResult;
  agentKill?: AgentKillPassResult;
  launchBlock?: LaunchBlockPassResult;
}

export interface CortexSyncStatus {
  /** Start of the last clean read of the current tenant (ISO). */
  lastAlertSync: string | null;
  /** The tenant refuses `server_creation_time`: an alert arriving more than 14 days after its creation is missed. */
  late_alerts_limited: boolean;
  /** Alerts the last sync skipped (CortexAlertSyncResult.filtered). */
  skippedAlerts: number;
  /** Repeated alerts in the last read that had any, since the last reset (CortexSyncState.duplicate_alerts). */
  duplicateAlerts: number;
  /** When that read was made (ISO); null when no read had any. */
  duplicateAlertsAt: string | null;
  lastSyncResult: CortexSyncResult | null;
  lastAttemptAt: string | null;
  lastError: { stage: 'setup' | 'alerts'; message: string; at: string } | null;
  inProgress: boolean;
}
