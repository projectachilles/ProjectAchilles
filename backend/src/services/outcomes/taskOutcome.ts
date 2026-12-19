// What a finished security-test task means, from its exit code(s). The
// frontend twin is frontend/src/utils/testOutcome.ts (task labels); both are
// pinned by the same golden table, so the Tasks page tiles always agree with
// the task rows. Change BOTH together.
//
// Same rules as the campaign verdict (verdict.ts) without EDR documents: a
// bundle is Protected when any stage was blocked, else Unprotected when one ran;
// a watchdog-failed run that the EDR reconciliation pass proved was killed by
// the EDR (result.edr_terminated) is Protected.

import { resolveErrorName } from './exitCodes.js';
import type { TaskResult, TaskStatus, TaskType } from '../../types/agent.js';

export type TaskOutcomeKind = 'protected' | 'unprotected' | 'not-run' | 'run-failed' | 'test-error' | 'inconclusive';

const PROTECTED_CODES = new Set([105, 126, 127]);

function exitKind(code: number): TaskOutcomeKind {
  if (PROTECTED_CODES.has(code)) return 'protected';
  if (code === 101) return 'unprotected';
  if (code === 260) return 'not-run';
  if (code === -1) return 'run-failed';
  if (code === 999 || code === 1) return 'test-error';
  return 'inconclusive';
}

/** The outcome of a finished execute_test task; null for other task types and unfinished runs. */
export function classifyTaskOutcome(task: { type: TaskType; status: TaskStatus; result: TaskResult | null }): TaskOutcomeKind | null {
  if (task.type !== 'execute_test') return null;
  if (task.status === 'failed') return task.result?.edr_terminated ? 'protected' : 'run-failed';
  if (task.status !== 'completed' || !task.result) return null;

  const code = task.result.exit_code;
  const bundle = task.result.bundle_results;
  const controls = Array.isArray(bundle?.controls)
    ? bundle.controls.filter((c) => typeof c?.control_id === 'string' && typeof c?.exit_code === 'number')
    : [];
  if (controls.length > 0 && bundle?.bundle_category !== 'cyber-hygiene') {
    if (controls.some((c) => !c.skipped && PROTECTED_CODES.has(c.exit_code))) return 'protected';
    if (controls.some((c) => !c.skipped && c.exit_code === 101)) return 'unprotected';
  }
  return exitKind(code);
}

/**
 * Where a task counts in a run's summary, and on the Tasks activity strip: tests by outcome, the other
 * task types by how they ended. The frontend twin is taskBucket in frontend/src/utils/testOutcome.ts
 * (the run timeline's marks); both read __tests__/fixtures/taskBucketGolden.json. Change both.
 */
export type TaskBucket = 'unprotected' | 'no-verdict' | 'in-progress' | 'protected' | 'completed' | 'failed';

const IN_PROGRESS: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['pending', 'assigned', 'downloading', 'executing']);

export function taskBucket(task: { type: TaskType; status: TaskStatus; result: TaskResult | null }): TaskBucket {
  if (IN_PROGRESS.has(task.status)) return 'in-progress';
  if (task.type === 'execute_test') {
    const kind = classifyTaskOutcome(task);
    return kind === 'protected' || kind === 'unprotected' ? kind : 'no-verdict';
  }
  // The agent marks every submitted result "completed"; a non-zero exit code means the command did not work.
  return task.status === 'completed' && (!task.result || task.result.exit_code === 0) ? 'completed' : 'failed';
}

/** A result of a cyber-hygiene bundle: its controls are compliance checks, so it is worded as compliant or not. */
export function isHygieneResult(result: TaskResult | null | undefined): boolean {
  return result?.bundle_results?.bundle_category === 'cyber-hygiene';
}

/**
 * Whether a finished task counts in the cyber-hygiene part of its bucket: a hygiene bundle whose
 * exit code says compliant (the protected bucket) or not compliant (the unprotected bucket). The
 * Tasks page words these apart from attack tests; the buckets themselves do not change.
 */
