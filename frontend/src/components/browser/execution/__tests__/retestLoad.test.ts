import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AgentSummary } from '@/types/agent';

const api = vi.hoisted(() => ({ listAgents: vi.fn() }));

vi.mock('@/services/api/agent', () => ({ agentApi: { listAgents: api.listAgents } }));
vi.mock('@/services/api/browser', () => ({ browserApi: {} }));

const { loadActiveAgents } = await import('../retestLoad');

const agent = (id: string): AgentSummary => ({ id, hostname: id, status: 'active' } as unknown as AgentSummary);
const others = (from: number, count: number) => Array.from({ length: count }, (_, i) => agent(`o${from + i}`));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('loadActiveAgents', () => {
  it('reads the list again from the top when a page repeated agents, and finds the one it missed', async () => {
    // Pass 1: page 2 repeats o999 (agents moved between the two requests); a1 is never read.
    // Pass 2: a1 has moved to the head of the list.
    api.listAgents
      .mockResolvedValueOnce({ agents: others(0, 1000), total: 1001 })
      .mockResolvedValueOnce({ agents: [agent('o999')], total: 1001 })
      .mockResolvedValueOnce({ agents: [agent('a1'), ...others(0, 999)], total: 1001 })
      .mockResolvedValueOnce({ agents: [agent('o999')], total: 1001 });

    const agents = await loadActiveAgents();

    expect(api.listAgents.mock.calls.map((c) => c[0].offset)).toEqual([0, 1000, 0, 1000]);
    expect(agents).toHaveLength(1001);
    expect(new Set(agents.map((a) => a.id)).size).toBe(1001);
    expect(agents.map((a) => a.id)).toContain('a1');
  });

  it('stops after three passes when the distinct count never reaches the total', async () => {
    api.listAgents.mockImplementation(async ({ offset }: { offset: number }) =>
      offset === 0 ? { agents: others(0, 1000), total: 1001 } : { agents: [agent('o0')], total: 1001 },
    );

    const agents = await loadActiveAgents();

    expect(api.listAgents).toHaveBeenCalledTimes(6);
    expect(agents).toHaveLength(1000);
  });

  it('reads one pass when every agent was read', async () => {
    api.listAgents.mockResolvedValueOnce({ agents: [agent('a1'), agent('a2')], total: 2 });

    expect((await loadActiveAgents()).map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(api.listAgents).toHaveBeenCalledTimes(1);
  });
});
