import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/hooks/useAuthenticatedApi', () => ({ apiClient: { get: getMock } }));

const { cortexAnalyticsApi } = await import('../cortexAnalytics');

beforeEach(() => {
  getMock.mockReset();
  getMock.mockResolvedValue({ data: { state: 'refused', items: [] } });
});

describe('cortexAnalyticsApi posture', () => {
  it('keeps the state beside the profiles', async () => {
    expect(await cortexAnalyticsApi.getProfiles()).toEqual({ state: 'refused', items: [] });
    expect(getMock).toHaveBeenCalledWith('/analytics/cortex/posture/profiles');
  });

  it('reads the posture routes', async () => {
    await cortexAnalyticsApi.getPostureStatus();
    expect(getMock).toHaveBeenLastCalledWith('/analytics/cortex/posture/status');
    await cortexAnalyticsApi.getProtectionScore(90);
    expect(getMock).toHaveBeenLastCalledWith('/analytics/cortex/posture/protection-score', { params: { days: 90 } });
    await cortexAnalyticsApi.getEndpointHealth();
    expect(getMock).toHaveBeenLastCalledWith('/analytics/cortex/posture/endpoint-health', { params: { days: 30 } });
    const window = { from: 'a', to: 'b' };
    await cortexAnalyticsApi.getExclusionGaps(window);
    expect(getMock).toHaveBeenLastCalledWith('/analytics/cortex/posture/exclusion-gaps', { params: window });
  });
});
