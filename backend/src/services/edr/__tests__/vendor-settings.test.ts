import { describe, it, expect } from 'vitest';
import type { IntegrationsSettingsService } from '../../integrations/settings.js';
import { VENDOR_SETTINGS, configuredVendorKeys } from '../vendor-settings.js';

function stub(on: { defender: boolean; crowdstrike: boolean; sentinelone: boolean; sophos: boolean; cortex: boolean }) {
  return {
    isDefenderConfigured: () => on.defender,
    isCrowdStrikeConfigured: () => on.crowdstrike,
    isSentinelOneConfigured: () => on.sentinelone,
    isSophosConfigured: () => on.sophos,
    isCortexConfigured: () => on.cortex,
    getAutoResolveMode: () => 'enabled',
    getCrowdStrikeAutoResolveMode: () => 'dry_run',
    getSentinelOneAutoResolveMode: () => 'disabled',
    getSophosAutoResolveMode: () => 'dry_run',
    getCortexAutoResolveMode: () => 'dry_run',
  } as unknown as IntegrationsSettingsService;
}

describe('vendor settings adapter', () => {
  it('returns configured vendors in registry order', () => {
    expect(configuredVendorKeys(stub({ defender: false, crowdstrike: true, sentinelone: true, sophos: true, cortex: true })))
      .toEqual(['crowdstrike', 'sentinelone', 'sophos', 'cortex']);
    expect(configuredVendorKeys(stub({ defender: true, crowdstrike: false, sentinelone: true, sophos: false, cortex: false })))
      .toEqual(['defender', 'sentinelone']);
    expect(configuredVendorKeys(stub({ defender: false, crowdstrike: false, sentinelone: false, sophos: false, cortex: false }))).toEqual([]);
  });

  it("reads each vendor's own auto-resolve mode", () => {
    const s = stub({ defender: true, crowdstrike: true, sentinelone: true, sophos: true, cortex: true });
    expect(VENDOR_SETTINGS.defender.autoResolveMode(s)).toBe('enabled');
    expect(VENDOR_SETTINGS.crowdstrike.autoResolveMode(s)).toBe('dry_run');
    expect(VENDOR_SETTINGS.sentinelone.autoResolveMode(s)).toBe('disabled');
    expect(VENDOR_SETTINGS.sophos.autoResolveMode(s)).toBe('dry_run');
    expect(VENDOR_SETTINGS.sophos.isConfigured(s)).toBe(true);
    expect(VENDOR_SETTINGS.cortex.autoResolveMode(s)).toBe('dry_run');
    expect(VENDOR_SETTINGS.cortex.isConfigured(s)).toBe(true);
  });

  it('only vendors whose alerts can tell an EDR launch block from an ASR prevalence block count as launch-block evidence', () => {
    // Defender: exit 260 was built for ASR rule 01443614, and telling an ASR
    // block from an AV block on a Defender alert needs fields not verified yet.
    expect(VENDOR_SETTINGS.defender.launchBlockEvidence).toBe(false);
    expect(VENDOR_SETTINGS.crowdstrike.launchBlockEvidence).toBe(true);
    expect(VENDOR_SETTINGS.sentinelone.launchBlockEvidence).toBe(true);
    expect(VENDOR_SETTINGS.sophos.launchBlockEvidence).toBe(true);
  });

  it("every one of these vendors' alerts may prove that the EDR killed the agent", () => {
    expect(VENDOR_SETTINGS.defender.agentKillEvidence).toBe(true);
    expect(VENDOR_SETTINGS.crowdstrike.agentKillEvidence).toBe(true);
    expect(VENDOR_SETTINGS.sentinelone.agentKillEvidence).toBe(true);
    expect(VENDOR_SETTINGS.sophos.agentKillEvidence).toBe(true);
  });

  it('Cortex alerts prove neither a launch block nor an agent kill until one has been captured live', () => {
    expect(VENDOR_SETTINGS.cortex.launchBlockEvidence).toBe(false);
    expect(VENDOR_SETTINGS.cortex.agentKillEvidence).toBe(false);
  });
});
