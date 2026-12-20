// The verdict of one finished test task, by the rule Analytics, campaigns and
// the Finished email share (judgeTask → cellVerdict): the stage exit codes plus
// the EDR flags stored on the result's Elasticsearch documents. The Tasks page
// itself words a task by what the test reported (exit codes only); its detail
// panel asks here for the verdict, so the two can no longer give different
// answers under the same word.

import { fetchEdrDocs } from '../outcomes/edr.js';
import type { EdrStatus } from '../outcomes/edr.js';
import { controlsOf, resultDocIds } from '../outcomes/verdict.js';
import type { Verdict, VerdictState } from '../outcomes/verdict.js';
import { judgeTask } from '../notices/finishedFindings.js';
import { getSourceField } from '../reports/stageOutcome.js';
import type { Task } from '../../types/agent.js';

const HYGIENE = 'cyber-hygiene';

/** What the run's key in the Executions list is made of (RUN_GROUP_KEY_SCRIPT in analytics/elasticsearch.ts). */
const RUN_KEY_FIELDS = ['routing.hostname', 'routing.event_time', 'f0rtika.bundle_id', 'f0rtika.test_uuid'];

export interface TaskVerdictView {
  state: VerdictState;
  /** The verdict's reason, as the campaign matrix and the Finished email word it. */
  reason: string;
  /** "Defender: alert raised", "unavailable", or null when no EDR said anything. */
  edr: string | null;
  /** Whether the result's documents could be read: anything but `ok` means exit codes alone decided. */
  edr_status: EdrStatus;
  /** The result's documents were found, so the EDR's alerts were weighed. */
  in_analytics: boolean;
  /** This run's key in the Executions list (`expanded=`), when its documents were found. */
  run_key: string | null;
  hostname: string | null;
  /** Set when the verdict rests on a person's confirmation of the run's reading, and not on the rules alone. */
  confirmed?: Verdict['confirmed'];
}

/**
 * The Executions list key of the run a result document belongs to. Mirrors
 * RUN_GROUP_KEY_SCRIPT: change both. Null when the document lacks a part.
 */
export function runKeyOf(source: Record<string, unknown>): { key: string; hostname: string } | null {
  const hostname = getSourceField(source, 'routing.hostname');
  const time = getSourceField(source, 'routing.event_time');
  const ms = typeof time === 'string' ? Date.parse(time) : typeof time === 'number' ? time : NaN;
  if (typeof hostname !== 'string' || !hostname || !Number.isFinite(ms)) return null;
  const isControl = getSourceField(source, 'f0rtika.is_bundle_control') === true;
  const id = getSourceField(source, isControl ? 'f0rtika.bundle_id' : 'f0rtika.test_uuid');
  if (typeof id !== 'string' || !id) return null;
  return { key: `${isControl ? 'bundle' : 'standalone'}::${id}::${hostname}::${ms}`, hostname };
}

/**
 * The verdict of a finished execute_test task, or null when it has none: another
 * task type, a run still in progress, or a run that failed with no proof that an
 * EDR stopped it. Never throws for Elasticsearch: an unconfigured or failing
 * store answers from exit codes and says so in `edr_status`.
 */
export async function getTaskVerdict(task: Task): Promise<TaskVerdictView | null> {
  if (task.type !== 'execute_test') return null;
  if (task.status !== 'completed' && task.status !== 'failed') return null;
  const result = task.result ?? null;
  const category = task.payload?.metadata?.category ?? result?.bundle_results?.bundle_category ?? null;
  const controls = controlsOf(result?.bundle_results?.controls);

  // A hygiene bundle's verdict needs no document; one is read only to find the run in Analytics.
  const ids = task.status === 'completed'
    ? category === HYGIENE
      ? controls ? [`${task.id}::${controls[0].control_id}`] : []
      : resultDocIds(task.id, category, controls)
    : [task.id];
  const edr = await fetchEdrDocs(ids, RUN_KEY_FIELDS);

  const { verdict } = judgeTask({ id: task.id, status: task.status, category, result }, edr);
  if (!verdict) return null;

  let run: ReturnType<typeof runKeyOf> = null;
  for (const id of ids) {
    const source = edr.docs.get(id);
    run = source ? runKeyOf(source) : null;
    if (run) break;
  }
  return {
    state: verdict.state,
    reason: verdict.reason,
    edr: verdict.edr,
    edr_status: edr.status,
    in_analytics: edr.docs.size > 0,
    run_key: run?.key ?? null,
    hostname: run?.hostname ?? null,
    // Only where the verdict rests on a person's confirmation: a task without one answers as it always did.
    ...(verdict.confirmed ? { confirmed: verdict.confirmed } : {}),
  };
}
