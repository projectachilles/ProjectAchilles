// Settings service for external integration credentials (Azure / Entra ID).
// Follows the same AES-256-GCM encryption pattern as analytics/settings.ts.

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { encrypt as sharedEncrypt, decrypt as sharedDecrypt } from '../shared/encryption.js';
import type { AzureIntegrationSettings, AzureCredentials, DefenderIntegrationSettings, DefenderCredentials, CrowdStrikeIntegrationSettings, CrowdStrikeCredentials, AlertSettings, IntegrationsSettings, OrgIntegrationSettings, PreExecutionNoticeSettings } from '../../types/integrations.js';
import type { AutoResolveMode } from '../../types/defender.js';
import type { CrowdStrikeRegion, CrowdStrikeZtaStatus } from '../../types/crowdstrike.js';
import { CROWDSTRIKE_REGION_BASE_URLS, DEFAULT_CROWDSTRIKE_REGION } from '../crowdstrike/falcon-client.js';
import { safeTimezone } from '../agent/scheduleTime.js';
import { isMaskedSecret } from '../alerts/testEmailSettings.js';
import {
  RUN_READINGS_DEFAULT_DAILY_LIMIT,
  RUN_READINGS_DEFAULT_MODEL,
  RUN_READINGS_MODEL_PATTERN,
  RUN_READINGS_PROVIDER,
  validDailyLimit,
} from '../readings/config.js';
import type { RunReadingsSettings, RunReadingsSettingsMasked } from '../readings/config.js';
import type {
  SentinelOneIntegrationSettings,
  SentinelOneCredentials,
  SentinelOnePermissionMode,
  SentinelOneSettingsMasked,
  SentinelOneAutoMitigationSettings,
  SentinelOneSyncCheckpoints,
  SentinelOneSyncState,
} from '../../types/sentinelone.js';
import { normalizeSentinelOneBaseUrl } from '../sentinelone/s1-client.js';
import type {
  SophosIntegrationSettings,
  SophosCredentials,
  SophosPermissionMode,
  SophosSettingsMasked,
  SophosSyncCheckpoints,
  SophosSyncState,
  SophosDiscovery,
} from '../../types/sophos.js';
import {
  SOPHOS_DEFAULT_POLL_INTERVAL_MINUTES,
  SOPHOS_DEFAULT_DETECTION_BACKFILL_DAYS,
  SOPHOS_AUTO_RESOLVE_MODES,
  SOPHOS_DEFAULT_AUTO_RESOLVE_MODE,
} from '../sophos/defaults.js';
import type {
  CortexCredentials,
  CortexIntegrationSettings,
  CortexPermissionMode,
  CortexSettingsMasked,
  CortexSyncState,
} from '../../types/cortex.js';
import { normalizeCortexApiUrl } from '../cortex/cortex-client.js';
import {
  CORTEX_AUTO_RESOLVE_MODES,
  CORTEX_DEFAULT_AUTO_RESOLVE_MODE,
  CORTEX_DEFAULT_BACKFILL_DAYS,
  CORTEX_DEFAULT_POLL_INTERVAL_MINUTES,
} from '../cortex/defaults.js';
import { EDR_VENDOR_KEYS } from '../outcomes/vendors.js';
import {
  S1_DEFAULT_POLL_INTERVAL_MINUTES,
  S1_DEFAULT_BACKFILL_DAYS,
  S1_DEFAULT_SOURCES,
  S1_AUTO_RESOLVE_MODES,
  S1_DEFAULT_AUTO_RESOLVE_MODE,
  S1_AUTO_MITIGATION_ACTIONS,
  normalizeAutoMitigation,
} from '../sentinelone/defaults.js';

/** Alert thresholds a save may clear by sending null. */
const CLEARABLE_THRESHOLDS = [
  'defense_score_min', 'error_rate_max', 'secure_score_min',
  's1_infected_agents_max', 's1_detect_only_agents_max', 's1_outdated_agents_max',
] as const;

/** An org caller asked to change the deployment-wide (legacy) SentinelOne settings. */
/** Shared by the settings service and the route so the message never drifts. */
export const S1_TOKEN_FOR_NEW_URL = 'Enter the API token for the new console URL (the saved token is only used with the saved console)';
const DEPLOYMENT_WIDE_S1 = 'SentinelOne is configured for the whole deployment, not for this organization. Change or disconnect it from an account without an active organization.';

/** An org caller asked to change the deployment-wide (legacy) Sophos settings. */
const DEPLOYMENT_WIDE_SOPHOS = 'Sophos is configured for the whole deployment, not for this organization. Change or disconnect it from an account without an active organization.';

/** An org caller asked to change the deployment-wide (legacy) Cortex XDR settings. */
const DEPLOYMENT_WIDE_CORTEX = 'Cortex XDR is configured for the whole deployment, not for this organization. Change or disconnect it from an account without an active organization.';
/** Shared by the settings service and the route so the message never drifts. */
export const CORTEX_KEY_FOR_NEW_TENANT = 'Enter the API key for the new API URL or key ID (the saved key is only used with the saved URL and key ID)';

/** What the Cortex sync learned from the tenant; dropped when the tenant changes. */
const CORTEX_CHECKPOINT_KEYS = ['last_alert_sync', 'last_reread', 'last_long_reread', 'sync_version', 'time_field', 'alerts_api', 'synced_api_url', 'duplicate_alerts', 'duplicate_alerts_at', 'last_posture_sync'] as const;
const CORTEX_SYNC_STATE_KEYS = [...CORTEX_CHECKPOINT_KEYS, 'auto_resolve_mode', 'auto_resolve_api_url'] as const;

/** The named keys of a Cortex sync state that have a value. */
function pickCortexState(from: CortexSyncState, keys: ReadonlyArray<keyof CortexSyncState>): CortexSyncState {
  return Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));
}

/** Persisted Defender sync state (defender section, or `defender_sync` for env-var credentials). */
type DefenderSyncTimestamps = Pick<DefenderIntegrationSettings, 'last_alert_sync' | 'last_score_sync' | 'sync_version' | 'evidence_items_version'>;

const AUTO_RESOLVE_MODES: ReadonlyArray<AutoResolveMode> = ['disabled', 'dry_run', 'enabled'] as const;
const DEFAULT_AUTO_RESOLVE_MODE: AutoResolveMode = 'disabled';

const SETTINGS_DIR = path.join(os.homedir(), '.projectachilles');
const SETTINGS_FILE = path.join(SETTINGS_DIR, 'integrations.json');

