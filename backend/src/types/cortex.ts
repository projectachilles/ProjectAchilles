// Palo Alto Cortex XDR public API. The integration reads, and in Response mode it can resolve test alerts.

import type { AutoResolveMode, AutoResolvePassResult, EnrichmentPassResult } from './edr.js';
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
  /** Last posture pass that read something (ISO). */
  last_posture_sync?: string;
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
  /** Also absent when the credentials changed during the run. */
  autoResolve?: AutoResolvePassResult;
  agentKill?: AgentKillPassResult;
  launchBlock?: LaunchBlockPassResult;
  /** Present only when the posture pass was due. */
  posture?: CortexPosturePassResult;
}

export type CortexPosturePart = 'endpoints' | 'profiles' | 'prevention_rules' | 'legacy_exceptions';

export interface CortexPosturePartStatus {
  /**
   * `not_available`: the tenant does not have it (404), nothing of it is stored.
   * `refused` (403) and `error` keep what the last good read stored.
   */
  state: 'ok' | 'not_available' | 'refused' | 'error';
  /** Documents stored; null unless `ok`. */
  count: number | null;
  /** Without the reply body, which the log has. */
  error?: string;
  at: string;
}

export interface CortexPosturePassResult {
  /** Null when the pass could not start. */
  parts: Record<CortexPosturePart, CortexPosturePartStatus> | null;
  protectionScore: number | null;
  /** The pass could not start, or its status could not be stored. */
  error?: string;
  durationMs: number;
}

export type CortexProtectionCheckId = 'reporting' | 'operational' | 'content_up_to_date' | 'prevention_policy';

/** The Achilles protection score of the tenant's endpoints: ours, not Palo Alto's. */
export interface CortexProtectionScore {
  /** 0-100, one decimal; null when no endpoint could be scored. */
  score: number | null;
  /** Endpoints passing every check evaluated for them. */
  protected: number;
  /** Endpoints with at least one evaluated check. */
  scored: number;
  /** Endpoints, without the uninstalled ones. */
  total: number;
  checks: Array<{ id: CortexProtectionCheckId; label: string; evaluated: number; passed: number }>;
}

// Documents of the posture index. Statuses, scopes and platforms are stored
// lower-cased with underscores (`up_to_date`), a platform without Cortex's
// `AGENT_OS_` prefix. Null: Cortex did not report it.

export interface CortexEndpointDoc {
  doc_type: 'endpoint';
  endpoint_id: string;
  /** Short upper-case name, as in the alert documents. */
  hostname: string | null;
  os_type: string | null;
  agent_version: string | null;
  content_version: string | null;
  endpoint_status: string | null;
  operational_status: string | null;
  content_status: string | null;
  is_isolated: boolean | null;
  last_seen: string | null;
  /** Empty when Cortex reports that none is assigned. */
  prevention_policy: string | null;
}

export interface CortexProfileDoc {
  doc_type: 'profile';
  profile_id: string;
  name: string | null;
  platform: string | null;
  is_default: boolean | null;
  usage_count: number | null;
  modified_at: string | null;
}

/** A disabled prevention rule: what matches it is not prevented. */
export interface CortexPreventionRuleDoc {
  doc_type: 'prevention_rule';
  rule_id: string;
  name: string | null;
  platform: string | null;
  status: string | null;
  scope: string | null;
  /** Every value of the condition; null when absent or empty. */
  path: string[] | null;
  hash: string[] | null;
  signer: string[] | null;
  thumbprint: string[] | null;
  /** Whether the rule has a command condition; the command itself is never stored. */
  has_command: boolean;
  /**
   * The fields above that hold a value this version can't read, or `conditions`
   * when none of them could be: the rule covers less than the rest says.
   */
  unreadable_conditions: string[];
}

export type CortexExceptionMention = 'agent' | 'folder' | 'certificate';

export interface CortexLegacyExceptionDoc {
  doc_type: 'legacy_exception';
  exception_id: string;
  name: string | null;
  platform: string | null;
  status: string | null;
  module_name: string | null;
  /** Null when Cortex does not say which profiles it is for. */
  is_global: boolean | null;
  /** What of Achilles its text mentions; the text itself is never stored. */
  mentions: CortexExceptionMention[];
  /** Its text came in a form this version can't read, so `mentions` says nothing. Absent on older documents. */
  text_unreadable?: boolean;
}

/** A count is null when no endpoint reports the field. */
export interface CortexEndpointHealthCounts {
  total: number;
  connected: number | null;
  disconnected: number | null;
  lost: number | null;
  partially_protected: number | null;
  unprotected: number | null;
  content_outdated: number | null;
  isolated: number | null;
}

export type CortexPostureDoc =
  | CortexEndpointDoc
  | CortexProfileDoc
  | CortexPreventionRuleDoc
  | CortexLegacyExceptionDoc
  | { doc_type: 'endpoint_health'; counts: CortexEndpointHealthCounts }
  | { doc_type: 'protection_score'; protection: CortexProtectionScore }
  | { doc_type: 'posture_status'; parts: Record<CortexPosturePart, CortexPosturePartStatus> };

/** On every stored posture document. */
export interface CortexPostureDocMeta {
  /** cortexTenantKey() of the tenant it was read from. */
  tenant: string;
  /** Start of the pass that wrote it (ISO), as is `timestamp`. */
  snapshot_id: string;
  timestamp: string;
}

/** How the last read of each part went. Null before the first pass. */
export interface CortexPostureStatus {
  timestamp: string | null;
  parts: Record<CortexPosturePart, CortexPosturePartStatus> | null;
}

export interface CortexProfileList {
  /** How the last read went; `not_read` before the first pass. */
  state: CortexPosturePartStatus['state'] | 'not_read';
  error?: string;
  items: Array<Omit<CortexProfileDoc, 'doc_type'>>;
}

/** A rule or exception that blinds Cortex XDR to Achilles. */
export interface CortexExclusionFinding {
  kind: 'certificate_trust' | 'folder_exclusion' | 'agent_exclusion';
  source: 'prevention_rule' | 'legacy_exception';
  /** Its id when it has no name. */
  name: string;
  /** The matching paths, signer or thumbprint; null for a legacy exception, whose text is not stored. */
  value: string | null;
  scope: string | null;
  /** Further conditions of the rule that don't match Achilles, or can't be checked: it covers less than `kind` says. */
  narrowed_by: string[];
  detail: string;
}

export interface CortexExclusionGapReport {
  critical: CortexExclusionFinding[];
  /** The newest missed run per test and host that a rule covers without `narrowed_by`. */
  gaps: Array<{ testUuid: string; hostname: string; path: string; rule: string; lastRunAt: string }>;
  /**
   * A sentence for each part the report rests on that was not read well, one
   * for active rules and one for active exceptions that can't be read and gave
   * no finding, then the codes `cert_unavailable` and `cert_thumbprint_unchecked`.
   */
  notes: string[];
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
