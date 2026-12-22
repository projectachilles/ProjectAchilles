// Palo Alto Cortex XDR public API. Read-only: the integration never writes.

import type { AutoResolveMode } from './edr.js';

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
  auto_resolve_mode?: AutoResolveMode;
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
