import { agentApi } from '@/services/api/agent';
import type { TaskTestMetadata, ScheduleConfig } from '@/types/agent';
import type { ExecutionConfigState } from './ExecutionConfig';

/** Server limit for POST /agent/admin/tasks/batch. */
export const MAX_BATCH = 50;

const EMPTY_METADATA: TaskTestMetadata = {
  category: '',
  subcategory: '',
  techniques: [],
  tactics: [],
  threat_actor: '',
  target: [],
  complexity: '',
  tags: [],
  score: null,
  integrations: [],
};

/** One test to send, with the agents it goes to. */
export interface DispatchRun {
  test: { uuid: string; name: string };
  binaryName: string;
  agentIds: string[];
}

export interface DispatchResult {
  kind: 'tasks' | 'schedules';
  created: number;
  /** uuids of the tests whose request succeeded, in order. */
  sent: string[];
  /** Set when a request failed; nothing after it was sent. */
  failure?: { message: string };
}

export function buildScheduleConfig(config: ExecutionConfigState): ScheduleConfig {
  // Omit the mode for plain 'fixed'; the backend treats a missing mode as 'fixed'.
  const mode = config.randomizeMode !== 'fixed' ? config.randomizeMode : undefined;
  switch (config.scheduleType) {
    case 'once':
      return { date: config.scheduleDate, time: config.scheduleTime, randomize_mode: mode };
    case 'daily':
      return { time: config.scheduleTime, randomize_mode: mode };
    case 'weekly':
      return { days: config.scheduleDays, time: config.scheduleTime, randomize_mode: mode };
    case 'monthly':
      return { dayOfMonth: config.scheduleDayOfMonth, time: config.scheduleTime, randomize_mode: mode };
  }
}

export function isScheduleValid(config: ExecutionConfigState): boolean {
  if (config.activeTab !== 'schedule') return true;
  if (config.randomizeMode === 'fixed' && !config.scheduleTime) return false;
  if (config.scheduleType === 'once' && !config.scheduleDate) return false;
  if (config.scheduleType === 'once' && config.scheduleDate) {
    // Randomized: any date from today on (the server refuses a closed window).
    if (config.randomizeMode !== 'fixed') {
      if (config.scheduleDate < new Date().toLocaleDateString('en-CA')) return false;
    } else if (new Date(`${config.scheduleDate}T${config.scheduleTime}`) <= new Date()) {
      return false;
    }
  }
  if (config.scheduleType === 'weekly' && config.scheduleDays.length === 0) return false;
  return true;
}

function failureOf(err: unknown): { message: string } {
  return { message: err instanceof Error ? err.message : 'Failed to create' };
}

/**
 * Sends each run to its own agents, as tasks (Run Now) or schedules. Never
 * rejects for a failed request: it stops at the first failure and says how
 * far it got, so the caller can tell the user what was already created.
 */
export async function dispatchRuns(
  runs: DispatchRun[],
  config: ExecutionConfigState,
  orgId: string,
  caps: { preExecutionNotices: boolean },
): Promise<DispatchResult> {
  const toSend = runs.filter((r) => r.agentIds.length > 0);
  const execution_timeout = parseInt(config.timeout) || 300;
  const priority = parseInt(config.priority) || 1;
  const target_index = config.targetIndex || undefined;

  if (config.activeTab === 'schedule') {
    const result: DispatchResult = { kind: 'schedules', created: 0, sent: [] };
    for (const { test, binaryName, agentIds } of toSend) {
      try {
        await agentApi.createSchedule({
          name: config.scheduleName || undefined,
          agent_ids: agentIds,
          org_id: orgId,
          test_uuid: test.uuid,
          test_name: test.name,
          binary_name: binaryName,
          execution_timeout,
          priority,
          metadata: EMPTY_METADATA,
          schedule_type: config.scheduleType,
          schedule_config: buildScheduleConfig(config),
          timezone: config.scheduleTimezone,
          target_index,
        });
      } catch (err) {
        return { ...result, failure: failureOf(err) };
      }
      result.created++;
      result.sent.push(test.uuid);
    }
    return result;
  }

  const result: DispatchResult = { kind: 'tasks', created: 0, sent: [] };
  const requests = toSend.map(({ test, binaryName, agentIds }) => ({
    agent_ids: agentIds,
    test_uuid: test.uuid,
    test_name: test.name,
    binary_name: binaryName,
    execution_timeout,
    priority,
    metadata: EMPTY_METADATA,
    target_index,
  }));

  if (requests.length > 1 && caps.preExecutionNotices) {
    // Several tests in one Run: one batch request, so one pre-execution
    // notice (one email) covers them all; all-or-nothing on the server.
    // The server takes at most MAX_BATCH tests per request.
    for (let i = 0; i < requests.length; i += MAX_BATCH) {
      const chunk = requests.slice(i, i + MAX_BATCH);
      try {
        const taskIds = await agentApi.createTasksBatch({ org_id: orgId, requests: chunk });
        result.created += taskIds.reduce((n, ids) => n + ids.length, 0);
      } catch (err) {
        return { ...result, failure: failureOf(err) };
      }
      result.sent.push(...chunk.map((q) => q.test_uuid));
    }
    return result;
  }

  for (const request of requests) {
    try {
      const taskIds = await agentApi.createTasks({ ...request, org_id: orgId });
      result.created += taskIds.length;
    } catch (err) {
      return { ...result, failure: failureOf(err) };
    }
    result.sent.push(request.test_uuid);
  }
  return result;
}

/** `agents` = distinct agents in the runs that were asked for; `unsent` = tests asked for and not sent. */
export function dispatchMessage(result: DispatchResult, agents: number, unsent: number): string {
  const noun = result.kind === 'schedules' ? 'schedule(s)' : 'task(s)';
  if (!result.failure) return `Created ${result.created} ${noun} for ${agents} agent(s)`;
  if (result.created === 0) return `Error: ${result.failure.message}`;
  return `Created ${result.created} ${noun} for ${result.sent.length} test(s). Then a request failed: ${result.failure.message}. ${unsent} test(s) were not sent.`;
}
