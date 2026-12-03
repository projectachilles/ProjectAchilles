import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({ createUninstallTasks: vi.fn() }));
vi.mock('@/services/api/agent', () => ({ agentApi: api }));

import UninstallDialog from '../UninstallDialog';
import type { AgentSummary } from '@/types/agent';

describe('UninstallDialog', () => {
  it('sends no org_id: the server uses the caller organization', async () => {
    api.createUninstallTasks.mockResolvedValue(['t1']);
    const agents = [{ id: 'a1', hostname: 'host-1' }] as unknown as AgentSummary[];
    render(<UninstallDialog open onClose={vi.fn()} agents={agents} onUninstalled={vi.fn()} />);
    await userEvent.click(screen.getAllByRole('checkbox')[1]);
    await userEvent.click(screen.getByRole('button', { name: /^uninstall/i }));
    expect(api.createUninstallTasks).toHaveBeenCalledTimes(1);
    expect(api.createUninstallTasks.mock.calls[0][0]).not.toHaveProperty('org_id');
    expect(api.createUninstallTasks.mock.calls[0][0].agent_ids).toEqual(['a1']);
  });
});
