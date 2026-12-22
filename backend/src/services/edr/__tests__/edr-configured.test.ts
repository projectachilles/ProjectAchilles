import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';

let edrConfigured = { defender: false, crowdstrike: false, sentinelone: false, sophos: false, cortex: false };
vi.mock('../../integrations/settings.js', () => ({
  IntegrationsSettingsService: class {
    isDefenderConfigured = () => edrConfigured.defender;
    isCrowdStrikeConfigured = () => edrConfigured.crowdstrike;
    isSentinelOneConfigured = () => edrConfigured.sentinelone;
    isSophosConfigured = () => edrConfigured.sophos;
    isCortexConfigured = () => edrConfigured.cortex;
    getSophosAutoResolveMode = () => 'disabled';
  },
}));

const { isAnyEdrConfigured, configuredVendorIndices, launchBlockVendorIndices, agentKillVendorIndices } =
  await import('../edr-configured.js');
const { VENDOR_SETTINGS } = await import('../vendor-settings.js');

describe('isAnyEdrConfigured', () => {
  it('is true when any one EDR is configured', () => {
    edrConfigured = { defender: false, crowdstrike: false, sentinelone: false, sophos: false, cortex: false };
    expect(isAnyEdrConfigured()).toBe(false);
    edrConfigured = { defender: false, crowdstrike: true, sentinelone: false, sophos: false, cortex: false };
    expect(isAnyEdrConfigured()).toBe(true);
    expect(configuredVendorIndices()).toEqual([{ vendor: 'crowdstrike', index: 'achilles-crowdstrike' }]);
    edrConfigured = { defender: false, crowdstrike: false, sentinelone: false, sophos: true, cortex: false };
    expect(configuredVendorIndices()).toEqual([{ vendor: 'sophos', index: 'achilles-sophos' }]);
  });
});

describe('Cortex XDR', () => {
  it('is a configured EDR with its own index, and no launch-block or agent-kill evidence', () => {
    edrConfigured = { defender: false, crowdstrike: false, sentinelone: false, sophos: false, cortex: true };
    expect(isAnyEdrConfigured()).toBe(true);
    expect(configuredVendorIndices()).toEqual([{ vendor: 'cortex', index: 'achilles-cortex' }]);
    expect(launchBlockVendorIndices()).toEqual([]);
    expect(agentKillVendorIndices()).toEqual([]);
  });
});

describe('launchBlockVendorIndices', () => {
  it('lists the configured vendors that may prove a launch block, never Defender', () => {
    edrConfigured = { defender: true, crowdstrike: true, sentinelone: false, sophos: true, cortex: false };
    expect(launchBlockVendorIndices()).toEqual([
      { vendor: 'crowdstrike', index: 'achilles-crowdstrike' },
      { vendor: 'sophos', index: 'achilles-sophos' },
    ]);
    edrConfigured = { defender: true, crowdstrike: false, sentinelone: false, sophos: false, cortex: false };
    expect(launchBlockVendorIndices()).toEqual([]);
  });
});

describe('agentKillVendorIndices', () => {
  it('lists the configured vendors that may prove an agent kill', () => {
    edrConfigured = { defender: true, crowdstrike: false, sentinelone: false, sophos: true, cortex: false };
    expect(agentKillVendorIndices()).toEqual(configuredVendorIndices());
    VENDOR_SETTINGS.sophos.agentKillEvidence = false;
    try {
      expect(agentKillVendorIndices()).toEqual([{ vendor: 'defender', index: 'achilles-defender' }]);
    } finally {
      VENDOR_SETTINGS.sophos.agentKillEvidence = true;
    }
  });
});

describe('import boundaries', () => {
  // services/notices/ must not load tasks.service.ts (import cycle).
  it('keeps the settings-only module and notices off the reconciler and tasks.service', () => {
    const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    const own = read('../edr-configured.ts');
    expect(own).not.toMatch(/from '\.\.\/agent\//);
    expect(own).not.toContain('agent-kill-reconcile');
    const notices = read('../../notices/notices.service.ts');
    expect(notices).not.toMatch(/from '[^']*agent-kill-reconcile\.service/);
    expect(notices).not.toMatch(/from '[^']*tasks\.service/);
  });
});
