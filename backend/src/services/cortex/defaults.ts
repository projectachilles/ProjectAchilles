// Defaults for the Cortex XDR integration settings. The settings themselves
// live in IntegrationsSettingsService (services/integrations/settings.ts),
// next to the other EDRs.

import type { AutoResolveMode } from '../../types/edr.js';

export const CORTEX_DEFAULT_POLL_INTERVAL_MINUTES = 5;
export const CORTEX_DEFAULT_BACKFILL_DAYS = 30;
export const CORTEX_MAX_BACKFILL_DAYS = 90;

/**
 * Revision of the Cortex alert parsing (normalize.ts). Raise it, together with
 * the sync version, when a correction makes verdicts already stored doubtful:
 * every result flagged from Cortex alerts is then re-checked once
 * (EnrichmentVendorTarget.ruleRevision).
 */
export const CORTEX_RULE_REVISION = 1;

export const CORTEX_AUTO_RESOLVE_MODES: ReadonlyArray<AutoResolveMode> = ['disabled', 'dry_run', 'enabled'];
/** Nothing is written to Cortex XDR until the user opts in. */
export const CORTEX_DEFAULT_AUTO_RESOLVE_MODE: AutoResolveMode = 'disabled';
