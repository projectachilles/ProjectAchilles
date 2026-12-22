// Per-vendor settings reads, keyed by the EDR registry so a new vendor that
// isn't wired here fails to compile. Settings only: services/notices/ reads
// this and must not load tasks.service.ts (import cycle).
import { IntegrationsSettingsService } from '../integrations/settings.js';
import { EDR_VENDOR_KEYS } from '../outcomes/vendors.js';
import type { EdrVendorKey } from '../outcomes/vendors.js';
import type { AutoResolveMode } from '../../types/defender.js';

export interface VendorSettingsAdapter {
  isConfigured(s: IntegrationsSettingsService): boolean;
  autoResolveMode(s: IntegrationsSettingsService): AutoResolveMode;
  /**
   * May this vendor's prevention alert turn an exit-260 launch block into a
   * Protected result (edr/launch-block-reconcile.service.ts)? Required, so a
   * new vendor has to decide. Only when its alert proves the EDR itself blocked
   * the orchestrator: a vendor whose alerts can't be told apart from a
   * prevalence/app-control block (what 260 was built for) must say false.
   */
  launchBlockEvidence: boolean;
  /**
   * May this vendor's alert prove that the EDR killed the agent mid-test, so
   * the run is rewritten as Protected (edr/agent-kill-reconcile.service.ts) and
   * the Finished email waits for that? Required, so a new vendor has to decide.
   * A newly added vendor says false until its alerts for this have been seen live.
   */
  agentKillEvidence: boolean;
}

export const VENDOR_SETTINGS: Record<EdrVendorKey, VendorSettingsAdapter> = {
  defender: {
    isConfigured: (s) => s.isDefenderConfigured(),
    autoResolveMode: (s) => s.getAutoResolveMode(),
    // 260 exists for Defender ASR rule 01443614 (a prevalence gate, never
    // counted as protection), and telling an ASR block from an AV block on a
    // Defender alert needs fields we haven't verified on live data.
    launchBlockEvidence: false,
    agentKillEvidence: true,
  },
  crowdstrike: {
    isConfigured: (s) => s.isCrowdStrikeConfigured(),
    autoResolveMode: (s) => s.getCrowdStrikeAutoResolveMode(),
    launchBlockEvidence: true,
    agentKillEvidence: true,
  },
  sentinelone: {
    isConfigured: (s) => s.isSentinelOneConfigured(),
    autoResolveMode: (s) => s.getSentinelOneAutoResolveMode(),
    launchBlockEvidence: true,
    agentKillEvidence: true,
  },
  sophos: {
    isConfigured: (s) => s.isSophosConfigured(),
    autoResolveMode: (s) => s.getSophosAutoResolveMode(),
    launchBlockEvidence: true,
    agentKillEvidence: true,
  },
  cortex: {
    isConfigured: (s) => s.isCortexConfigured(),
    autoResolveMode: (s) => s.getCortexAutoResolveMode(),
    // Cortex can name the orchestrator (causality_actor) on an alert about
    // something it started, which would read as a block of the orchestrator.
    // Turn on once a real launch block has been captured from a tenant.
    launchBlockEvidence: false,
    // The kill rule ignores file names, and a run it rewrote as Protected
    // stays that way. Turn on once a real alert for an agent Cortex killed
    // mid-test has been captured from a tenant.
    agentKillEvidence: false,
  },
};

/** EDR integrations configured right now, in registry order. Deployment-wide settings. */
export function configuredVendorKeys(s: IntegrationsSettingsService = new IntegrationsSettingsService()): EdrVendorKey[] {
  return EDR_VENDOR_KEYS.filter((k) => VENDOR_SETTINGS[k].isConfigured(s));
}
