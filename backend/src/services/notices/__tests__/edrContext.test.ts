import { describe, it, expect } from 'vitest';
import type { IntegrationsSettingsService } from '../../integrations/settings.js';
import { noticeEdrContext } from '../edrContext.js';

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
    getCortexAutoResolveMode: () => 'disabled',
  } as unknown as IntegrationsSettingsService;
}

describe('notice EDR context', () => {
  it('lists every configured EDR, SentinelOne, Sophos and Cortex XDR included, with its auto-resolve mode', () => {
    expect(noticeEdrContext(stub({ defender: true, crowdstrike: true, sentinelone: true, sophos: true, cortex: true }))).toEqual([
      { vendor: 'Microsoft Defender', autoResolve: 'enabled' },
      { vendor: 'CrowdStrike Falcon', autoResolve: 'dry_run' },
      { vendor: 'SentinelOne Singularity', autoResolve: 'disabled' },
      { vendor: 'Sophos Intercept X', autoResolve: 'dry_run' },
      { vendor: 'Palo Alto Cortex XDR', autoResolve: 'disabled' },
    ]);
  });

  it('is empty when no EDR is configured', () => {
    expect(noticeEdrContext(stub({ defender: false, crowdstrike: false, sentinelone: false, sophos: false, cortex: false }))).toEqual([]);
  });
});
