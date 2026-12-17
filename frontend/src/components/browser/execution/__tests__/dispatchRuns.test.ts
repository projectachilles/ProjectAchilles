import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DispatchRun } from '../dispatchRuns';

const api = vi.hoisted(() => ({
  createTasks: vi.fn(),
  createTasksBatch: vi.fn(),
  createSchedule: vi.fn(),
}));

vi.mock('@/services/api/agent', () => ({
  agentApi: {
    createTasks: api.createTasks,
    createTasksBatch: api.createTasksBatch,
    createSchedule: api.createSchedule,
  },
}));

const { dispatchRuns, dispatchMessage } = await import('../dispatchRuns');
const { getDefaultConfigState } = await import('../ExecutionConfig');

const run = (uuid: string, agentIds: string[]): DispatchRun => ({
  test: { uuid, name: `Test ${uuid}` },
  binaryName: `${uuid}.exe`,
  agentIds,
});

const cfg = getDefaultConfigState();

beforeEach(() => {
  vi.resetAllMocks();
});

describe('dispatchRuns', () => {
  it('sends each test with its own agents in one batch', async () => {
    api.createTasksBatch.mockResolvedValue([['k1', 'k2'], ['k3']]);
    const r = await dispatchRuns([run('t1', ['a1', 'a2']), run('t2', ['a3'])], cfg, 'default', { preExecutionNotices: true });
    expect(api.createTasksBatch).toHaveBeenCalledTimes(1);
    const { org_id, requests } = api.createTasksBatch.mock.calls[0][0];
    expect(org_id).toBe('default');
    expect(requests.map((q: { test_uuid: string; agent_ids: string[] }) => [q.test_uuid, q.agent_ids])).toEqual([['t1', ['a1', 'a2']], ['t2', ['a3']]]);
    expect(r).toEqual({ kind: 'tasks', created: 3, sent: ['t1', 't2'] });
  });

  it('drops a test with no agents', async () => {
    api.createTasks.mockResolvedValue(['k1']);
    const r = await dispatchRuns([run('t1', []), run('t2', ['a1'])], cfg, 'default', { preExecutionNotices: true });
    expect(api.createTasksBatch).not.toHaveBeenCalled();
    expect(api.createTasks).toHaveBeenCalledTimes(1);
    expect(r.sent).toEqual(['t2']);
  });

  it('splits more than 50 tests into batches of 50', async () => {
    api.createTasksBatch.mockImplementation(async ({ requests }: { requests: unknown[] }) => requests.map(() => ['k']));
    const r = await dispatchRuns(Array.from({ length: 120 }, (_, i) => run(`t${i}`, ['a1'])), cfg, 'default', { preExecutionNotices: true });
    expect(api.createTasksBatch.mock.calls.map((c) => c[0].requests.length)).toEqual([50, 50, 20]);
    expect(r.created).toBe(120);
  });

  it('a failed second batch reports the first as sent and sends no third', async () => {
    api.createTasksBatch.mockResolvedValueOnce(Array.from({ length: 50 }, () => ['k'])).mockRejectedValueOnce(new Error("No binary was built for OS 'linux'"));
    const r = await dispatchRuns(Array.from({ length: 120 }, (_, i) => run(`t${i}`, ['a1'])), cfg, 'default', { preExecutionNotices: true });
    expect(api.createTasksBatch).toHaveBeenCalledTimes(2);
    expect(r.created).toBe(50);
    expect(r.sent).toHaveLength(50);
    expect(r.failure).toEqual({ message: "No binary was built for OS 'linux'" });
    expect(dispatchMessage(r, 1, 70)).toBe("Created 50 task(s) for 50 test(s). Then a request failed: No binary was built for OS 'linux'. 70 test(s) were not sent.");
  });

  it('without the notices capability sends one request per test', async () => {
    api.createTasks.mockResolvedValue(['k']);
    await dispatchRuns([run('t1', ['a1']), run('t2', ['a2'])], cfg, 'default', { preExecutionNotices: false });
    expect(api.createTasks).toHaveBeenCalledTimes(2);
    expect(api.createTasksBatch).not.toHaveBeenCalled();
  });

  it('schedule mode creates one schedule per test with its agents', async () => {
    api.createSchedule.mockResolvedValue({ id: 's' });
    const r = await dispatchRuns([run('t1', ['a1']), run('t2', ['a2', 'a3'])], { ...cfg, activeTab: 'schedule' }, 'default', { preExecutionNotices: true });
    expect(api.createSchedule.mock.calls.map((c) => [c[0].test_uuid, c[0].agent_ids])).toEqual([['t1', ['a1']], ['t2', ['a2', 'a3']]]);
    expect(r).toEqual({ kind: 'schedules', created: 2, sent: ['t1', 't2'] });
  });

  it('a failed second schedule reports the first as sent and sends no third', async () => {
    api.createSchedule.mockResolvedValueOnce({ id: 's1' }).mockRejectedValueOnce(new Error('Invalid schedule'));
    const r = await dispatchRuns([run('t1', ['a1']), run('t2', ['a2']), run('t3', ['a3'])], { ...cfg, activeTab: 'schedule' }, 'default', { preExecutionNotices: true });
    expect(api.createSchedule).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ kind: 'schedules', created: 1, sent: ['t1'], failure: { message: 'Invalid schedule' } });
  });

  it('messages', () => {
    expect(dispatchMessage({ kind: 'tasks', created: 3, sent: ['t1'] }, 2, 0)).toBe('Created 3 task(s) for 2 agent(s)');
    expect(dispatchMessage({ kind: 'schedules', created: 2, sent: ['t1', 't2'] }, 3, 0)).toBe('Created 2 schedule(s) for 3 agent(s)');
    expect(dispatchMessage({ kind: 'tasks', created: 0, sent: [], failure: { message: 'boom' } }, 1, 2)).toBe('Error: boom');
  });
});
