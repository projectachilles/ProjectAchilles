// Elasticsearch index management for Cortex XDR: alerts ("achilles-cortex") and
// posture ("achilles-cortex-posture"). Alert fields mirror the other EDR indexes
// so analytics, correlation and reporting code can treat it the same way.

import { SettingsService } from '../analytics/settings.js';
import { createEsClient } from '../analytics/client.js';
import { createAchillesIndex } from '../shared/esIndexCreate.js';
import type { StoredCortexAlertDoc } from './normalize.js';
import type { CortexEndpointHealthCounts, CortexPostureDoc, CortexPostureDocMeta, CortexProtectionScore } from '../../types/cortex.js';

export const CORTEX_INDEX = 'achilles-cortex';

const keywordText = (ignoreAbove: number) => ({
  type: 'text' as const,
  fields: { keyword: { type: 'keyword' as const, ignore_above: ignoreAbove } },
});

export const CORTEX_INDEX_MAPPING = {
  mappings: {
    // `satisfies`: an alert field without a mapping is a compile error.
    properties: {
      doc_type: { type: 'keyword' as const },
      tenant: { type: 'keyword' as const },
      source_type: { type: 'keyword' as const },
      timestamp: { type: 'date' as const },

      // --- Alert fields (shared vocabulary with the other EDR indexes) ---
      alert_id: { type: 'keyword' as const },
      alert_title: { type: 'text' as const, fields: { keyword: { type: 'keyword' as const } } },
      description: { type: 'text' as const },
      severity: { type: 'keyword' as const },
      status: { type: 'keyword' as const },
      category: { type: 'keyword' as const },
      service_source: { type: 'keyword' as const },
      mitre_techniques: { type: 'keyword' as const },
      created_at: { type: 'date' as const },
      updated_at: { type: 'date' as const },
      resolved_at: { type: 'date' as const },
      recommended_actions: { type: 'text' as const },
      prevention_action: { type: 'keyword' as const },
      evidence_hostnames: keywordText(256),
      evidence_filenames: keywordText(256),
      evidence_filepaths: keywordText(1024),

      // --- Cortex-specific ---
      alert_source: { type: 'keyword' as const },
      action_raw: { type: 'keyword' as const },
      action_label: { type: 'keyword' as const },
      endpoint_id: { type: 'keyword' as const },
      case_id: { type: 'keyword' as const },
      sha256: { type: 'keyword' as const },

      // Achilles correlation fields (same object as the other EDR indexes).
      f0rtika: {
        properties: {
          achilles_correlated: { type: 'boolean' as const },
          achilles_test_uuid: { type: 'keyword' as const },
          achilles_matched_at: { type: 'date' as const },
          // EDR-killed agent runs (edr/agent-kill-reconcile.service.ts). A
          // separate link, never achilles_correlated, so auto-resolve skips them.
          achilles_agent_kill_task_id: { type: 'keyword' as const },
          achilles_agent_kill_matched_at: { type: 'date' as const },
          // edr/launch-block-reconcile.service.ts: the result doc this alert proved a
          // launch block for (an alert proves at most one run).
          achilles_launch_block_doc_id: { type: 'keyword' as const },
          // Auto-resolve receipts.
          auto_resolved: { type: 'boolean' as const },
          auto_resolved_at: { type: 'date' as const },
          auto_resolve_mode: { type: 'keyword' as const },
          auto_resolve_error: { type: 'keyword' as const },
          auto_resolve_dry_run_at: { type: 'date' as const },
          // Set right before the write, gone with the receipt: a write whose outcome is not known.
          auto_resolve_attempted_at: { type: 'date' as const },
        },
      },
    } satisfies Record<keyof StoredCortexAlertDoc | 'f0rtika', object>,
  },
};

/**
 * Ensure an index exists. Existence is checked first so an ES API key without
 * `create_index` (least privilege) still works once the index has been created
 * by an admin.
 */
