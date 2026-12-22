import { useEffect, useState } from 'react';
import { agentApi } from '@/services/api/agent';
import { useCapabilities } from '@/hooks/useCapabilities';
import { useHasPermission } from '@/hooks/useAppRole';
import { usePolling } from '@/hooks/usePolling';
import type { AgentTask, TaskVerdict } from '@/types/agent';
import { normalizeUtc } from './taskFormat';

export type TaskVerdictState =
  /** Nothing to show: not a finished test, a server without the route, or no permission to read Analytics. */
  | { state: 'none' }
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'ready'; verdict: TaskVerdict };

/** Read again this often while the EDR can still add to the result. */
export const TASK_VERDICT_REFRESH_MS = 60_000;
/** The EDR passes re-check a result for this long; after it the verdict no longer changes. */
const SETTLED_AFTER_MS = 72 * 3_600_000;

/** A test task that can have a verdict: it completed, or it failed and the EDR was proven to have stopped it. */
function canHaveVerdict(task: AgentTask): boolean {
  if (task.type !== 'execute_test') return false;
  return task.status === 'completed' ? task.result != null : task.status === 'failed' && task.result?.edr_terminated != null;
}

/**
 * The verdict of the task a detail panel shows, by the rule Analytics, campaigns
 * and the Finished email share (exit codes plus the EDR's alerts). The panel's
 * own words come from the exit codes alone; this is the other half.
 *
 * Fetched by id when the task is shown, and again once a minute while it
 * finished less than 72 hours ago: the EDR's alerts arrive minutes after a run
 * and can turn "Unprotected" into "Detected" while the panel is open. A refresh
 * that fails keeps the verdict it had.
 */
export function useTaskVerdict(task: AgentTask, refreshKey = 0): TaskVerdictState {
  const { taskVerdict: served } = useCapabilities();
  const allowed = useHasPermission('analytics:dashboards:read');
  const wanted = served && allowed && canHaveVerdict(task);
  // The list refreshes with new objects for the same task: ask once per task and state.
  // `refreshKey` changes when the run's override did: the verdict is read again at once.
  const key = `${task.id}|${task.status}|${refreshKey}`;
  const [answer, setAnswer] = useState<{ key: string; verdict: TaskVerdict | null } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const finishedMs = task.completed_at ? Date.parse(normalizeUtc(task.completed_at)) : NaN;
  const settled = Number.isFinite(finishedMs) && Date.now() - finishedMs > SETTLED_AFTER_MS;
  usePolling(() => {
    if (wanted && !settled) setTick((n) => n + 1);
  }, TASK_VERDICT_REFRESH_MS);

  useEffect(() => {
    if (!wanted) return;
    // An answer for a task that is no longer the one shown is dropped.
    let current = true;
    agentApi.getTaskVerdict(task.id).then(
      (verdict) => {
        if (!current) return;
        setAnswer({ key, verdict });
        setFailedKey(null);
      },
      () => {
        if (current) setFailedKey(key);
      },
    );
    return () => {
      current = false;
    };
  }, [wanted, key, task.id, tick]);

  if (!wanted) return { state: 'none' };
  if (answer?.key === key) return answer.verdict ? { state: 'ready', verdict: answer.verdict } : { state: 'none' };
  return failedKey === key ? { state: 'error' } : { state: 'loading' };
}
