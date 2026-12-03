import { describe, it, expect, vi, beforeEach } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/hooks/useAuthenticatedApi', () => ({ apiClient: api }));

const { agentApi } = await import('../agent');

describe('agent admin requests leave the organization to the server', () => {
  beforeEach(() => {
    api.get.mockReset().mockResolvedValue({ data: { data: [] } });
    api.post.mockReset().mockResolvedValue({ data: { data: { task_ids: ['t1'] } } });
  });

  it('listTokens() sends no org_id param', async () => {
    await agentApi.listTokens();
    const config = api.get.mock.calls[0][1] as { params?: Record<string, unknown> } | undefined;
    expect(config?.params ?? {}).not.toHaveProperty('org_id');
  });

  it('triggerUpdate({ agent_ids }) posts a body without org_id', async () => {
    await agentApi.triggerUpdate({ agent_ids: ['a1'] });
    expect(api.post.mock.calls[0][0]).toBe('/agent/admin/tasks/update');
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('org_id');
  });
});
