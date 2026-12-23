import { describe, it, expect } from 'vitest';
import { buildValidTabs } from '../validTabs';

const none = { defender: false, crowdstrike: false, sentinelone: false, sophos: false, cortex: false };

describe('buildValidTabs', () => {
  it('hides the Sophos tab when Sophos is not configured', () => {
    expect(buildValidTabs(none)).not.toContain('sophos');
  });
  it('has a Proposals tab only when told the install shows proposals', () => {
    expect(buildValidTabs(none)).not.toContain('proposals');
    expect(buildValidTabs(none, true)).toContain('proposals');
  });
  it('shows the Cortex XDR tab only when configured', () => {
    expect(buildValidTabs(none)).not.toContain('cortex');
    expect(buildValidTabs({ ...none, cortex: true })).toContain('cortex');
  });
  it('shows the Sophos tab when configured', () => {
    expect(buildValidTabs({ ...none, sophos: true })).toContain('sophos');
  });
});