const NOTICE_DEFAULTS: PreExecutionNoticeSettings = {
  enabled: false,
  recipients: [],
  lead_minutes: 5,
  max_wait_minutes: 60,
  pickup_window_minutes: 120,
  send_finished: true,
  finished_include_findings: true,
  advance_digest_enabled: false,
  digest_timezone: 'UTC',
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Fill defaults and clamp numeric fields of pre-execution notice settings. */
export function clampNoticeSettings(s: Partial<PreExecutionNoticeSettings>): PreExecutionNoticeSettings {
  const out: PreExecutionNoticeSettings = {
    enabled: s.enabled ?? NOTICE_DEFAULTS.enabled,
    recipients: Array.isArray(s.recipients) ? [...s.recipients] : [],
    lead_minutes: clampInt(s.lead_minutes, 0, 5, NOTICE_DEFAULTS.lead_minutes),
    max_wait_minutes: clampInt(s.max_wait_minutes, 15, 1440, NOTICE_DEFAULTS.max_wait_minutes),
    pickup_window_minutes: clampInt(s.pickup_window_minutes, 30, 1440, NOTICE_DEFAULTS.pickup_window_minutes),
    send_finished: s.send_finished ?? NOTICE_DEFAULTS.send_finished,
    finished_include_findings: s.finished_include_findings ?? NOTICE_DEFAULTS.finished_include_findings,
    advance_digest_enabled: s.advance_digest_enabled ?? NOTICE_DEFAULTS.advance_digest_enabled,
    digest_timezone: safeTimezone(s.digest_timezone ?? NOTICE_DEFAULTS.digest_timezone),
  };
  if (s.last_smtp_check_at !== undefined) out.last_smtp_check_at = s.last_smtp_check_at;
  if (s.last_smtp_check_ok !== undefined) out.last_smtp_check_ok = s.last_smtp_check_ok;
  if (s.last_smtp_check_message !== undefined) out.last_smtp_check_message = s.last_smtp_check_message;
  return out;
}

/**
 * `configured` on alert channels means "has everything needed to send". It is
 * derived server-side and never trusted from the client or from disk.
 * `enabled` is the separate user intent flag.
 */
function isSlackChannelConfigured(slack: AlertSettings['slack']): boolean {
  return !!slack?.webhook_url?.trim();
}

function isEmailChannelConfigured(email: AlertSettings['email']): boolean {
  return !!(
    email?.smtp_host?.trim() &&
    email.from_address?.trim() &&
    Array.isArray(email.recipients) &&
    email.recipients.length > 0
  );
}

function withDerivedConfigured(alerts: AlertSettings): AlertSettings {
  const out: AlertSettings = { ...alerts };
  if (out.slack) out.slack = { ...out.slack, configured: isSlackChannelConfigured(out.slack) };
  if (out.email) out.email = { ...out.email, configured: isEmailChannelConfigured(out.email) };
  return out;
}

/** Last successfully read notice settings per org id ('' = legacy), for an unreadable file. */
const lastGoodNoticeSettings = new Map<string, PreExecutionNoticeSettings>();

export class IntegrationsSettingsService {
  /**
   * Optional Clerk org_id for per-org settings isolation (PA-018).
   * When set, reads/writes under `orgs[orgId]` with fallback to legacy top-level.
   * When unset, uses legacy top-level (backward compatible for single-org deploys).
   */
  private orgId?: string;

  constructor(orgId?: string) {
    this.orgId = orgId;
  }

  // ---------------------------------------------------------------------------
  // Encryption (delegates to shared/encryption.ts)
  // ---------------------------------------------------------------------------

  private encrypt(text: string): string { return sharedEncrypt(text); }
  private decrypt(encryptedText: string): string { return sharedDecrypt(encryptedText); }

  /**
   * Returns org-specific settings section if orgId is set, otherwise null.
   * Falls through to legacy top-level in callers.
   */
  private getOrgSection(settings: IntegrationsSettings | null): OrgIntegrationSettings | null {
    if (!this.orgId || !settings?.orgs?.[this.orgId]) return null;
    return settings.orgs[this.orgId];
  }

  private ensureSettingsDir(): void {
    if (!fs.existsSync(SETTINGS_DIR)) {
      fs.mkdirSync(SETTINGS_DIR, { recursive: true });
    }
  }

  // ---------------------------------------------------------------------------
  // Environment variable override
  // ---------------------------------------------------------------------------

  private getEnvAzureSettings(): AzureIntegrationSettings | null {
    const tenantId = process.env.AZURE_TENANT_ID;
    const clientId = process.env.AZURE_CLIENT_ID;
    if (!tenantId || !clientId) return null;

    const certThumbprint = process.env.AZURE_CERT_THUMBPRINT;
    const privateKeyPem = process.env.AZURE_PRIVATE_KEY_PEM;
    const clientSecret = process.env.AZURE_CLIENT_SECRET;

    if (certThumbprint && privateKeyPem) {
      return {
        tenant_id: tenantId,
        client_id: clientId,
        client_secret: '',
        auth_method: 'certificate',
        cert_thumbprint: certThumbprint,
        private_key_pem: privateKeyPem,
        configured: true,
        label: process.env.AZURE_TENANT_LABEL || undefined,
      };
    }

    if (!clientSecret) return null;
    return {
      tenant_id: tenantId,
      client_id: clientId,
      client_secret: clientSecret,
      auth_method: 'client_secret',
      configured: true,
      label: process.env.AZURE_TENANT_LABEL || undefined,
    };
  }

  /** Check if Azure credentials are provided via environment variables. */
  isEnvConfigured(): boolean {
    return this.getEnvAzureSettings() !== null;
  }

  // ---------------------------------------------------------------------------
  // File-based settings
  // ---------------------------------------------------------------------------

  private getFileSettings(): IntegrationsSettings | null {
    this.ensureSettingsDir();

    if (!fs.existsSync(SETTINGS_FILE)) return null;

    try {
      const data = fs.readFileSync(SETTINGS_FILE, 'utf8');
      const settings = JSON.parse(data) as IntegrationsSettings;

      // Decrypt sensitive Azure fields
      if (settings.azure) {
        if (settings.azure.tenant_id?.startsWith('enc:')) {
          settings.azure.tenant_id = this.decrypt(settings.azure.tenant_id.slice(4));
        }
        if (settings.azure.client_id?.startsWith('enc:')) {
          settings.azure.client_id = this.decrypt(settings.azure.client_id.slice(4));
        }
        if (settings.azure.client_secret?.startsWith('enc:')) {
          settings.azure.client_secret = this.decrypt(settings.azure.client_secret.slice(4));
        }
        if (settings.azure.cert_thumbprint?.startsWith('enc:')) {
          settings.azure.cert_thumbprint = this.decrypt(settings.azure.cert_thumbprint.slice(4));
        }
        if (settings.azure.private_key_pem?.startsWith('enc:')) {
          settings.azure.private_key_pem = this.decrypt(settings.azure.private_key_pem.slice(4));
        }
      }

      // Decrypt sensitive Defender fields
      if (settings.defender) {
        if (settings.defender.tenant_id?.startsWith('enc:')) {
          settings.defender.tenant_id = this.decrypt(settings.defender.tenant_id.slice(4));
        }
        if (settings.defender.client_id?.startsWith('enc:')) {
          settings.defender.client_id = this.decrypt(settings.defender.client_id.slice(4));
        }
        if (settings.defender.client_secret?.startsWith('enc:')) {
          settings.defender.client_secret = this.decrypt(settings.defender.client_secret.slice(4));
        }
        if (settings.defender.cert_thumbprint?.startsWith('enc:')) {
          settings.defender.cert_thumbprint = this.decrypt(settings.defender.cert_thumbprint.slice(4));
        }
        if (settings.defender.private_key_pem?.startsWith('enc:')) {
          settings.defender.private_key_pem = this.decrypt(settings.defender.private_key_pem.slice(4));
        }
      }

      // Decrypt sensitive Alert channel fields (top-level or per-org).
      const decryptAlerts = (alerts: AlertSettings | undefined) => {
        if (!alerts) return;
        if (alerts.slack?.webhook_url?.startsWith('enc:')) {
          alerts.slack.webhook_url = this.decrypt(alerts.slack.webhook_url.slice(4));
        }
        if (alerts.email?.smtp_user?.startsWith('enc:')) {
          alerts.email.smtp_user = this.decrypt(alerts.email.smtp_user.slice(4));
        }
        if (alerts.email?.smtp_pass?.startsWith('enc:')) {
          alerts.email.smtp_pass = this.decrypt(alerts.email.smtp_pass.slice(4));
        }
      };
      decryptAlerts(settings.alerts);

      // Decrypt a single CrowdStrike section in place (top-level or per-org).
      const decryptCrowdStrike = (cs: CrowdStrikeIntegrationSettings | undefined) => {
        if (!cs) return;
        if (cs.client_id?.startsWith('enc:')) {
          cs.client_id = this.decrypt(cs.client_id.slice(4));
        }
        if (cs.client_secret?.startsWith('enc:')) {
          cs.client_secret = this.decrypt(cs.client_secret.slice(4));
        }
      };

      decryptCrowdStrike(settings.crowdstrike);

      // Decrypt a single SentinelOne section in place (top-level or per-org).
      const decryptSentinelOne = (s1: SentinelOneIntegrationSettings | undefined) => {
        if (s1?.api_token?.startsWith('enc:')) {
          s1.api_token = this.decrypt(s1.api_token.slice(4));
        }
      };
      decryptSentinelOne(settings.sentinelone);

      // Same for Sophos (client_secret only; client_id is an identifier, stored in clear).
      const decryptSophos = (sx: SophosIntegrationSettings | undefined) => {
        if (sx?.client_secret?.startsWith('enc:')) {
          sx.client_secret = this.decrypt(sx.client_secret.slice(4));
        }
      };
      decryptSophos(settings.sophos);

      // Same for Cortex XDR (api_key only; the URL and key ID are identifiers, stored in clear).
      const decryptCortex = (cx: CortexIntegrationSettings | undefined) => {
        if (cx?.api_key?.startsWith('enc:')) {
          cx.api_key = this.decrypt(cx.api_key.slice(4));
        }
      };
      decryptCortex(settings.cortex);

      // Run readings: the provider key only. Deployment-wide, so no org copy.
      if (settings.run_readings?.api_key?.startsWith('enc:')) {
        settings.run_readings.api_key = this.decrypt(settings.run_readings.api_key.slice(4));
      }

      // Per-org sections are decrypted too (the Defender/Azure org sections
      // predate this and are only decrypted at top level — decrypting here
      // keeps the CrowdStrike per-org round-trip correct).
      for (const org of Object.values(settings.orgs ?? {})) {
        decryptCrowdStrike(org.crowdstrike);
        decryptSentinelOne(org.sentinelone);
        decryptSophos(org.sophos);
        decryptCortex(org.cortex);
        // Org alert sections are written encrypted by saveAlertSettings; without
        // this, org-scoped SMTP/Slack would be used with ciphertext credentials
        // and re-encrypted on the next partial save.
        decryptAlerts(org.alerts);
      }

      return settings;
    } catch (error) {
      console.error('Error loading integrations settings:', error);
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Returns decrypted Azure settings. Org-specific > legacy file > env vars. */
  getAzureSettings(): AzureIntegrationSettings | null {
    const fileSettings = this.getFileSettings();

    // PA-018: Check org-specific settings first
    const orgSection = this.getOrgSection(fileSettings);
    if (orgSection?.azure?.configured) {
      return orgSection.azure;
    }

    // Fall back to legacy top-level
    if (fileSettings?.azure?.configured) {
      return fileSettings.azure;
    }

    return this.getEnvAzureSettings();
  }

  /** Save Azure credentials (encrypts sensitive fields). Supports partial update. */
  saveAzureSettings(settings: Partial<AzureIntegrationSettings>): void {
    this.ensureSettingsDir();

    const existing = this.getRawFileSettingsForWrite();

    // Resolve current values (from org section or legacy)
    const decrypted = this.getFileSettings() ?? {};
    const orgSection = this.getOrgSection(decrypted);
    const current = orgSection?.azure ?? decrypted.azure ?? {
      tenant_id: '',
      client_id: '',
      client_secret: '',
      configured: false,
    };

    const merged: AzureIntegrationSettings = {
      tenant_id: settings.tenant_id || current.tenant_id,
      client_id: settings.client_id || current.client_id,
      client_secret: settings.client_secret || current.client_secret,
      configured: true,
      auth_method: settings.auth_method !== undefined ? settings.auth_method : current.auth_method,
      cert_thumbprint: settings.cert_thumbprint !== undefined ? settings.cert_thumbprint : current.cert_thumbprint,
      private_key_pem: settings.private_key_pem !== undefined ? settings.private_key_pem : current.private_key_pem,
      label: settings.label !== undefined ? settings.label : current.label,
    };

    const encryptedAzure: Record<string, unknown> = {
      ...merged,
      tenant_id: 'enc:' + this.encrypt(merged.tenant_id),
      client_id: 'enc:' + this.encrypt(merged.client_id),
      client_secret: 'enc:' + this.encrypt(merged.client_secret),
    };
    if (merged.cert_thumbprint) {
      encryptedAzure.cert_thumbprint = 'enc:' + this.encrypt(merged.cert_thumbprint);
    }
    if (merged.private_key_pem) {
      encryptedAzure.private_key_pem = 'enc:' + this.encrypt(merged.private_key_pem);
    }
    const encrypted = encryptedAzure as unknown as AzureIntegrationSettings;

    // PA-018: Write to org section when orgId is set
    if (this.orgId) {
      existing.orgs ??= {};
      existing.orgs[this.orgId] ??= {};
      existing.orgs[this.orgId].azure = encrypted;
    } else {
      existing.azure = encrypted;
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Check if Azure integration is configured (file or env). */
  isAzureConfigured(): boolean {
    const settings = this.getAzureSettings();
    if (!settings?.configured) return false;
    if (!settings.tenant_id || !settings.client_id) return false;
    const authMethod = settings.auth_method ?? 'client_secret';
    if (authMethod === 'certificate') {
      return !!(settings.cert_thumbprint && settings.private_key_pem);
    }
    return !!settings.client_secret;
  }

  /** Returns raw decrypted credentials for injection into task payloads. */
  getAzureCredentials(): AzureCredentials | null {
    const settings = this.getAzureSettings();
    if (!settings?.configured) return null;
    if (!settings.tenant_id || !settings.client_id) return null;

    const authMethod = settings.auth_method ?? 'client_secret';
    if (authMethod === 'certificate') {
      if (!settings.cert_thumbprint || !settings.private_key_pem) return null;
      return {
        authMethod: 'certificate',
        tenant_id: settings.tenant_id,
        client_id: settings.client_id,
        cert_thumbprint: settings.cert_thumbprint,
        private_key_pem: settings.private_key_pem,
      };
    }

    if (!settings.client_secret) return null;
    return {
      authMethod: 'client_secret',
      tenant_id: settings.tenant_id,
      client_id: settings.client_id,
      client_secret: settings.client_secret,
    };
  }

  // ---------------------------------------------------------------------------
  // Microsoft Defender (Graph Security API)
  // ---------------------------------------------------------------------------

  private getEnvDefenderSettings(): DefenderIntegrationSettings | null {
    const tenantId = process.env.DEFENDER_TENANT_ID;
    const clientId = process.env.DEFENDER_CLIENT_ID;

    if (!tenantId || !clientId) return null;

    const certThumbprint = process.env.DEFENDER_CERT_THUMBPRINT;
    const privateKeyPem = process.env.DEFENDER_PRIVATE_KEY_PEM;
    const clientSecret = process.env.DEFENDER_CLIENT_SECRET;

    // Certificate auth takes precedence when both cert env vars are present
    if (certThumbprint && privateKeyPem) {
      return {
        tenant_id: tenantId,
        client_id: clientId,
        client_secret: '',
        auth_method: 'certificate',
        cert_thumbprint: certThumbprint,
        private_key_pem: privateKeyPem,
        configured: true,
        label: process.env.DEFENDER_TENANT_LABEL || undefined,
      };
    }

    if (!clientSecret) return null;

    return {
      tenant_id: tenantId,
      client_id: clientId,
      client_secret: clientSecret,
      auth_method: 'client_secret',
      configured: true,
      label: process.env.DEFENDER_TENANT_LABEL || undefined,
    };
  }

  /** Check if Defender credentials are provided via environment variables. */
  isEnvDefenderConfigured(): boolean {
    return this.getEnvDefenderSettings() !== null;
  }

  /** Returns decrypted Defender settings. Org-specific > legacy file > env vars. */
  getDefenderSettings(): DefenderIntegrationSettings | null {
    const fileSettings = this.getFileSettings();

    const orgSection = this.getOrgSection(fileSettings);
    if (orgSection?.defender?.configured) {
      return orgSection.defender;
    }

    if (fileSettings?.defender?.configured) {
      return fileSettings.defender;
    }

    return this.getEnvDefenderSettings();
  }

  /** Save Defender credentials (encrypts sensitive fields). Supports partial update. */
  saveDefenderSettings(settings: Partial<DefenderIntegrationSettings>): void {
    this.ensureSettingsDir();

    const existing = this.getRawFileSettingsForWrite();
    const decrypted = this.getFileSettings() ?? {};
    const orgSection = this.getOrgSection(decrypted);
    const current = orgSection?.defender ?? decrypted.defender ?? {
      tenant_id: '',
      client_id: '',
      client_secret: '',
      configured: false,
    };

    const merged: DefenderIntegrationSettings = {
      tenant_id: settings.tenant_id || current.tenant_id,
      client_id: settings.client_id || current.client_id,
      client_secret: settings.client_secret || current.client_secret,
      configured: true,
      auth_method: settings.auth_method !== undefined ? settings.auth_method : current.auth_method,
      cert_thumbprint: settings.cert_thumbprint !== undefined ? settings.cert_thumbprint : current.cert_thumbprint,
      private_key_pem: settings.private_key_pem !== undefined ? settings.private_key_pem : current.private_key_pem,
      label: settings.label !== undefined ? settings.label : current.label,
      last_alert_sync: settings.last_alert_sync !== undefined ? settings.last_alert_sync : current.last_alert_sync,
      last_score_sync: settings.last_score_sync !== undefined ? settings.last_score_sync : current.last_score_sync,
      sync_version: settings.sync_version !== undefined ? settings.sync_version : current.sync_version,
      evidence_items_version: settings.evidence_items_version !== undefined ? settings.evidence_items_version : current.evidence_items_version,
      auto_resolve_mode: settings.auto_resolve_mode !== undefined ? settings.auto_resolve_mode : current.auto_resolve_mode,
    };

    const encrypted: Record<string, unknown> = {
      ...merged,
      tenant_id: 'enc:' + this.encrypt(merged.tenant_id),
      client_id: 'enc:' + this.encrypt(merged.client_id),
      client_secret: 'enc:' + this.encrypt(merged.client_secret),
    };
    if (merged.cert_thumbprint) {
      encrypted.cert_thumbprint = 'enc:' + this.encrypt(merged.cert_thumbprint);
    }
    if (merged.private_key_pem) {
      encrypted.private_key_pem = 'enc:' + this.encrypt(merged.private_key_pem);
    }

    const encryptedSettings = encrypted as unknown as DefenderIntegrationSettings;

    if (this.orgId) {
      existing.orgs ??= {};
      existing.orgs[this.orgId] ??= {};
      existing.orgs[this.orgId].defender = encryptedSettings;
    } else {
      existing.defender = encryptedSettings;
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /**
   * Read persisted Defender sync timestamps from either the defender settings
   * section (file-based credentials) or the standalone defender_sync key (env var credentials).
   */
  getDefenderSyncTimestamps(): DefenderSyncTimestamps {
    // Check file-based defender settings first
    const settings = this.getDefenderSettings() as Record<string, any> | null;
    if (settings?.last_alert_sync || settings?.last_score_sync) {
      return {
        last_alert_sync: settings.last_alert_sync,
        last_score_sync: settings.last_score_sync,
        sync_version: settings.sync_version,
        evidence_items_version: settings.evidence_items_version,
      };
    }
    // Fallback: standalone key (used when credentials come from env vars)
    const raw = this.getRawFileSettings() as Record<string, any> | null;
    const syncSection = raw?.defender_sync;
    if (syncSection) {
      return {
        last_alert_sync: syncSection.last_alert_sync,
        last_score_sync: syncSection.last_score_sync,
        sync_version: syncSection.sync_version,
        evidence_items_version: syncSection.evidence_items_version,
      };
    }
    return {};
  }

  /**
   * Save only Defender sync timestamps without touching credentials.
   * Writes directly to the raw file to avoid the read-decrypt-merge-encrypt
   * cycle that would clobber env-var-based credentials with empty file entries.
   */
  saveDefenderSyncTimestamps(timestamps: DefenderSyncTimestamps): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();

    // Write timestamps into the correct section (org-specific or top-level)
    // but ONLY if that section already exists — never create a defender entry
    // just for timestamps, as that would shadow env var credentials.
    if (this.orgId && existing.orgs?.[this.orgId]?.defender) {
      const orgDefender = existing.orgs![this.orgId]!.defender!;
      if (timestamps.last_alert_sync !== undefined) orgDefender.last_alert_sync = timestamps.last_alert_sync;
      if (timestamps.last_score_sync !== undefined) orgDefender.last_score_sync = timestamps.last_score_sync;
      if (timestamps.sync_version !== undefined) orgDefender.sync_version = timestamps.sync_version;
      if (timestamps.evidence_items_version !== undefined) orgDefender.evidence_items_version = timestamps.evidence_items_version;
    } else if (existing.defender) {
      if (timestamps.last_alert_sync !== undefined) existing.defender.last_alert_sync = timestamps.last_alert_sync;
      if (timestamps.last_score_sync !== undefined) existing.defender.last_score_sync = timestamps.last_score_sync;
      if (timestamps.sync_version !== undefined) existing.defender.sync_version = timestamps.sync_version;
      if (timestamps.evidence_items_version !== undefined) existing.defender.evidence_items_version = timestamps.evidence_items_version;
    } else {
      // No existing defender section in file — credentials come from env vars.
      // Store timestamps in a lightweight top-level key that won't shadow env vars.
      (existing as any).defender_sync = {
        ...(existing as any).defender_sync,
        ...timestamps,
      };
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Check if Defender integration is configured (file or env). */
  isDefenderConfigured(): boolean {
    const settings = this.getDefenderSettings();
    if (!settings?.configured) return false;
    if (!settings.tenant_id || !settings.client_id) return false;
    const authMethod = settings.auth_method ?? 'client_secret';
    if (authMethod === 'certificate') {
      return !!(settings.cert_thumbprint && settings.private_key_pem);
    }
    return !!settings.client_secret;
  }

  /** Read raw (still-encrypted) JSON without decrypting any fields. */
  private getRawFileSettings(): IntegrationsSettings | null {
    if (!fs.existsSync(SETTINGS_FILE)) return null;
    try {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    } catch { return null; }
  }

  /**
   * Raw JSON as the base of a read-modify-write. A missing file is an empty
   * object, but a file that exists and cannot be parsed throws: writing `{}`
   * plus one section over it would silently drop every other integration's
   * settings (and the pre-execution notice gate).
   */
  private getRawFileSettingsForWrite(): IntegrationsSettings {
    if (!fs.existsSync(SETTINGS_FILE)) return {};
    const data = fs.readFileSync(SETTINGS_FILE, 'utf8');
    try {
      return JSON.parse(data) as IntegrationsSettings;
    } catch {
      throw new Error(`Refusing to overwrite ${SETTINGS_FILE}: the file exists but is not valid JSON. Fix or remove it, then retry.`);
    }
  }

  /** Remove Defender integration credentials from settings file. */
  deleteDefenderSettings(): void {
    const raw = this.getRawFileSettings();
    if (!raw) return;
    if (this.orgId && raw.orgs?.[this.orgId]) {
      delete raw.orgs[this.orgId].defender;
    } else if (raw.defender) {
      delete raw.defender;
    } else {
      return;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  /** Remove Azure integration credentials from settings file. */
  deleteAzureSettings(): void {
    const raw = this.getRawFileSettings();
    if (!raw) return;
    if (this.orgId && raw.orgs?.[this.orgId]) {
      delete raw.orgs[this.orgId].azure;
    } else if (raw.azure) {
      delete raw.azure;
    } else {
      return;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  /** Returns decrypted Defender credentials as a discriminated union by auth method. */
  getDefenderCredentials(): DefenderCredentials | null {
    const settings = this.getDefenderSettings();
    if (!settings?.configured) return null;
    if (!settings.tenant_id || !settings.client_id) return null;

    const authMethod = settings.auth_method ?? 'client_secret';
    if (authMethod === 'certificate') {
      if (!settings.cert_thumbprint || !settings.private_key_pem) return null;
      return {
        authMethod: 'certificate',
        tenant_id: settings.tenant_id,
        client_id: settings.client_id,
        cert_thumbprint: settings.cert_thumbprint,
        private_key_pem: settings.private_key_pem,
      };
    }

    if (!settings.client_secret) return null;
    return {
      authMethod: 'client_secret',
      tenant_id: settings.tenant_id,
      client_id: settings.client_id,
      client_secret: settings.client_secret,
    };
  }

  // ---------------------------------------------------------------------------
  // Defender Auto-Resolve mode
  // ---------------------------------------------------------------------------

  /**
   * Read the current auto-resolve mode for the Defender integration.
   * Defaults to 'disabled' when the field is missing or the integration is
   * not yet configured — the auto-resolve pillar is opt-in.
   */
  getAutoResolveMode(): AutoResolveMode {
    const settings = this.getDefenderSettings();
    const mode = settings?.auto_resolve_mode;
    if (mode && AUTO_RESOLVE_MODES.includes(mode)) return mode;
    return DEFAULT_AUTO_RESOLVE_MODE;
  }

  /**
   * Persist a new auto-resolve mode without touching any other Defender
   * credentials. Throws if the mode string is not one of the valid values.
   * Does nothing (and throws) if Defender is not yet configured — we never
   * want to create a defender settings entry with empty credentials just to
   * hold a mode, since that would shadow env var credentials.
   */
  setAutoResolveMode(mode: AutoResolveMode): void {
    if (!AUTO_RESOLVE_MODES.includes(mode)) {
      throw new Error(`Invalid auto_resolve_mode: ${mode}. Must be one of: ${AUTO_RESOLVE_MODES.join(', ')}`);
    }

    const current = this.getDefenderSettings();
    if (!current?.configured) {
      throw new Error('Cannot set auto_resolve_mode: Defender integration is not configured');
    }

    // Partial update preserves credentials (encrypted) and existing sync timestamps.
    this.saveDefenderSettings({ auto_resolve_mode: mode });
  }

  // ---------------------------------------------------------------------------
  // CrowdStrike Falcon
  // ---------------------------------------------------------------------------

  /**
   * Read and validate CROWDSTRIKE_REGION from the environment. An invalid
   * value is IGNORED with a clear warning (falls back to the us-1 default) —
   * the region feeds the constant region map in falcon-client.ts, and a
   * garbage value must never influence a fetch target.
   */
  private getEnvCrowdStrikeRegion(): CrowdStrikeRegion | undefined {
    const region = process.env.CROWDSTRIKE_REGION;
    if (!region) return undefined;
    if (region in CROWDSTRIKE_REGION_BASE_URLS) return region as CrowdStrikeRegion;
    console.warn(
      `[integrations] Ignoring invalid CROWDSTRIKE_REGION='${region}' — must be one of: ${Object.keys(CROWDSTRIKE_REGION_BASE_URLS).join(', ')}. Falling back to '${DEFAULT_CROWDSTRIKE_REGION}'.`,
    );
    return undefined;
  }

  private getEnvCrowdStrikeSettings(): CrowdStrikeIntegrationSettings | null {
    const clientId = process.env.CROWDSTRIKE_CLIENT_ID;
    const clientSecret = process.env.CROWDSTRIKE_CLIENT_SECRET;

    if (!clientId || !clientSecret) return null;

    return {
      region: this.getEnvCrowdStrikeRegion(),
      client_id: clientId,
      client_secret: clientSecret,
      configured: true,
      label: process.env.CROWDSTRIKE_LABEL || undefined,
    };
  }

  /** Check if CrowdStrike credentials are provided via environment variables. */
  isEnvCrowdStrikeConfigured(): boolean {
    return this.getEnvCrowdStrikeSettings() !== null;
  }

  /** Returns decrypted CrowdStrike settings. Org-specific > legacy file > env vars. */
  getCrowdStrikeSettings(): CrowdStrikeIntegrationSettings | null {
    const fileSettings = this.getFileSettings();

    const orgSection = this.getOrgSection(fileSettings);
    if (orgSection?.crowdstrike?.configured) {
      return orgSection.crowdstrike;
    }

    if (fileSettings?.crowdstrike?.configured) {
      return fileSettings.crowdstrike;
    }

    return this.getEnvCrowdStrikeSettings();
  }

  /** Save CrowdStrike credentials (encrypts sensitive fields). Supports partial update. */
  saveCrowdStrikeSettings(settings: Partial<CrowdStrikeIntegrationSettings>): void {
    this.ensureSettingsDir();

    const existing = this.getRawFileSettingsForWrite();
    const decrypted = this.getFileSettings() ?? {};
    const orgSection = this.getOrgSection(decrypted);
    const current = orgSection?.crowdstrike ?? decrypted.crowdstrike ?? {
      client_id: '',
      client_secret: '',
      configured: false,
    };

    const merged: CrowdStrikeIntegrationSettings = {
      // Region only — the API base URL is derived from the constant region
      // map at use time, never stored.
      region: settings.region !== undefined ? settings.region : (current.region ?? DEFAULT_CROWDSTRIKE_REGION),
      client_id: settings.client_id || current.client_id,
      client_secret: settings.client_secret || current.client_secret,
      configured: true,
      label: settings.label !== undefined ? settings.label : current.label,
      last_alert_sync: settings.last_alert_sync !== undefined ? settings.last_alert_sync : current.last_alert_sync,
      last_zta_sync: settings.last_zta_sync !== undefined ? settings.last_zta_sync : current.last_zta_sync,
      zta_status: settings.zta_status !== undefined ? settings.zta_status : current.zta_status,
      auto_resolve_mode: settings.auto_resolve_mode !== undefined ? settings.auto_resolve_mode : current.auto_resolve_mode,
    };

    const encrypted = {
      ...merged,
      client_id: 'enc:' + this.encrypt(merged.client_id),
      client_secret: 'enc:' + this.encrypt(merged.client_secret),
    } as unknown as CrowdStrikeIntegrationSettings;

    if (this.orgId) {
      existing.orgs ??= {};
      existing.orgs[this.orgId] ??= {};
      existing.orgs[this.orgId].crowdstrike = encrypted;
    } else {
      existing.crowdstrike = encrypted;
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Check if CrowdStrike integration is configured (file or env). */
  isCrowdStrikeConfigured(): boolean {
    const settings = this.getCrowdStrikeSettings();
    if (!settings?.configured) return false;
    if (!settings.client_id) return false;
    return !!settings.client_secret;
  }

  /** Returns raw decrypted credentials for the Falcon OAuth2 client (region only — the client resolves the base URL from its constant map). */
  getCrowdStrikeCredentials(): CrowdStrikeCredentials | null {
    const settings = this.getCrowdStrikeSettings();
    if (!settings?.configured) return null;
    if (!settings.client_id || !settings.client_secret) return null;
    return {
      region: settings.region ?? DEFAULT_CROWDSTRIKE_REGION,
      client_id: settings.client_id,
      client_secret: settings.client_secret,
    };
  }

  /**
   * Masked view of the CrowdStrike settings for API responses: never exposes
   * client_secret, only whether it is set. Client IDs and labels are
   * non-secret identifiers and are shown in full. `base_url` is DERIVED from
   * the constant region map for display — never a stored string.
   */
  getCrowdStrikeSettingsMasked(): {
    configured: boolean;
    base_url?: string;
    region?: CrowdStrikeRegion;
    client_id?: string;
    label?: string;
    client_secret_set?: boolean;
    zta_status?: CrowdStrikeZtaStatus;
    auto_resolve_mode?: AutoResolveMode;
    env_configured: boolean;
  } {
    const settings = this.getCrowdStrikeSettings();
    const envConfigured = this.isEnvCrowdStrikeConfigured();

    if (!settings?.configured) {
      return { configured: false, env_configured: envConfigured };
    }

    const region = settings.region ?? DEFAULT_CROWDSTRIKE_REGION;
    return {
      configured: true,
      base_url: CROWDSTRIKE_REGION_BASE_URLS[region],
      region,
      client_id: settings.client_id,
      label: settings.label,
      client_secret_set: !!settings.client_secret,
      zta_status: settings.zta_status,
      auto_resolve_mode: settings.auto_resolve_mode,
      env_configured: envConfigured,
    };
  }

  /**
   * Remove CrowdStrike integration credentials from the settings file.
   * Refuses when credentials come from environment variables — deleting the
   * file section would leave the env vars active, so the operator must
   * remove the env vars to disconnect.
   */
  deleteCrowdStrikeSettings(): void {
    if (this.isEnvCrowdStrikeConfigured()) {
      throw new Error(
        'Cannot disconnect: CrowdStrike credentials are set via environment variables (CROWDSTRIKE_REGION, CROWDSTRIKE_CLIENT_ID, CROWDSTRIKE_CLIENT_SECRET). Remove these env vars to disconnect.',
      );
    }

    const raw = this.getRawFileSettings();
    if (!raw) return;
    if (this.orgId && raw.orgs?.[this.orgId]) {
      delete raw.orgs[this.orgId].crowdstrike;
    } else if (raw.crowdstrike) {
      delete raw.crowdstrike;
    } else {
      return;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  /**
   * Read persisted CrowdStrike sync timestamps from either the crowdstrike
   * settings section (file-based credentials) or the standalone
   * crowdstrike_sync key (env var credentials).
   */
  getCrowdStrikeSyncTimestamps(): { last_alert_sync?: string; last_zta_sync?: string; zta_status?: CrowdStrikeZtaStatus; sync_version?: number } {
    // Check file-based crowdstrike settings first
    const settings = this.getCrowdStrikeSettings();
    if (settings?.last_alert_sync || settings?.last_zta_sync) {
      return {
        last_alert_sync: settings.last_alert_sync,
        last_zta_sync: settings.last_zta_sync,
        zta_status: settings.zta_status,
        sync_version: settings.sync_version,
      };
    }
    // Fallback: standalone key (used when credentials come from env vars)
    const raw = this.getRawFileSettings() as Record<string, any> | null;
    const syncSection = raw?.crowdstrike_sync;
    if (syncSection) {
      return {
        last_alert_sync: syncSection.last_alert_sync,
        last_zta_sync: syncSection.last_zta_sync,
        zta_status: syncSection.zta_status,
        sync_version: syncSection.sync_version,
      };
    }
    return {};
  }

  /**
   * Save only CrowdStrike sync timestamps without touching credentials.
   * Writes directly to the raw file to avoid the read-decrypt-merge-encrypt
   * cycle that would clobber env-var-based credentials with empty file entries.
   */
  saveCrowdStrikeSyncTimestamps(timestamps: { last_alert_sync?: string; last_zta_sync?: string; zta_status?: CrowdStrikeZtaStatus; sync_version?: number }): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();

    // Write timestamps into the correct section (org-specific or top-level)
    // but ONLY if that section already exists — never create a crowdstrike
    // entry just for timestamps, as that would shadow env var credentials.
    // sync_version is persisted in the section too, as for Defender.
    if (this.orgId && existing.orgs?.[this.orgId]?.crowdstrike) {
      const orgCrowdStrike = existing.orgs![this.orgId]!.crowdstrike!;
      if (timestamps.last_alert_sync !== undefined) orgCrowdStrike.last_alert_sync = timestamps.last_alert_sync;
      if (timestamps.last_zta_sync !== undefined) orgCrowdStrike.last_zta_sync = timestamps.last_zta_sync;
      if (timestamps.zta_status !== undefined) orgCrowdStrike.zta_status = timestamps.zta_status;
      if (timestamps.sync_version !== undefined) orgCrowdStrike.sync_version = timestamps.sync_version;
    } else if (existing.crowdstrike) {
      if (timestamps.last_alert_sync !== undefined) existing.crowdstrike.last_alert_sync = timestamps.last_alert_sync;
      if (timestamps.last_zta_sync !== undefined) existing.crowdstrike.last_zta_sync = timestamps.last_zta_sync;
      if (timestamps.zta_status !== undefined) existing.crowdstrike.zta_status = timestamps.zta_status;
      if (timestamps.sync_version !== undefined) existing.crowdstrike.sync_version = timestamps.sync_version;
    } else {
      // No existing crowdstrike section in file — credentials come from env vars.
      // Store timestamps in a lightweight top-level key that won't shadow env vars.
      (existing as any).crowdstrike_sync = {
        ...(existing as any).crowdstrike_sync,
        ...timestamps,
      };
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  // ---------------------------------------------------------------------------
  // CrowdStrike Auto-Resolve mode
  // ---------------------------------------------------------------------------

  /**
   * Read the current auto-resolve mode for the CrowdStrike integration.
   * Defaults to 'disabled' when the field is missing or the integration is
   * not yet configured — the auto-resolve pillar is opt-in.
   */
  getCrowdStrikeAutoResolveMode(): AutoResolveMode {
    const settings = this.getCrowdStrikeSettings();
    const mode = settings?.auto_resolve_mode;
    if (mode && AUTO_RESOLVE_MODES.includes(mode)) return mode;
    return DEFAULT_AUTO_RESOLVE_MODE;
  }

  /**
   * Persist a new auto-resolve mode without touching any other CrowdStrike
   * credentials. Throws if the mode string is not one of the valid values.
   * Does nothing (and throws) if CrowdStrike is not yet configured — we never
   * want to create a crowdstrike settings entry with empty credentials just to
   * hold a mode, since that would shadow env var credentials.
   */
  setCrowdStrikeAutoResolveMode(mode: AutoResolveMode): void {
    if (!AUTO_RESOLVE_MODES.includes(mode)) {
      throw new Error(`Invalid auto_resolve_mode: ${mode}. Must be one of: ${AUTO_RESOLVE_MODES.join(', ')}`);
    }

    const current = this.getCrowdStrikeSettings();
    if (!current?.configured) {
      throw new Error('Cannot set auto_resolve_mode: CrowdStrike integration is not configured');
    }

    // Partial update preserves credentials (encrypted) and existing sync timestamps.
    this.saveCrowdStrikeSettings({ auto_resolve_mode: mode });
  }

  // ---------------------------------------------------------------------------
  // SentinelOne Singularity
  // ---------------------------------------------------------------------------

  private getEnvSentinelOneSettings(): SentinelOneIntegrationSettings | null {
    const baseUrl = process.env.SENTINELONE_BASE_URL;
    const token = process.env.SENTINELONE_API_TOKEN;
    if (!baseUrl || !token) return null;
    let normalized: string;
    try {
      normalized = normalizeSentinelOneBaseUrl(baseUrl);
    } catch (err) {
      console.warn(`[integrations] Ignoring invalid SENTINELONE_BASE_URL: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    return {
      base_url: normalized,
      api_token: token,
      configured: true,
      label: process.env.SENTINELONE_LABEL || undefined,
      permission_mode: process.env.SENTINELONE_PERMISSION_MODE === 'response' ? 'response' : 'read_only',
    };
  }

  /** Check if SentinelOne credentials are provided via environment variables. */
  isEnvSentinelOneConfigured(): boolean {
    return this.getEnvSentinelOneSettings() !== null;
  }

  /** Returns decrypted SentinelOne settings. Org-specific > legacy file > env vars. */
  getSentinelOneSettings(): SentinelOneIntegrationSettings | null {
    const fileSettings = this.getFileSettings();

    const orgSection = this.getOrgSection(fileSettings);
    if (orgSection?.sentinelone?.configured) {
      return orgSection.sentinelone;
    }

    if (fileSettings?.sentinelone?.configured) {
      return fileSettings.sentinelone;
    }

    const env = this.getEnvSentinelOneSettings();
    // Env-var credentials keep their non-secret toggles in the standalone key.
    if (env && fileSettings?.sentinelone_sync) {
      const { auto_resolve_mode, auto_mitigation } = fileSettings.sentinelone_sync;
      return { ...env, auto_resolve_mode, auto_mitigation };
    }
    return env;
  }

  /**
   * Save SentinelOne settings (encrypts the API token). Supports partial
   * update; the token is only replaced when a new one is given. With an org
   * id, only that org's own section is used as the base, so a partial save
   * never copies the legacy credentials into an org.
   */
  saveSentinelOneSettings(update: Partial<SentinelOneIntegrationSettings>): void {
    this.ensureSettingsDir();

    const existing = this.getRawFileSettingsForWrite();
    const decrypted = this.getFileSettings() ?? {};
    const current = this.orgId ? this.getOrgSection(decrypted)?.sentinelone : decrypted.sentinelone;

    const baseUrl = update.base_url ? normalizeSentinelOneBaseUrl(update.base_url) : current?.base_url;
    // The stored token belongs to the stored console: never send it to another one.
    if (baseUrl && current?.base_url && baseUrl !== current.base_url && !update.api_token) {
      throw new Error(S1_TOKEN_FOR_NEW_URL);
    }
    const token = update.api_token || current?.api_token;
    if (!baseUrl || !token) {
      throw new Error(this.orgId && !current && decrypted.sentinelone ? DEPLOYMENT_WIDE_S1 : 'base_url and api_token are required for initial setup');
    }

    // A changed console or scope invalidates the incremental checkpoints.
    const scopeChanged = (update.base_url && baseUrl !== current?.base_url)
      || (update.scope !== undefined && JSON.stringify(update.scope) !== JSON.stringify(current?.scope));

    const permissionMode = update.permission_mode ?? current?.permission_mode ?? 'read_only';
    // Automatic mitigation only exists in Response mode: downgrading the
    // integration to read-only switches it off (fail closed).
    const currentMitigation = normalizeAutoMitigation(current?.auto_mitigation);
    const autoMitigation = permissionMode === 'response' ? currentMitigation : { ...currentMitigation, mode: 'disabled' as const };
    // Same for auto-resolve 'enabled' (it writes incident status); dry_run is
    // read-only and survives the downgrade.
    const currentResolve = current?.auto_resolve_mode ?? S1_DEFAULT_AUTO_RESOLVE_MODE;
    const autoResolveMode = permissionMode !== 'response' && currentResolve === 'enabled' ? 'disabled' : currentResolve;

    const merged: SentinelOneIntegrationSettings = {
      base_url: baseUrl,
      api_token: 'enc:' + this.encrypt(token),
      configured: true,
      label: update.label !== undefined ? update.label : current?.label,
      permission_mode: permissionMode,
      poll_interval_minutes: update.poll_interval_minutes ?? current?.poll_interval_minutes ?? S1_DEFAULT_POLL_INTERVAL_MINUTES,
      backfill_days: update.backfill_days ?? current?.backfill_days ?? S1_DEFAULT_BACKFILL_DAYS,
      sources: update.sources ?? current?.sources ?? S1_DEFAULT_SOURCES,
      scope: update.scope ?? current?.scope ?? {},
      filters: update.filters ?? current?.filters ?? {},
      last_threat_sync: scopeChanged ? undefined : current?.last_threat_sync,
      last_alert_sync: scopeChanged ? undefined : current?.last_alert_sync,
      sync_version: scopeChanged ? undefined : current?.sync_version,
      auto_resolve_mode: autoResolveMode,
      auto_mitigation: autoMitigation,
      last_posture_sync: scopeChanged ? undefined : current?.last_posture_sync,
    };

    if (this.orgId) {
      existing.orgs ??= {};
      existing.orgs[this.orgId] ??= {};
      existing.orgs[this.orgId].sentinelone = merged;
    } else {
      existing.sentinelone = merged;
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Check if SentinelOne integration is configured (file or env). */
  isSentinelOneConfigured(): boolean {
    const settings = this.getSentinelOneSettings();
    return !!(settings?.configured && settings.base_url && settings.api_token);
  }

  getSentinelOnePermissionMode(): SentinelOnePermissionMode {
    return this.getSentinelOneSettings()?.permission_mode === 'response' ? 'response' : 'read_only';
  }

  /** Returns raw decrypted credentials for the SentinelOne client. */
  getSentinelOneCredentials(): SentinelOneCredentials | null {
    const settings = this.getSentinelOneSettings();
    if (!settings?.configured || !settings.base_url || !settings.api_token) return null;
    return {
      base_url: settings.base_url,
      api_token: settings.api_token,
      permission_mode: settings.permission_mode === 'response' ? 'response' : 'read_only',
    };
  }

  /** Masked view for API responses — the token is never returned, only whether it is set. */
  getSentinelOneSettingsMasked(): SentinelOneSettingsMasked {
    const settings = this.getSentinelOneSettings();
    const envConfigured = this.isEnvSentinelOneConfigured();
    if (!settings?.configured) return { configured: false, env_configured: envConfigured };
    return {
      configured: true,
      env_configured: envConfigured,
      base_url: settings.base_url,
      label: settings.label,
      api_token_set: !!settings.api_token,
      permission_mode: settings.permission_mode === 'response' ? 'response' : 'read_only',
      poll_interval_minutes: settings.poll_interval_minutes ?? S1_DEFAULT_POLL_INTERVAL_MINUTES,
      backfill_days: settings.backfill_days ?? S1_DEFAULT_BACKFILL_DAYS,
      sources: settings.sources ?? S1_DEFAULT_SOURCES,
      scope: settings.scope ?? {},
      filters: settings.filters ?? {},
      auto_resolve_mode: this.getSentinelOneAutoResolveMode(),
      auto_mitigation: this.getSentinelOneAutoMitigation(),
    };
  }

  /**
   * Remove SentinelOne credentials from the settings file. Refuses when the
   * credentials come from environment variables, like CrowdStrike.
   */
  deleteSentinelOneSettings(): void {
    if (this.isEnvSentinelOneConfigured()) {
      throw new Error(
        'Cannot disconnect: SentinelOne credentials are set via environment variables (SENTINELONE_BASE_URL, SENTINELONE_API_TOKEN). Remove these env vars to disconnect.',
      );
    }

    const raw = this.getRawFileSettings();
    if (!raw) return;
    if (this.orgId && raw.orgs?.[this.orgId]?.sentinelone) {
      delete raw.orgs[this.orgId].sentinelone;
    } else if (!this.orgId && raw.sentinelone) {
      delete raw.sentinelone;
      delete raw.sentinelone_sync;
    } else if (this.orgId && raw.sentinelone) {
      // Answering "disconnected" here would be false: the deployment-wide
      // integration keeps syncing (and, in Response mode, writing).
      throw new Error(DEPLOYMENT_WIDE_S1);
    } else {
      return;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  /**
   * Write non-credential keys into this caller's own SentinelOne section, or
   * into the standalone `sentinelone_sync` key when the credentials come from
   * env vars. An org caller never writes the legacy section: an org that has
   * no SentinelOne settings of its own gets an error instead.
   */
  private patchSentinelOneSection(patch: Partial<SentinelOneSyncState>): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();
    if (this.orgId) {
      const section = existing.orgs?.[this.orgId]?.sentinelone;
      if (!section) throw new Error(existing.sentinelone ? DEPLOYMENT_WIDE_S1 : 'SentinelOne is not configured for this organization');
      Object.assign(section, patch);
    } else if (existing.sentinelone) {
      Object.assign(existing.sentinelone, patch);
    } else {
      existing.sentinelone_sync = { ...existing.sentinelone_sync, ...patch };
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Current auto-resolve mode; unknown / missing values fail closed to 'disabled'. */
  getSentinelOneAutoResolveMode(): AutoResolveMode {
    const mode = this.getSentinelOneSettings()?.auto_resolve_mode;
    if (mode && S1_AUTO_RESOLVE_MODES.includes(mode)) return mode;
    return S1_DEFAULT_AUTO_RESOLVE_MODE;
  }

  /**
   * Set the auto-resolve mode. 'enabled' writes incident status + notes to
   * the console, so it requires Response mode (the client refuses writes in
   * read-only mode anyway). 'dry_run' never writes and is allowed in both.
   */
  setSentinelOneAutoResolveMode(mode: AutoResolveMode): void {
    if (!S1_AUTO_RESOLVE_MODES.includes(mode)) {
      throw new Error(`Invalid auto_resolve_mode: ${mode}. Must be one of: ${S1_AUTO_RESOLVE_MODES.join(', ')}`);
    }
    if (!this.getSentinelOneSettings()?.configured) {
      throw new Error('Cannot set auto_resolve_mode: SentinelOne integration is not configured');
    }
    if (mode === 'enabled' && this.getSentinelOnePermissionMode() !== 'response') {
      throw new Error('Auto-resolve "enabled" writes incident status to SentinelOne and requires the integration to be in Response mode. Use dry_run in read-only mode.');
    }
    this.patchSentinelOneSection({ auto_resolve_mode: mode });
  }

  /** Automatic mitigation settings; anything other than Response mode reads as disabled. */
  getSentinelOneAutoMitigation(): SentinelOneAutoMitigationSettings {
    const settings = this.getSentinelOneSettings();
    const cfg = normalizeAutoMitigation(settings?.auto_mitigation);
    if (settings?.permission_mode !== 'response') return { ...cfg, mode: 'disabled' };
    return cfg;
  }

  /**
   * Opt in/out of automatic mitigation. Any mode other than 'disabled' is
   * refused unless the integration is in Response mode — enforced here,
   * server-side, not only in the UI.
   */
  setSentinelOneAutoMitigation(update: Partial<SentinelOneAutoMitigationSettings>): SentinelOneAutoMitigationSettings {
    const settings = this.getSentinelOneSettings();
    if (!settings?.configured) throw new Error('Cannot configure automatic mitigation: SentinelOne integration is not configured');
    if (update.mode !== undefined && !S1_AUTO_RESOLVE_MODES.includes(update.mode)) {
      throw new Error(`Invalid automatic mitigation mode: ${update.mode}`);
    }
    if (update.action !== undefined && !S1_AUTO_MITIGATION_ACTIONS.includes(update.action)) {
      throw new Error(`Invalid automatic mitigation action: ${update.action}. Allowed: ${S1_AUTO_MITIGATION_ACTIONS.join(', ')}`);
    }
    const next = { ...normalizeAutoMitigation(settings.auto_mitigation), ...update };
    if (next.mode !== 'disabled' && settings.permission_mode !== 'response') {
      throw new Error('Automatic mitigation can only be turned on when the SentinelOne integration is in Response mode.');
    }
    this.patchSentinelOneSection({ auto_mitigation: next });
    return next;
  }

  /**
   * Read persisted SentinelOne sync checkpoints from the sentinelone section
   * (file-based credentials) or the standalone sentinelone_sync key (env var
   * credentials).
   */
  getSentinelOneSyncTimestamps(): SentinelOneSyncCheckpoints {
    const raw = this.getRawFileSettings();
    const section = (this.orgId ? raw?.orgs?.[this.orgId]?.sentinelone : undefined) ?? raw?.sentinelone ?? raw?.sentinelone_sync;
    if (!section) return {};
    return {
      last_threat_sync: section.last_threat_sync,
      last_alert_sync: section.last_alert_sync,
      sync_version: section.sync_version,
      last_posture_sync: section.last_posture_sync,
    };
  }

  /**
   * Save only SentinelOne sync checkpoints without touching credentials (raw
   * file write, no decrypt/re-encrypt cycle). Never creates a sentinelone
   * section: with env var credentials they go to the standalone key.
   */
  saveSentinelOneSyncTimestamps(cp: SentinelOneSyncCheckpoints): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();
    const section: SentinelOneSyncCheckpoints = (this.orgId ? existing.orgs?.[this.orgId]?.sentinelone : undefined)
      ?? existing.sentinelone
      ?? (existing.sentinelone_sync ??= {});
    if (cp.last_threat_sync !== undefined) section.last_threat_sync = cp.last_threat_sync;
    if (cp.last_alert_sync !== undefined) section.last_alert_sync = cp.last_alert_sync;
    if (cp.sync_version !== undefined) section.sync_version = cp.sync_version;
    if (cp.last_posture_sync !== undefined) section.last_posture_sync = cp.last_posture_sync;
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Clear the alert checkpoints so the next sync re-runs the initial backfill. */
  resetSentinelOneSyncTimestamps(): void {
    const raw = this.getRawFileSettings();
    if (!raw) return;
    for (const section of [raw.sentinelone, raw.sentinelone_sync, this.orgId ? raw.orgs?.[this.orgId]?.sentinelone : undefined]) {
      if (!section) continue;
      delete section.last_threat_sync;
      delete section.last_alert_sync;
      delete section.sync_version;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  // ---------------------------------------------------------------------------
  // Sophos Central
  // ---------------------------------------------------------------------------

  private getEnvSophosSettings(): SophosIntegrationSettings | null {
    const clientId = process.env.SOPHOS_CLIENT_ID;
    const clientSecret = process.env.SOPHOS_CLIENT_SECRET;
    if (!clientId || !clientSecret) return null;
    return {
      client_id: clientId,
      client_secret: clientSecret,
      configured: true,
      label: process.env.SOPHOS_LABEL || undefined,
      permission_mode: process.env.SOPHOS_PERMISSION_MODE === 'response' ? 'response' : 'read_only',
    };
  }

  /** Check if Sophos credentials are provided via environment variables. */
  isEnvSophosConfigured(): boolean {
    return this.getEnvSophosSettings() !== null;
  }

  /** Returns decrypted Sophos settings. Org-specific > legacy file > env vars. */
  getSophosSettings(): SophosIntegrationSettings | null {
    const fileSettings = this.getFileSettings();

    const orgSection = this.getOrgSection(fileSettings);
    if (orgSection?.sophos?.configured) {
      return orgSection.sophos;
    }

    if (fileSettings?.sophos?.configured) {
      return fileSettings.sophos;
    }

    const env = this.getEnvSophosSettings();
    // Env-var credentials keep their non-secret state in the standalone key.
    if (env && fileSettings?.sophos_sync) {
      return { ...env, ...fileSettings.sophos_sync };
    }
    return env;
  }

  /**
   * Save Sophos settings (encrypts the client secret). Supports partial
   * update; the secret is only replaced when a new one is given. With an org
   * id, only that org's own section is used as the base, so a partial save
   * never copies the legacy credentials into an org.
   */
  saveSophosSettings(update: Partial<SophosIntegrationSettings>): void {
    this.ensureSettingsDir();

    const existing = this.getRawFileSettingsForWrite();
    const decrypted = this.getFileSettings() ?? {};
    const current = this.orgId ? this.getOrgSection(decrypted)?.sophos : decrypted.sophos;

    // The stored secret belongs to the stored client id: never send it under another one.
    if (update.client_id && current?.client_id && update.client_id !== current.client_id && !update.client_secret) {
      throw new Error('Enter the client secret for the new client ID (the saved secret is only used with the saved client ID)');
    }

    const clientId = update.client_id || current?.client_id;
    const clientSecret = update.client_secret || current?.client_secret;
    if (!clientId || !clientSecret) {
      throw new Error(this.orgId && !current && decrypted.sophos ? DEPLOYMENT_WIDE_SOPHOS : 'client_id and client_secret are required for initial setup');
    }

    // Sophos has no base URL: the API client (and so the tenant) is identified by
    // client_id. A different client_id invalidates checkpoints and discovery.
    const scopeChanged = !!update.client_id && update.client_id !== current?.client_id;

    const permissionMode = update.permission_mode ?? current?.permission_mode ?? 'read_only';
    // 'enabled' writes to Sophos Central: downgrading to read-only switches it
    // off (fail closed). dry_run never writes and survives.
    const currentResolve = current?.auto_resolve_mode ?? SOPHOS_DEFAULT_AUTO_RESOLVE_MODE;
    const autoResolveMode = permissionMode !== 'response' && currentResolve === 'enabled' ? 'disabled' : currentResolve;

    const keep = <T,>(v: T | undefined): T | undefined => (scopeChanged ? undefined : v);
    const merged: SophosIntegrationSettings = {
      client_id: clientId,
      client_secret: 'enc:' + this.encrypt(clientSecret),
      configured: true,
      label: update.label !== undefined ? update.label : current?.label,
      permission_mode: permissionMode,
      poll_interval_minutes: update.poll_interval_minutes ?? current?.poll_interval_minutes ?? SOPHOS_DEFAULT_POLL_INTERVAL_MINUTES,
      detection_backfill_days: update.detection_backfill_days ?? current?.detection_backfill_days ?? SOPHOS_DEFAULT_DETECTION_BACKFILL_DAYS,
      siem_cursor: keep(current?.siem_cursor),
      last_siem_sync: keep(current?.last_siem_sync),
      last_alert_sync: keep(current?.last_alert_sync),
      last_detection_sync: keep(current?.last_detection_sync),
      last_posture_sync: keep(current?.last_posture_sync),
      sync_version: keep(current?.sync_version),
      sync_gap: keep(current?.sync_gap),
      tenant_id: keep(current?.tenant_id),
      data_region: keep(current?.data_region),
      api_host: keep(current?.api_host),
      capabilities: keep(current?.capabilities),
      last_auth_ok_at: keep(current?.last_auth_ok_at),
      auto_resolve_mode: autoResolveMode,
    };

    if (this.orgId) {
      existing.orgs ??= {};
      existing.orgs[this.orgId] ??= {};
      existing.orgs[this.orgId].sophos = merged;
    } else {
      existing.sophos = merged;
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Check if Sophos integration is configured (file or env). */
  isSophosConfigured(): boolean {
    const settings = this.getSophosSettings();
    return !!(settings?.configured && settings.client_id && settings.client_secret);
  }

  getSophosPermissionMode(): SophosPermissionMode {
    return this.getSophosSettings()?.permission_mode === 'response' ? 'response' : 'read_only';
  }

  /** Returns raw decrypted credentials for the Sophos client. */
  getSophosCredentials(): SophosCredentials | null {
    const settings = this.getSophosSettings();
    if (!settings?.configured || !settings.client_id || !settings.client_secret) return null;
    return {
      client_id: settings.client_id,
      client_secret: settings.client_secret,
      permission_mode: settings.permission_mode === 'response' ? 'response' : 'read_only',
    };
  }

  /** Masked view for API responses — the secret is never returned, only whether it is set. */
  getSophosSettingsMasked(): SophosSettingsMasked {
    const settings = this.getSophosSettings();
    const envConfigured = this.isEnvSophosConfigured();
    if (!settings?.configured) return { configured: false, env_configured: envConfigured };
    return {
      configured: true,
      env_configured: envConfigured,
      client_id: settings.client_id,
      label: settings.label,
      client_secret_set: !!settings.client_secret,
      permission_mode: settings.permission_mode === 'response' ? 'response' : 'read_only',
      poll_interval_minutes: settings.poll_interval_minutes ?? SOPHOS_DEFAULT_POLL_INTERVAL_MINUTES,
      detection_backfill_days: settings.detection_backfill_days ?? SOPHOS_DEFAULT_DETECTION_BACKFILL_DAYS,
      tenant_id: settings.tenant_id,
      data_region: settings.data_region,
      capabilities: settings.capabilities,
      last_auth_ok_at: settings.last_auth_ok_at,
      auto_resolve_mode: this.getSophosAutoResolveMode(),
      sync_gap: settings.sync_gap ?? null,
    };
  }

  /**
   * Remove Sophos credentials from the settings file. Refuses when the
   * credentials come from environment variables, like the other EDRs.
   */
  deleteSophosSettings(): void {
    if (this.isEnvSophosConfigured()) {
      throw new Error(
        'Cannot disconnect: Sophos credentials are set via environment variables (SOPHOS_CLIENT_ID, SOPHOS_CLIENT_SECRET). Remove these env vars to disconnect.',
      );
    }

    const raw = this.getRawFileSettings();
    if (!raw) return;
    if (this.orgId && raw.orgs?.[this.orgId]?.sophos) {
      delete raw.orgs[this.orgId].sophos;
    } else if (!this.orgId && raw.sophos) {
      delete raw.sophos;
      delete raw.sophos_sync;
    } else if (this.orgId && raw.sophos) {
      // Answering "disconnected" here would be false: the deployment-wide
      // integration keeps syncing (and, in Response mode, writing).
      throw new Error(DEPLOYMENT_WIDE_SOPHOS);
    } else {
      return;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  /**
   * Write non-credential keys into this caller's own Sophos section, or into
   * the standalone `sophos_sync` key when the credentials come from env vars.
   * An org caller never writes the legacy section: an org that has no Sophos
   * settings of its own gets an error instead.
   */
  private patchSophosSection(patch: Partial<SophosSyncState & SophosDiscovery>): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();
    if (this.orgId) {
      const section = existing.orgs?.[this.orgId]?.sophos;
      if (!section) throw new Error(existing.sophos ? DEPLOYMENT_WIDE_SOPHOS : 'Sophos is not configured for this organization');
      Object.assign(section, patch);
    } else if (existing.sophos) {
      Object.assign(existing.sophos, patch);
    } else {
      existing.sophos_sync = { ...existing.sophos_sync, ...patch };
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Current auto-resolve mode; unknown / missing values fail closed to 'disabled'. */
  getSophosAutoResolveMode(): AutoResolveMode {
    const mode = this.getSophosSettings()?.auto_resolve_mode;
    if (mode && SOPHOS_AUTO_RESOLVE_MODES.includes(mode)) return mode;
    return SOPHOS_DEFAULT_AUTO_RESOLVE_MODE;
  }

  /**
   * Set the auto-resolve mode. 'enabled' writes alert acknowledgements and
   * detection resolutions to Sophos Central, so it requires Response mode
   * (the client refuses writes in read-only mode anyway). 'dry_run' never
   * writes and is allowed in both.
   */
  setSophosAutoResolveMode(mode: AutoResolveMode): void {
    if (!SOPHOS_AUTO_RESOLVE_MODES.includes(mode)) {
      throw new Error(`Invalid auto_resolve_mode: ${mode}. Must be one of: ${SOPHOS_AUTO_RESOLVE_MODES.join(', ')}`);
    }
    if (!this.getSophosSettings()?.configured) {
      throw new Error('Cannot set auto_resolve_mode: Sophos integration is not configured');
    }
    if (mode === 'enabled' && this.getSophosPermissionMode() !== 'response') {
      throw new Error('Auto-resolve "enabled" writes alert and detection status to Sophos Central and requires the integration to be in Response mode. Use dry_run in read-only mode.');
    }
    this.patchSophosSection({ auto_resolve_mode: mode });
  }

  /**
   * Read persisted Sophos sync checkpoints from the sophos section
   * (file-based credentials) or the standalone sophos_sync key (env var
   * credentials).
   */
  getSophosSyncTimestamps(): SophosSyncCheckpoints {
    const raw = this.getRawFileSettings();
    const section = (this.orgId ? raw?.orgs?.[this.orgId]?.sophos : undefined) ?? raw?.sophos ?? raw?.sophos_sync;
    if (!section) return {};
    return {
      siem_cursor: section.siem_cursor,
      last_siem_sync: section.last_siem_sync,
      last_alert_sync: section.last_alert_sync,
      last_detection_sync: section.last_detection_sync,
      last_posture_sync: section.last_posture_sync,
      sync_version: section.sync_version,
      sync_gap: section.sync_gap,
    };
  }

  /**
   * Save only Sophos sync checkpoints without touching credentials (raw file
   * write, no decrypt/re-encrypt cycle). Never creates a sophos section: with
   * env var credentials they go to the standalone key. Keys left undefined
   * are untouched; `null` is an explicit clear and is persisted.
   */
  saveSophosSyncTimestamps(cp: SophosSyncCheckpoints): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();
    const section: SophosSyncCheckpoints = (this.orgId ? existing.orgs?.[this.orgId]?.sophos : undefined)
      ?? existing.sophos
      ?? (existing.sophos_sync ??= {});
    for (const key of ['siem_cursor', 'last_siem_sync', 'last_alert_sync', 'last_detection_sync', 'last_posture_sync', 'sync_version', 'sync_gap'] as const) {
      if (cp[key] !== undefined) (section as Record<string, unknown>)[key] = cp[key];
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Save the tenant info discovered via whoami and the capability probe. */
  saveSophosDiscovery(d: SophosDiscovery): void {
    this.patchSophosSection(d);
  }

  /** Clear every checkpoint so the next sync re-runs the initial backfill. */
  resetSophosSyncTimestamps(): void {
    const raw = this.getRawFileSettings();
    if (!raw) return;
    for (const section of [raw.sophos, raw.sophos_sync, this.orgId ? raw.orgs?.[this.orgId]?.sophos : undefined]) {
      if (!section) continue;
      delete section.siem_cursor;
      delete section.last_siem_sync;
      delete section.last_alert_sync;
      delete section.last_detection_sync;
      delete section.last_posture_sync;
      delete section.sync_version;
      delete section.sync_gap;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  // ---------------------------------------------------------------------------
  // Palo Alto Cortex XDR
  // ---------------------------------------------------------------------------

  private getEnvCortexSettings(): CortexIntegrationSettings | null {
    const apiUrl = process.env.CORTEX_API_URL;
    const keyId = process.env.CORTEX_API_KEY_ID;
    const apiKey = process.env.CORTEX_API_KEY;
    if (!apiUrl || !keyId || !apiKey) return null;
    let normalized: string;
    try {
      normalized = normalizeCortexApiUrl(apiUrl);
    } catch (err) {
      console.warn(`[integrations] Ignoring invalid CORTEX_API_URL: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    return {
      api_url: normalized,
      api_key_id: keyId,
      api_key: apiKey,
      key_type: process.env.CORTEX_API_KEY_TYPE === 'standard' ? 'standard' : 'advanced',
      permission_mode: process.env.CORTEX_PERMISSION_MODE === 'response' ? 'response' : 'read_only',
      configured: true,
      label: process.env.CORTEX_LABEL || undefined,
    };
  }

  /** Check if Cortex XDR credentials are provided via environment variables. */
  isEnvCortexConfigured(): boolean {
    return this.getEnvCortexSettings() !== null;
  }

  /** Returns decrypted Cortex XDR settings. Org-specific > legacy file > env vars. */
  getCortexSettings(): CortexIntegrationSettings | null {
    const fileSettings = this.getFileSettings();

    const orgSection = this.getOrgSection(fileSettings);
    if (orgSection?.cortex?.configured) return orgSection.cortex;
    if (fileSettings?.cortex?.configured) return fileSettings.cortex;

    // Env-var credentials keep their non-secret state in the standalone key.
    const env = this.getEnvCortexSettings();
    return env && { ...fileSettings?.cortex_sync, ...env };
  }

  /**
   * Save Cortex XDR settings (encrypts the API key). Supports partial update;
   * the key is only replaced when a new one is given. With an org id, only
   * that org's own section is used as the base, so a partial save never copies
   * the legacy credentials into an org.
   */
  saveCortexSettings(update: Partial<CortexIntegrationSettings>): void {
    this.ensureSettingsDir();

    const existing = this.getRawFileSettingsForWrite();
    const decrypted = this.getFileSettings() ?? {};
    const current = this.orgId ? this.getOrgSection(decrypted)?.cortex : decrypted.cortex;

    const apiUrl = update.api_url ? normalizeCortexApiUrl(update.api_url) : current?.api_url;
    const keyId = update.api_key_id || current?.api_key_id;
    const urlChanged = apiUrl !== current?.api_url;
    // The saved key belongs to the saved tenant and key ID: never send it to another.
    if (current && !update.api_key && (urlChanged || keyId !== current.api_key_id)) {
      throw new Error(CORTEX_KEY_FOR_NEW_TENANT);
    }
    const apiKey = update.api_key || current?.api_key;
    if (!apiUrl || !keyId || !apiKey) {
      throw new Error(this.orgId && !current && decrypted.cortex
        ? DEPLOYMENT_WIDE_CORTEX
        : 'api_url, api_key_id and api_key are required for initial setup');
    }

    const permissionMode = (update.permission_mode ?? current?.permission_mode) === 'response' ? 'response' : 'read_only';
    // 'enabled' writes to Cortex XDR: going back to read-only switches it off
    // (fail closed). dry_run never writes and survives.
    const currentResolve = current?.auto_resolve_mode;
    const autoResolveMode = permissionMode !== 'response' && currentResolve === 'enabled' ? 'disabled' : currentResolve;

    const merged: CortexIntegrationSettings = {
      api_url: apiUrl,
      api_key_id: keyId,
      api_key: 'enc:' + this.encrypt(apiKey),
      key_type: (update.key_type ?? current?.key_type) === 'standard' ? 'standard' : 'advanced',
      permission_mode: permissionMode,
      configured: true,
      label: update.label !== undefined ? update.label : current?.label,
      poll_interval_minutes: update.poll_interval_minutes ?? current?.poll_interval_minutes ?? CORTEX_DEFAULT_POLL_INTERVAL_MINUTES,
      backfill_days: update.backfill_days ?? current?.backfill_days ?? CORTEX_DEFAULT_BACKFILL_DAYS,
      auto_resolve_mode: autoResolveMode,
      // Kept as it is: with a new URL the mode then reads as disabled.
      auto_resolve_api_url: current?.auto_resolve_api_url,
    };
    // What was learned from one tenant says nothing about another.
    if (current && !urlChanged) Object.assign(merged, pickCortexState(current, CORTEX_CHECKPOINT_KEYS));

    if (this.orgId) {
      existing.orgs ??= {};
      existing.orgs[this.orgId] ??= {};
      existing.orgs[this.orgId].cortex = merged;
    } else {
      existing.cortex = merged;
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Check if the Cortex XDR integration is configured (file or env). */
  isCortexConfigured(): boolean {
    return this.getCortexCredentials() !== null;
  }

  getCortexPermissionMode(): CortexPermissionMode {
    return this.getCortexSettings()?.permission_mode === 'response' ? 'response' : 'read_only';
  }

  /** Returns raw decrypted credentials for the Cortex XDR client. */
  getCortexCredentials(): CortexCredentials | null {
    const settings = this.getCortexSettings();
    if (!settings?.configured || !settings.api_url || !settings.api_key_id || !settings.api_key) return null;
    return {
      api_url: settings.api_url,
      api_key_id: settings.api_key_id,
      api_key: settings.api_key,
      key_type: settings.key_type === 'standard' ? 'standard' : 'advanced',
      permission_mode: settings.permission_mode === 'response' ? 'response' : 'read_only',
    };
  }

  /** Masked view for API responses: the key is never returned, only whether it is set. */
  getCortexSettingsMasked(): CortexSettingsMasked {
    const settings = this.getCortexSettings();
    const envConfigured = this.isEnvCortexConfigured();
    if (!settings?.configured) return { configured: false, env_configured: envConfigured };
    return {
      configured: true,
      env_configured: envConfigured,
      api_url: settings.api_url,
      api_key_id: settings.api_key_id,
      api_key_set: !!settings.api_key,
      key_type: settings.key_type === 'standard' ? 'standard' : 'advanced',
      permission_mode: settings.permission_mode === 'response' ? 'response' : 'read_only',
      label: settings.label,
      poll_interval_minutes: settings.poll_interval_minutes ?? CORTEX_DEFAULT_POLL_INTERVAL_MINUTES,
      backfill_days: settings.backfill_days ?? CORTEX_DEFAULT_BACKFILL_DAYS,
      auto_resolve_mode: this.getCortexAutoResolveMode(),
    };
  }

  /**
   * Remove Cortex XDR credentials from the settings file. Refuses when the
   * credentials come from environment variables, like the other EDRs.
   */
  deleteCortexSettings(): void {
    if (this.isEnvCortexConfigured()) {
      throw new Error(
        'Cannot disconnect: Cortex XDR credentials are set via environment variables (CORTEX_API_URL, CORTEX_API_KEY_ID, CORTEX_API_KEY). Remove these env vars to disconnect.',
      );
    }

    const raw = this.getRawFileSettingsForWrite();
    if (this.orgId && raw.orgs?.[this.orgId]?.cortex) {
      delete raw.orgs[this.orgId].cortex;
    } else if (!this.orgId && raw.cortex) {
      delete raw.cortex;
      delete raw.cortex_sync;
    } else if (this.orgId && raw.cortex) {
      // Answering "disconnected" here would be false: the deployment-wide
      // integration keeps syncing.
      throw new Error(DEPLOYMENT_WIDE_CORTEX);
    } else {
      return;
    }
    this.ensureSettingsDir();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  /**
   * Current auto-resolve mode. Fails closed to 'disabled': an unknown or
   * missing value, a mode chosen for another tenant (env credentials can change
   * without a save), and 'enabled' without Response mode.
   */
  getCortexAutoResolveMode(): AutoResolveMode {
    const settings = this.getCortexSettings();
    const mode = settings?.auto_resolve_mode;
    if (!mode || !CORTEX_AUTO_RESOLVE_MODES.includes(mode)) return CORTEX_DEFAULT_AUTO_RESOLVE_MODE;
    if (!settings.auto_resolve_api_url || settings.auto_resolve_api_url !== settings.api_url) return 'disabled';
    if (mode === 'enabled' && settings.permission_mode !== 'response') return 'disabled';
    return mode;
  }

  /**
   * Set the auto-resolve mode, for the current tenant only. 'enabled' writes
   * alert status + comment to Cortex XDR, so it requires Response mode (the
   * client refuses writes in read-only mode anyway). 'dry_run' never writes and
   * is allowed in both. An org without a Cortex section of its own can't change
   * the deployment-wide mode.
   */
  setCortexAutoResolveMode(mode: AutoResolveMode): void {
    if (!CORTEX_AUTO_RESOLVE_MODES.includes(mode)) {
      throw new Error(`Invalid auto_resolve_mode: ${mode}. Must be one of: ${CORTEX_AUTO_RESOLVE_MODES.join(', ')}`);
    }
    const creds = this.getCortexCredentials();
    if (!creds) {
      throw new Error('Cannot set auto_resolve_mode: Cortex XDR integration is not configured');
    }
    if (mode === 'enabled' && creds.permission_mode !== 'response') {
      throw new Error('Auto-resolve "enabled" writes alert status to Cortex XDR and requires the integration to be in Response mode. Use dry_run in read-only mode.');
    }
    if (this.orgId) {
      const raw = this.getRawFileSettings();
      if (!raw?.orgs?.[this.orgId]?.cortex) {
        throw new Error(raw?.cortex ? DEPLOYMENT_WIDE_CORTEX : 'Cortex XDR is not configured for this organization');
      }
    }
    this.saveCortexSyncState({ auto_resolve_mode: mode, auto_resolve_api_url: creds.api_url });
  }

  /**
   * Read the persisted sync state from the cortex section (file-based
   * credentials) or the standalone cortex_sync key (env var credentials).
   */
  getCortexSyncState(): CortexSyncState {
    const raw = this.getRawFileSettings();
    const section = (this.orgId ? raw?.orgs?.[this.orgId]?.cortex : undefined) ?? raw?.cortex ?? raw?.cortex_sync;
    return section ? pickCortexState(section, CORTEX_SYNC_STATE_KEYS) : {};
  }

  /**
   * Save only sync state without touching credentials (raw file write, no
   * decrypt/re-encrypt cycle). Never creates a cortex section: with env var
   * credentials it goes to the standalone key. Keys left undefined are untouched.
   */
  saveCortexSyncState(state: CortexSyncState): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();
    const section: CortexSyncState = (this.orgId ? existing.orgs?.[this.orgId]?.cortex : undefined)
      ?? existing.cortex
      ?? (existing.cortex_sync ??= {});
    Object.assign(section, pickCortexState(state, CORTEX_SYNC_STATE_KEYS));
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** Clear what the sync learned, so the next one re-runs the initial backfill. Keeps the auto-resolve mode. */
  resetCortexSyncState(): void {
    this.ensureSettingsDir();
    const raw = this.getRawFileSettingsForWrite();
    for (const section of [raw.cortex, raw.cortex_sync, this.orgId ? raw.orgs?.[this.orgId]?.cortex : undefined]) {
      if (!section) continue;
      for (const key of CORTEX_CHECKPOINT_KEYS) delete section[key];
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  // ---------------------------------------------------------------------------
  // Trend Alerting
  // ---------------------------------------------------------------------------

  /** Returns decrypted alert settings. Org-specific > legacy. */
  getAlertSettings(): AlertSettings | null {
    const fileSettings = this.getFileSettings();

    const orgSection = this.getOrgSection(fileSettings);
    if (orgSection?.alerts) return withDerivedConfigured(orgSection.alerts);

    if (!fileSettings?.alerts) return null;
    return withDerivedConfigured(fileSettings.alerts);
  }

  /** Save alert settings (encrypts sensitive channel fields). Supports partial update. */
  saveAlertSettings(settings: Partial<AlertSettings>): void {
    this.ensureSettingsDir();

    // Load existing to support partial update
    const decrypted = this.getFileSettings() ?? {};
    const orgSection = this.getOrgSection(decrypted);
    const current: AlertSettings = orgSection?.alerts ?? decrypted.alerts ?? {
      thresholds: { enabled: false },
      cooldown_minutes: 15,
    };

    // Deep merge. A threshold sent as null is cleared: an omitted key would
    // keep the saved value, so an emptied field could never be turned off.
    const thresholds = settings.thresholds
      ? { ...current.thresholds, ...settings.thresholds }
      : current.thresholds;
    for (const key of CLEARABLE_THRESHOLDS) {
      if ((thresholds as unknown as Record<string, unknown>)[key] === null) delete thresholds[key];
    }
    const merged: AlertSettings = {
      thresholds,
      cooldown_minutes: settings.cooldown_minutes ?? current.cooldown_minutes,
      last_alert_at: settings.last_alert_at !== undefined
        ? settings.last_alert_at
        : current.last_alert_at,
    };

    // Merge Slack channel
    if (settings.slack || current.slack) {
      const currentSlack = current.slack;
      const newSlack = settings.slack;
      merged.slack = {
        webhook_url: newSlack?.webhook_url || currentSlack?.webhook_url || '',
        configured: false, // derived below
        enabled: newSlack?.enabled ?? currentSlack?.enabled ?? false,
      };
    }

    // Merge Email channel
    if (settings.email || current.email) {
      const currentEmail = current.email;
      const newEmail = settings.email;
      merged.email = {
        smtp_host: newEmail?.smtp_host || currentEmail?.smtp_host || '',
        smtp_port: newEmail?.smtp_port ?? currentEmail?.smtp_port ?? 587,
        smtp_secure: newEmail?.smtp_secure ?? currentEmail?.smtp_secure ?? false,
        // A reopened form echoes the masked username back; keep the real one.
        smtp_user: (isMaskedSecret(newEmail?.smtp_user) ? '' : newEmail?.smtp_user) || currentEmail?.smtp_user || '',
        smtp_pass: newEmail?.smtp_pass || currentEmail?.smtp_pass || '',
        from_address: newEmail?.from_address || currentEmail?.from_address || '',
        recipients: newEmail?.recipients ?? currentEmail?.recipients ?? [],
        configured: false, // derived below
        enabled: newEmail?.enabled ?? currentEmail?.enabled ?? false,
      };
    }

    // Merge Agent Alerts
    if (settings.agent_alerts || current.agent_alerts) {
      const currentAgent = current.agent_alerts;
      const newAgent = settings.agent_alerts;
      merged.agent_alerts = {
        enabled: newAgent?.enabled ?? currentAgent?.enabled ?? false,
        offline_hours_threshold: newAgent?.offline_hours_threshold ?? currentAgent?.offline_hours_threshold,
        flapping_threshold: newAgent?.flapping_threshold ?? currentAgent?.flapping_threshold,
        fleet_online_percent_min: newAgent?.fleet_online_percent_min ?? currentAgent?.fleet_online_percent_min,
        cooldown_minutes: newAgent?.cooldown_minutes ?? currentAgent?.cooldown_minutes,
        last_alert_at: newAgent?.last_alert_at !== undefined ? newAgent.last_alert_at : currentAgent?.last_alert_at,
      };
    }

    // Encrypt sensitive channel fields. `configured` is derived from the merged
    // values; any client-supplied value is ignored.
    const alertsToSave: AlertSettings = withDerivedConfigured(merged);

    if (alertsToSave.slack) {
      alertsToSave.slack = {
        ...alertsToSave.slack,
        webhook_url: alertsToSave.slack.webhook_url
          ? 'enc:' + this.encrypt(alertsToSave.slack.webhook_url)
          : '',
      };
    }

    if (alertsToSave.email) {
      alertsToSave.email = {
        ...alertsToSave.email,
        smtp_user: alertsToSave.email.smtp_user
          ? 'enc:' + this.encrypt(alertsToSave.email.smtp_user)
          : '',
        smtp_pass: alertsToSave.email.smtp_pass
          ? 'enc:' + this.encrypt(alertsToSave.email.smtp_pass)
          : '',
      };
    }

    // PA-018: Write to org section when orgId is set
    const raw = this.getRawFileSettingsForWrite();
    if (this.orgId) {
      raw.orgs ??= {};
      raw.orgs[this.orgId] ??= {};
      raw.orgs[this.orgId].alerts = alertsToSave;
    } else {
      raw.alerts = alertsToSave;
    }

    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }

  // ---------------------------------------------------------------------------
  // Pre-execution notices (Ruling R20: per org, legacy top level as fallback)
  // ---------------------------------------------------------------------------

  /**
   * Always returns a full settings object (defaults filled, numbers clamped).
   * Org-specific > legacy, like getAlertSettings().
   */
  /**
   * The notice gate must fail closed. The section holds no secrets, so it is
   * read from the raw JSON: one undecryptable credential elsewhere in the
   * file (e.g. after ENCRYPTION_SECRET changed) must not read as "off". If the
   * file can't be parsed at all, the last good read for this org is kept.
   */
  getPreExecutionNoticeSettings(): PreExecutionNoticeSettings {
    const key = this.orgId ?? '';
    const exists = fs.existsSync(SETTINGS_FILE);
    const raw = exists ? this.getRawFileSettings() : null;
    if (exists && raw === null) {
      const last = lastGoodNoticeSettings.get(key);
      console.error(`[integrations] integrations.json is unreadable; pre-execution notices use the last good settings${last ? '' : ' (none: defaults)'}`);
      return last ?? clampNoticeSettings({});
    }
    const own = this.getOrgSection(raw)?.pre_execution_notices;
    const settings = clampNoticeSettings(own ?? raw?.pre_execution_notices ?? {});
    lastGoodNoticeSettings.set(key, settings);
    return settings;
  }

  /**
   * Merge a patch into the stored settings, clamp, and persist: under
   * `orgs[orgId]` when an org id is set, at the top level otherwise. An org's
   * first save starts from the legacy values (like saveAlertSettings) but not
   * the legacy daily SMTP check result, which was for the legacy SMTP.
   */
  savePreExecutionNoticeSettings(patch: Partial<PreExecutionNoticeSettings>): PreExecutionNoticeSettings {
    this.ensureSettingsDir();
    const file = this.getFileSettings();
    const own = this.getOrgSection(file)?.pre_execution_notices;
    let base: Partial<PreExecutionNoticeSettings> = own ?? file?.pre_execution_notices ?? {};
    if (this.orgId && !own) {
      const { last_smtp_check_at: _at, last_smtp_check_ok: _ok, last_smtp_check_message: _msg, ...rest } = base;
      base = rest;
    }
    const merged = clampNoticeSettings({ ...base, ...patch });
    const raw = this.getRawFileSettingsForWrite();
    if (this.orgId) {
      raw.orgs ??= {};
      raw.orgs[this.orgId] ??= {};
      raw.orgs[this.orgId].pre_execution_notices = merged;
    } else {
      raw.pre_execution_notices = merged;
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
    return merged;
  }

  /**
   * EDR integration sections (Defender, CrowdStrike, SentinelOne) saved under
   * an org. EDR integrations are deployment-wide (their background sync never
   * read org sections), so these are dormant; startup warns about them so an
   * admin can re-enter the credentials once in Settings.
   */
  listDormantOrgEdrSections(): Array<{ orgId: string; integrations: string[] }> {
    const orgs = this.getRawFileSettings()?.orgs ?? {};
    const out: Array<{ orgId: string; integrations: string[] }> = [];
    for (const [orgId, section] of Object.entries(orgs)) {
      const integrations = EDR_VENDOR_KEYS.filter((k) => section?.[k]);
      if (integrations.length > 0) out.push({ orgId, integrations });
    }
    return out;
  }

  /** Org ids that have their own pre-execution notice section (ignores this service's org id). */
  listNoticeOrgIds(): string[] {
    const orgs = this.getRawFileSettings()?.orgs ?? {};
    return Object.keys(orgs).filter((id) => orgs[id]?.pre_execution_notices !== undefined);
  }

  /** Check if alerting is configured: thresholds enabled + at least one channel configured & enabled. */
  isAlertingConfigured(): boolean {
    const settings = this.getAlertSettings();
    if (!settings?.thresholds?.enabled) return false;

    const slackReady = !!(settings.slack?.configured && settings.slack?.enabled);
    const emailReady = !!(settings.email?.configured && settings.email?.enabled);

    return slackReady || emailReady;
  }

  /** Convenience: update the last_alert_at timestamp. */
  updateLastAlertTimestamp(timestamp: string): void {
    this.saveAlertSettings({ last_alert_at: timestamp });
  }
  // ---------------------------------------------------------------------------
  // Run readings (the model provider). Deployment-wide: one key, one switch.
  // ---------------------------------------------------------------------------

  /**
   * RUN_READINGS_API_KEY configures readings from the environment, for installs
   * where the card is read-only (REQUIRE_ORG_ISOLATION=true). Readings are on
   * only with RUN_READINGS_ENABLED=true: a key alone never sends anything.
   */
  private getEnvRunReadingsSettings(): RunReadingsSettings | null {
    const apiKey = process.env.RUN_READINGS_API_KEY;
    if (!apiKey) return null;
    const model = process.env.RUN_READINGS_MODEL;
    return {
      enabled: process.env.RUN_READINGS_ENABLED === 'true',
      provider: RUN_READINGS_PROVIDER,
      model: model && RUN_READINGS_MODEL_PATTERN.test(model) ? model : RUN_READINGS_DEFAULT_MODEL,
      api_key: apiKey,
      configured: true,
      batch: process.env.RUN_READINGS_BATCH !== 'false',
      daily_limit: process.env.RUN_READINGS_DAILY_LIMIT
        ? validDailyLimit(process.env.RUN_READINGS_DAILY_LIMIT)
        : RUN_READINGS_DEFAULT_DAILY_LIMIT,
      review: process.env.RUN_READINGS_REVIEW === 'true',
    };
  }

  isEnvRunReadingsConfigured(): boolean {
    return this.getEnvRunReadingsSettings() !== null;
  }

  /**
   * Decrypted run-readings settings: the environment when it holds a key, else
   * the saved section. Never an org's. The environment comes first here, unlike
   * the EDR sections: `RUN_READINGS_ENABLED=false` must switch readings off
   * whatever was saved on the card, because what continues otherwise is
   * evidence leaving the install and a key being billed.
   */
  getRunReadingsSettings(): RunReadingsSettings | null {
    const env = this.getEnvRunReadingsSettings();
    if (env) return env;
    const saved = this.getFileSettings()?.run_readings;
    return saved?.configured && saved.api_key ? saved : null;
  }

  /**
   * Save run-readings settings (encrypts the key). A partial update: the key is
   * replaced only when a new one is given. Readings cannot be switched on
   * without a key, and switching them on records when, so that runs that
   * finished before are not sent.
   */
  saveRunReadingsSettings(update: Partial<Pick<RunReadingsSettings, 'enabled' | 'model' | 'api_key' | 'batch' | 'daily_limit' | 'review'>>): void {
    this.ensureSettingsDir();
    const existing = this.getRawFileSettingsForWrite();
    const current = this.getFileSettings()?.run_readings;

    const apiKey = update.api_key || current?.api_key;
    if (!apiKey) throw new Error('An API key is required to set up run readings');
    const model = update.model ?? current?.model ?? RUN_READINGS_DEFAULT_MODEL;
    if (!RUN_READINGS_MODEL_PATTERN.test(model)) throw new Error('The model must be a model id such as claude-opus-5-5');
    const enabled = update.enabled ?? current?.enabled ?? false;

    existing.run_readings = {
      enabled,
      provider: RUN_READINGS_PROVIDER,
      model,
      api_key: 'enc:' + this.encrypt(apiKey),
      configured: true,
      batch: update.batch ?? current?.batch ?? true,
      daily_limit: validDailyLimit(update.daily_limit ?? current?.daily_limit ?? RUN_READINGS_DEFAULT_DAILY_LIMIT),
      enabled_at: enabled ? (current?.enabled && current.enabled_at ? current.enabled_at : new Date().toISOString()) : undefined,
      review: update.review ?? current?.review ?? false,
    };
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }

  /** For API responses: the key is never returned, only whether one is set. */
  getRunReadingsSettingsMasked(): RunReadingsSettingsMasked {
    const settings = this.getRunReadingsSettings();
    const envConfigured = this.isEnvRunReadingsConfigured();
    return {
      configured: !!settings?.configured,
      env_configured: envConfigured,
      enabled: !!settings?.enabled,
      provider: RUN_READINGS_PROVIDER,
      model: settings?.model ?? RUN_READINGS_DEFAULT_MODEL,
      api_key_set: !!settings?.api_key,
      batch: settings?.batch ?? true,
      daily_limit: settings?.daily_limit ?? RUN_READINGS_DEFAULT_DAILY_LIMIT,
      enabled_at: settings?.enabled_at ?? null,
      saved_section: !!this.getRawFileSettings()?.run_readings,
      review: !!settings?.configured && settings.review === true,
    };
  }

  /**
   * Remove the saved run-readings section. While the environment supplies the
   * key this removes only the section that is not in use (so it cannot come
   * back into use when the variables are removed); readings go on from the
   * environment.
   */
  deleteRunReadingsSettings(): void {
    const raw = this.getRawFileSettingsForWrite();
    if (!raw?.run_readings) return;
    delete raw.run_readings;
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
  }
}
