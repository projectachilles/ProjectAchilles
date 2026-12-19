import { useEffect, useRef, useState } from 'react';
import { runReadingsApi } from '@/services/api/runReadings';
import type { RunReading } from '@/services/api/runReadings';
import { useCapabilities } from '@/hooks/useCapabilities';
import { useHasPermission } from '@/hooks/useAppRole';
import { usePolling } from '@/hooks/usePolling';

export type RunReadingState =
  /** Nothing to show: no task, no reading, a server without readings, or a user who may not read them. */
  | { state: 'none' }
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'ready'; reading: RunReading };

/** Ask again this often while a reading is on its way. */
export const RUN_READING_REFRESH_MS = 60_000;
/**
 * With readings on and nothing to show yet, ask again every fifth minute, for
 * half an hour: a run is first looked at some 15 to 20 minutes after it
 * finishes, and from then on the answer says a reading is on its way.
 */
export const RUN_READING_SLOW_EVERY = 5;
export const RUN_READING_SLOW_MINUTES = 30;

const notFound = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { response?: { status?: number } }).response?.status === 404;

/**
 * A model's reading of the run a detail view shows, by task id. Fetched when
 * the run is shown and whenever `refreshKey` changes (a page passes what it
 * knows changes with the run, such as its status). It asks again once a minute
 * while a reading is on its way, and for half an hour at a slower pace while
 * readings are on and the run has none; never while readings are off. An
 * answer for a run that is no longer the one shown is dropped; a refresh that
 * fails keeps what it had.
 *
 * A result that did not come from a task (its id is no task's) has no reading:
 * the server's 404 reads as nothing to show, not as an error.
 */
export function useRunReading(taskId: string | null | undefined, refreshKey?: string | number | null): RunReadingState {
  const { runReadings: served } = useCapabilities();
  const allowed = useHasPermission('endpoints:tasks:read', 'analytics:dashboards:read');
  const wanted = served && allowed && !!taskId;
  const [answer, setAnswer] = useState<{ taskId: string; reading: RunReading | null; enabled: boolean } | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  /** Minutes since the run shown was first asked for. */
  const minutes = useRef({ taskId: '', n: 0 });

  const mine = wanted && answer?.taskId === taskId ? answer : null;
  const waiting = mine?.reading?.state === 'waiting';
  const mayCome = !!mine && mine.reading === null && mine.enabled;
  usePolling(() => {
    if (!taskId) return;
    if (minutes.current.taskId !== taskId) minutes.current = { taskId, n: 0 };
    const n = (minutes.current.n += 1);
    if (waiting || (mayCome && n <= RUN_READING_SLOW_MINUTES && n % RUN_READING_SLOW_EVERY === 0)) setTick((t) => t + 1);
  }, RUN_READING_REFRESH_MS);

  useEffect(() => {
    if (!wanted || !taskId) return;
    let current = true;
    runReadingsApi.getReading(taskId).then(
      ({ reading, enabled }) => {
        if (!current) return;
        setAnswer({ taskId, reading, enabled });
        setFailedId(null);
      },
      (err: unknown) => {
        if (!current) return;
        if (notFound(err)) setAnswer({ taskId, reading: null, enabled: false });
        else setFailedId(taskId);
      },
    );
    return () => {
      current = false;
    };
  }, [wanted, taskId, refreshKey, tick]);

  if (!wanted) return { state: 'none' };
  if (answer?.taskId === taskId) return answer.reading ? { state: 'ready', reading: answer.reading } : { state: 'none' };
  return failedId === taskId ? { state: 'error' } : { state: 'loading' };
}