export function isHygieneOutcome(task: { type: TaskType; status: TaskStatus; result: TaskResult | null }): boolean {
  if (task.type !== 'execute_test' || task.status !== 'completed' || !isHygieneResult(task.result)) return false;
  const kind = classifyTaskOutcome(task);
  return kind === 'protected' || kind === 'unprotected';
}

export const OFFLINE_ERROR = 'Agent went offline during execution';
export const TIMEOUT_ERROR = 'Task exceeded execution timeout';

export type TaskBreakdownKey = string;
export const TASK_BREAKDOWN_KEY_RE = /^(exit:-?\d{1,10}|stage:-?\d{1,10}|hygiene:-?\d{1,10}|edr-stopped|failed:(offline|timeout|other))$/;

/** SQL for "finished in the last 7 days"; pass a table alias when joining tables that also have `status`. */
export function outcomeWindowSql(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}status IN ('completed', 'failed') AND ${p}completed_at > datetime('now', '-7 days')`;
}

/**
 * SELECT expression for a task's `result` without stdout/stderr (the classifier never reads them, and
 * they stay uncompacted for 7 days). Invalid JSON selects NULL, so such a row has no outcome.
 * Pass it as `${outcomeResultSql('t')} AS result` and read rows with `parseOutcomeResult`.
 */
export function outcomeResultSql(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `CASE WHEN json_valid(${p}result) THEN json_remove(${p}result, '$.stdout', '$.stderr') END`;
}

/**
 * SELECT expression for the part of a task's `result` that `taskBucket` reads: the exit code, whether
 * the EDR stopped the agent (only its presence matters), the bundle category, and each control's id,
 * exit code and skipped flag (none for a cyber-hygiene bundle, which is judged by its overall exit).
 * For the activity strip, which reads 30 days of tasks: a cyber-hygiene bundle's controls (names,
 * expected and actual values, details) would otherwise be parsed for every finished task. Invalid JSON
 * selects NULL. Read rows with `parseOutcomeResult`; `bucketResultSql.test` holds it to the golden table.
 */
export function bucketResultSql(alias?: string): string {
  const r = alias ? `${alias}.result` : 'result';
  const controls = `json((SELECT json_group_array(json_object(
      'control_id', json_extract(c.value, '$.control_id'),
      'exit_code', json_extract(c.value, '$.exit_code'),
      'skipped', json_extract(c.value, '$.skipped')))
    FROM json_each(${r}, '$.bundle_results.controls') c))`;
  return `CASE WHEN json_valid(${r}) THEN json_object(
    'exit_code', json_extract(${r}, '$.exit_code'),
    'edr_terminated', json_extract(${r}, '$.edr_terminated'),
    'bundle_results', CASE WHEN json_type(${r}, '$.bundle_results') = 'object' THEN json_object(
      'bundle_category', json_extract(${r}, '$.bundle_results.bundle_category'),
      'controls', CASE WHEN json_extract(${r}, '$.bundle_results.bundle_category') = 'cyber-hygiene'
        THEN json_array() ELSE ${controls} END
    ) END
  ) END`;
}

/**
 * SQL for a JSON text holding only what a verdict needs from a stored result: error, exit_code,
 * edr_terminated, hostname, and per control control_id, control_name, exit_code, skipped, compliant,
 * status (never stdout, stderr or a control's details). NULL for invalid JSON. `resultExpr` is any SQL
 * expression that yields the result JSON text; it is repeated, so pass a column or a bound value.
 */
export function verdictResultSql(resultExpr: string): string {
  const r = `(${resultExpr})`;
  // json_extract turns true/false into 1/0; a verdict reads real booleans.
  const bool = (path: string) =>
    `json(CASE json_type(c.value, '${path}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END)`;
  const controls = `json((SELECT json_group_array(json_object(
      'control_id', json_extract(c.value, '$.control_id'),
      'control_name', json_extract(c.value, '$.control_name'),
      'exit_code', json_extract(c.value, '$.exit_code'),
      'skipped', ${bool('$.skipped')},
      'compliant', ${bool('$.compliant')},
      'status', json_extract(c.value, '$.status')))
    FROM json_each(${r}, '$.bundle_results.controls') c))`;
  return `CASE WHEN json_valid(${r}) THEN json_object(
    'error', json_extract(${r}, '$.error'),
    'exit_code', json_extract(${r}, '$.exit_code'),
    'edr_terminated', CASE WHEN json_type(${r}, '$.edr_terminated') IN ('object', 'array')
      THEN json(json_extract(${r}, '$.edr_terminated')) ELSE json_extract(${r}, '$.edr_terminated') END,
    'hostname', json_extract(${r}, '$.hostname'),
    'bundle_results', CASE WHEN json_type(${r}, '$.bundle_results') = 'object' THEN json_object(
      'controls', ${controls}
    ) END
  ) END`;
}

/** A row's result column (from `outcomeResultSql`) as a TaskResult; null when absent or unparseable. */
export function parseOutcomeResult(raw: string | null): TaskResult | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TaskResult;
  } catch {
    return null;
  }
}