async function ensureIndex(index: string, mapping: typeof CORTEX_INDEX_MAPPING | typeof CORTEX_POSTURE_MAPPING): Promise<void> {
  const settings = new SettingsService().getSettings();
  if (!settings.configured) throw new Error('Elasticsearch is not configured');
  const client = createEsClient(settings);
  const exists = await client.indices.exists({ index });
  if (exists) {
    // Propagate additive mapping changes; non-fatal.
    await client.indices.putMapping({ index, properties: mapping.mappings.properties })
      .catch((err: unknown) => console.warn(`[Cortex] putMapping failed for ${index}: ${err instanceof Error ? err.message : String(err)}`));
    return;
  }
  try {
    await createAchillesIndex(client, index, mapping);
  } catch (err: unknown) {
    // 400 resource_already_exists (race with another sync) is fine.
    if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 400) return;
    throw err;
  }
}

export const ensureCortexIndex = (): Promise<void> => ensureIndex(CORTEX_INDEX, CORTEX_INDEX_MAPPING);

// ---------------------------------------------------------------------------
// Posture index. Kept apart from the alert index so that its field names never
// collide with the alert mapping. Every document names its `tenant`.
//   doc_type 'endpoint', 'profile', 'prevention_rule', 'legacy_exception'
//                                 the last good read, replaced by snapshot_id
//   doc_type 'endpoint_health', 'protection_score'  time series
//   doc_type 'posture_status'     one per tenant: how each part's last read went
// ---------------------------------------------------------------------------

export const CORTEX_POSTURE_INDEX = 'achilles-cortex-posture';

const kw = { type: 'keyword' as const };
const bool = { type: 'boolean' as const };
const date = { type: 'date' as const };
const int = { type: 'integer' as const };

type FieldOf<T> = T extends unknown ? keyof T : never;

export const CORTEX_POSTURE_MAPPING = {
  mappings: {
    // `satisfies`: a stored field without a mapping is a compile error.
    properties: {
      doc_type: kw,
      tenant: kw,
      snapshot_id: kw,
      timestamp: date,
      // profile, prevention_rule, legacy_exception
      name: kw,
      platform: kw,
      status: kw,
      // endpoint
      endpoint_id: kw,
      hostname: kw,
      os_type: kw,
      agent_version: kw,
      content_version: kw,
      endpoint_status: kw,
      operational_status: kw,
      content_status: kw,
      is_isolated: bool,
      last_seen: date,
      prevention_policy: kw,
      // profile
      profile_id: kw,
      is_default: bool,
      usage_count: int,
      modified_at: date,
      // prevention_rule
      rule_id: kw,
      scope: kw,
      path: keywordText(2048),
      hash: kw,
      signer: kw,
      thumbprint: kw,
      has_command: bool,
      unreadable_conditions: kw,
      // legacy_exception
      exception_id: kw,
      module_name: kw,
      is_global: bool,
      mentions: kw,
      text_unreadable: bool,
      // endpoint_health
      counts: {
        properties: {
          total: int,
          connected: int,
          disconnected: int,
          lost: int,
          partially_protected: int,
          unprotected: int,
          content_outdated: int,
          isolated: int,
        } satisfies Record<keyof CortexEndpointHealthCounts, object>,
      },
      // protection_score; the per-check rows are display-only
      protection: {
        properties: {
          score: { type: 'float' as const },
          protected: int,
          scored: int,
          total: int,
          checks: { type: 'object' as const, enabled: false },
        } satisfies Record<keyof CortexProtectionScore, object>,
      },
      // posture_status
      parts: { type: 'object' as const, enabled: false },
    } satisfies Record<FieldOf<CortexPostureDoc> | keyof CortexPostureDocMeta, object>,
  },
};

export const ensureCortexPostureIndex = (): Promise<void> => ensureIndex(CORTEX_POSTURE_INDEX, CORTEX_POSTURE_MAPPING);
