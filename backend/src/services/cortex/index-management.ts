// Elasticsearch index management for Cortex XDR alerts ("achilles-cortex").
// Alert fields mirror the other EDR indexes so analytics, correlation and
// reporting code can treat it the same way.

import { SettingsService } from '../analytics/settings.js';
import { createEsClient } from '../analytics/client.js';
import { createAchillesIndex } from '../shared/esIndexCreate.js';
import type { CortexAlertDoc } from './normalize.js';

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
        },
      },
    } satisfies Record<keyof CortexAlertDoc | 'f0rtika', object>,
  },
};

/**
 * Ensure the Cortex index exists. Existence is checked first so an ES API key
 * without `create_index` (least privilege) still works once the index has
 * been created by an admin.
 */
export async function ensureCortexIndex(): Promise<void> {
  const settings = new SettingsService().getSettings();
  if (!settings.configured) throw new Error('Elasticsearch is not configured');
  const client = createEsClient(settings);
  const exists = await client.indices.exists({ index: CORTEX_INDEX });
  if (exists) {
    // Propagate additive mapping changes; non-fatal.
    await client.indices.putMapping({ index: CORTEX_INDEX, properties: CORTEX_INDEX_MAPPING.mappings.properties })
      .catch((err: unknown) => console.warn(`[Cortex] putMapping failed: ${err instanceof Error ? err.message : String(err)}`));
    return;
  }
  try {
    await createAchillesIndex(client, CORTEX_INDEX, CORTEX_INDEX_MAPPING);
  } catch (err: unknown) {
    // 400 resource_already_exists (race with another sync) is fine.
    if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 400) return;
    throw err;
  }
}