/** The exit code / failure reason behind a finished task's outcome; null when it has none. */
export function taskBreakdown(task: { type: TaskType; status: TaskStatus; result: TaskResult | null }): { key: TaskBreakdownKey; outcome: TaskOutcomeKind } | null {
  const outcome = classifyTaskOutcome(task);
  if (outcome === null) return null;
  const result = task.result;
  if (task.status === 'failed') {
    if (result?.edr_terminated) return { key: 'edr-stopped', outcome };
    const err = (result as { error?: unknown } | null)?.error;
    if (err === OFFLINE_ERROR) return { key: 'failed:offline', outcome };
    if (err === TIMEOUT_ERROR) return { key: 'failed:timeout', outcome };
    return { key: 'failed:other', outcome };
  }
  if (!result) return null;
  // A hygiene bundle's compliant / not compliant result has its own key, so it is never
  // listed or counted with an attack test that ended on the same exit code.
  if (isHygieneOutcome(task)) return { key: `hygiene:${result.exit_code}`, outcome };

  const bundle = result.bundle_results;
  const controls = Array.isArray(bundle?.controls)
    ? bundle.controls.filter((c) => typeof c?.control_id === 'string' && typeof c?.exit_code === 'number')
    : [];
  if (controls.length > 0 && bundle?.bundle_category !== 'cyber-hygiene') {
    const live = controls.filter((c) => !c.skipped);
    if (outcome === 'protected') {
      const hit = live.find((c) => PROTECTED_CODES.has(c.exit_code));
      if (hit) return { key: `stage:${hit.exit_code}`, outcome };
    } else if (outcome === 'unprotected' && live.some((c) => c.exit_code === 101)) {
      return { key: 'stage:101', outcome };
    }
  }
  return { key: `exit:${result.exit_code}`, outcome };
}

export function breakdownLabel(key: TaskBreakdownKey): { code: number | null; name: string } {
  switch (key) {
    case 'edr-stopped': return { code: null, name: 'EDR stopped the agent' };
    case 'failed:offline': return { code: null, name: 'Agent offline' };
    case 'failed:timeout': return { code: null, name: 'Timeout' };
    case 'failed:other': return { code: null, name: 'Other failure' };
  }
  const m = /^(exit|stage|hygiene):(-?\d+)$/.exec(key);
  if (!m) return { code: null, name: key };
  const code = Number(m[2]);
  if (m[1] === 'hygiene') return { code, name: code === 101 ? 'Not compliant' : 'Compliant' };
  // The Tasks page says what the test reported: exit 101 is the attack running unblocked. The
  // word for the verdict (which also weighs the EDR's alerts) is Analytics' to give.
  let name = code === 101 ? 'Ran unblocked' : resolveErrorName(code);
  if (m[1] === 'stage') name += code === 101 ? ' · stage ran' : ' · stage blocked';
  return { code, name };
}
