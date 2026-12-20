import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgentTask, TaskVerdict } from '@/types/agent';

// The verdict line of the task detail panel: the shared rule's answer, under
// what the test reported. When it asks, what it says, and what it never claims.

const getTaskVerdict = vi.fn();
vi.mock('@/services/api/agent', () => ({ agentApi: { getTaskVerdict: (...args: unknown[]) => getTaskVerdict(...args) } }));
const env = vi.hoisted(() => ({ served: true, allowed: true }));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ taskVerdict: env.served }) }));
vi.mock('@/hooks/useAppRole', () => ({ useHasPermission: () => env.allowed }));
const polls = vi.hoisted(() => new Map<number, () => void>());
vi.mock('@/hooks/usePolling', () => ({
  usePolling: (callback: () => void, intervalMs: number) => { polls.set(intervalMs, callback); },
}));

const { TaskVerdictLine, analyticsRunLink, verdictCaveat } = await import('../TaskVerdictLine');
const { TASK_VERDICT_REFRESH_MS } = await import('../useTaskVerdict');

const RUN_KEY = 'bundle::c0ffee00-0000-4000-8000-000000000001::WS-014::1797522924000';
const verdict = (over: Partial<TaskVerdict> = {}): TaskVerdict => ({
  state: 'detected',
  reason: 'Not blocked, but Defender raised an alert.',
  edr: null,
  edr_status: 'ok',
  in_analytics: true,
  run_key: RUN_KEY,
  hostname: 'WS-014',
  ...over,
});

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
function task(over: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 'task-1',
    type: 'execute_test',
    status: 'completed',
    completed_at: minutesAgo(20),
    result: { exit_code: 999, stdout: '', stderr: '', started_at: '', completed_at: '', execution_duration_ms: 1, hostname: 'WS-014' },
    ...over,
  } as AgentTask;
}
const show = (t: AgentTask) => render(<MemoryRouter><TaskVerdictLine task={t} /></MemoryRouter>);

beforeEach(() => {
  getTaskVerdict.mockReset();
  getTaskVerdict.mockResolvedValue(verdict());
  env.served = true;
  env.allowed = true;
  polls.clear();
});

