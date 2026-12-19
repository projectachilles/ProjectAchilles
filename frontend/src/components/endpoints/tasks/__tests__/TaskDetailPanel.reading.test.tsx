import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { AgentTask } from '@/types/agent';

// Which task the detail panel asks a reading for. The card itself is tested in
// components/readings.

vi.mock('@/components/readings/RunReading', () => ({
  RunReading: ({ taskId, refreshKey }: { taskId: string | null | undefined; refreshKey?: string }) => (
    <div data-testid="reading-stub" data-task={taskId ?? ''} data-refresh={refreshKey ?? ''} />
  ),
}));

const { default: TaskDetailPanel } = await import('../TaskDetailPanel');

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 't1',
    agent_id: 'agent-1',
    agent_hostname: 'WS-014',
    type: 'execute_test',
    priority: 5,
    status: 'completed',
    payload: { test_uuid: 'u', test_name: 'Encrypted tunnel', binary_name: 't.exe', execution_timeout: 300 } as AgentTask['payload'],
    result: {
      exit_code: 999, stdout: '', stderr: '', execution_duration_ms: 300,
      started_at: '2026-10-28T12:00:00Z', completed_at: '2026-10-28T12:00:01Z', hostname: 'WS-014',
    },
    notes: null,
    notes_history: [],
    created_at: '2026-10-28 12:00:00',
    assigned_at: null,
    completed_at: '2026-10-28 12:00:01',
    batch_id: 'batch-1',
    ...overrides,
  };
}

describe('the reading of the task shown', () => {
  it('asks for the reading of a test task, under the verdict', () => {
    render(<TaskDetailPanel task={task()} />);
    expect(screen.getByTestId('reading-stub')).toHaveAttribute('data-task', 't1');
  });

  it('has the reading asked for again when the task\'s status changes: a panel left open on a running task gets its card', () => {
    const { rerender } = render(<TaskDetailPanel task={task({ status: 'executing', result: null })} />);
    expect(screen.getByTestId('reading-stub')).toHaveAttribute('data-refresh', 'executing');
    rerender(<TaskDetailPanel task={task()} />);
    expect(screen.getByTestId('reading-stub')).toHaveAttribute('data-refresh', 'completed');
  });

  it('asks for none for a command task', () => {
    const payload = { test_uuid: '', test_name: '', binary_name: '', execution_timeout: 60, command: 'whoami' } as AgentTask['payload'];
    render(<TaskDetailPanel task={task({ type: 'execute_command', payload })} />);
    expect(screen.getByTestId('reading-stub')).toHaveAttribute('data-task', '');
  });
});