describe('what it shows', () => {
  it('marks a verdict a person lowered by setting an EDR\'s evidence aside', async () => {
    getTaskVerdict.mockResolvedValue(verdict({
      state: 'unprotected', confirmed: 'not_detected',
      reason: 'Ran without being blocked (exit 101). EDR alerts were matched to this run; a person confirmed from the run\'s reading that they are not evidence of it, and they are not counted.',
    }));
    show(task({ id: 'task-lowered' }));
    expect(await screen.findByTestId('task-verdict-confirmed')).toHaveTextContent('confirmed by a person');
    expect(screen.getByText('Unprotected')).toBeInTheDocument();
    expect(screen.getByText('Verdict').getAttribute('title')).toContain('A person confirmed this from the run\'s reading');
    expect(screen.getByText(/they are not evidence of it/)).toBeInTheDocument();
  });

  it('marks a verdict that rests on a person\'s confirmation, and no other', async () => {
    getTaskVerdict.mockResolvedValue(verdict({ state: 'prevented', reason: 'Stopped by a control during stage 2 (S2): confirmed by a person from the run\'s reading, not by the rules.', confirmed: 'prevented' }));
    const first = show(task());
    expect(await screen.findByTestId('task-verdict-confirmed')).toHaveTextContent('confirmed by a person');
    // The note on "Verdict" no longer says the exit codes and the EDR alerts alone decided.
    expect(screen.getByText('Verdict').getAttribute('title')).toContain('A person confirmed this from the run\'s reading');
    first.unmount();
    getTaskVerdict.mockResolvedValue(verdict());
    show(task({ id: 'task-2' }));
    await screen.findByText('Detected');
    expect(screen.queryByTestId('task-verdict-confirmed')).toBeNull();
    expect(screen.getByText('Verdict').getAttribute('title')).not.toContain('A person confirmed');
  });

  it('shows the verdict, its reason and a link to the run in Analytics', async () => {
    show(task());

    expect(screen.getByText('Reading the verdict…')).toBeInTheDocument();
    expect(await screen.findByText('Detected')).toBeInTheDocument();
    expect(screen.getByText('Not blocked, but Defender raised an alert.')).toBeInTheDocument();
    expect(getTaskVerdict).toHaveBeenCalledWith('task-1');

    const link = screen.getByRole('link', { name: 'Open in Analytics' });
    const url = new URL(link.getAttribute('href')!, 'http://console.test');
    expect(url.pathname).toBe('/analytics');
    expect(url.searchParams.get('tab')).toBe('executions');
    expect(url.searchParams.get('expanded')).toBe(RUN_KEY);
    expect(url.searchParams.get('hostnames')).toBe('WS-014');
  });

  it('says "No verdict", never "Error", for a run the rule cannot judge', async () => {
    getTaskVerdict.mockResolvedValue(verdict({ state: 'error', reason: 'Stage 1 reported no verdict (999: did not complete, cause not established).' }));
    show(task());

    expect(await screen.findByText('No verdict')).toBeInTheDocument();
    expect(screen.queryByText('Error')).toBeNull();
  });

  it('has no link while the result is not in Analytics, and says no alert was weighed', async () => {
    getTaskVerdict.mockResolvedValue(verdict({ state: 'unprotected', in_analytics: false, run_key: null, hostname: null }));
    show(task());

    expect(await screen.findByText('Unprotected')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('This result is not in Analytics yet, so no EDR alert was weighed.')).toBeInTheDocument();
  });

  it('says the verdict could not be read when the request fails', async () => {
    getTaskVerdict.mockRejectedValue(new Error('down'));
    show(task());

    expect(await screen.findByText('The verdict could not be read.')).toBeInTheDocument();
  });

  it('shows nothing when the server answers that the task has no verdict', async () => {
    getTaskVerdict.mockResolvedValue(null);
    const { container } = show(task());

    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

describe('when it asks', () => {
  it.each([
    ['a server without the route', () => { env.served = false; }, task()],
    ['a user who cannot read Analytics', () => { env.allowed = false; }, task()],
    ['a command', () => {}, task({ type: 'execute_command' })],
    ['a test still running', () => {}, task({ status: 'executing', result: null })],
    ['a failed run with no EDR kill', () => {}, task({ status: 'failed' })],
  ])('never asks for %s', (_name, arrange, t) => {
    arrange();
    const { container } = show(t);

    expect(getTaskVerdict).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('asks for a failed run the EDR was proven to have stopped', async () => {
    getTaskVerdict.mockResolvedValue(verdict({ state: 'protected', reason: 'Stopped by Defender.' }));
    show(task({ status: 'failed', result: { ...task().result!, exit_code: -1, edr_terminated: { vendors: ['defender'], alert_ids: ['a1'] } } }));

    expect(await screen.findByText('Protected')).toBeInTheDocument();
  });

  it('asks once for the same task, however often the list hands it a new object', async () => {
    const view = show(task());
    await screen.findByText('Detected');

    view.rerender(<MemoryRouter><TaskVerdictLine task={task()} /></MemoryRouter>);
    view.rerender(<MemoryRouter><TaskVerdictLine task={task()} /></MemoryRouter>);

    expect(getTaskVerdict).toHaveBeenCalledTimes(1);
  });

  it('reads again once a minute while the EDR can still add to the result, and keeps the answer if that fails', async () => {
    show(task());
    await screen.findByText('Detected');

    getTaskVerdict.mockResolvedValue(verdict({ state: 'prevented', reason: 'Defender blocked it.' }));
    act(() => polls.get(TASK_VERDICT_REFRESH_MS)!());
    expect(await screen.findByText('Prevented')).toBeInTheDocument();

    getTaskVerdict.mockRejectedValue(new Error('down'));
    act(() => polls.get(TASK_VERDICT_REFRESH_MS)!());
    await waitFor(() => expect(getTaskVerdict).toHaveBeenCalledTimes(3));
    expect(screen.getByText('Prevented')).toBeInTheDocument();
  });

  it('stops reading again 72 hours after the run finished', async () => {
    show(task({ completed_at: minutesAgo(73 * 60) }));
    await screen.findByText('Detected');

    act(() => polls.get(TASK_VERDICT_REFRESH_MS)!());

    expect(getTaskVerdict).toHaveBeenCalledTimes(1);
  });

  it('drops the answer of a task that is no longer the one shown', async () => {
    let answerFirst!: (v: TaskVerdict) => void;
    getTaskVerdict.mockImplementationOnce(() => new Promise<TaskVerdict>((resolve) => { answerFirst = resolve; }));
    getTaskVerdict.mockResolvedValueOnce(verdict({ state: 'protected', reason: 'Second task.' }));
    const view = show(task());

    view.rerender(<MemoryRouter><TaskVerdictLine task={task({ id: 'task-2' })} /></MemoryRouter>);
    expect(await screen.findByText('Protected')).toBeInTheDocument();
    await act(async () => { answerFirst(verdict({ state: 'unprotected', reason: 'First task.' })); });

    expect(screen.getByText('Protected')).toBeInTheDocument();
    expect(screen.queryByText('Unprotected')).toBeNull();
  });
});

describe('verdictCaveat', () => {
  it('says when only the exit codes were read', () => {
    expect(verdictCaveat(verdict(), false)).toBeNull();
    expect(verdictCaveat(verdict({ edr_status: 'not_configured' }), false)).toBe('Analytics is not connected, so only the exit codes were read.');
    expect(verdictCaveat(verdict({ edr_status: 'unavailable' }), false)).toBe('Analytics could not be read, so only the exit codes were read.');
  });

  it('says nothing for a cyber-hygiene bundle, whose verdict never reads an alert', () => {
    expect(verdictCaveat(verdict({ edr_status: 'not_configured', in_analytics: false }), true)).toBeNull();
  });
});

describe('analyticsRunLink', () => {
  it('needs both the run key and the host', () => {
    expect(analyticsRunLink(verdict({ run_key: null }))).toBeNull();
    expect(analyticsRunLink(verdict({ hostname: null }))).toBeNull();
  });
});
