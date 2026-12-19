import type { AgentTask } from '@/types/agent';
import { killVendorLabel } from '@/pages/analytics/components/executions/stageVerdict';

// What a security-test run means, from its exit code(s). Mirrors the backend's
// ERROR_CODE_MAP (services/analytics/elasticsearch.ts) and the campaign verdict
// rule (services/outcomes/verdict.ts): a bundle is Protected when any stage was
// blocked, Unprotected when none was but one ran. Only Unprotected is red: a
// run that never happened says nothing about the endpoint.

export type TestOutcomeKind = 'protected' | 'unprotected' | 'not-run' | 'run-failed' | 'test-error' | 'inconclusive';
export type TestOutcomeTone = 'accent' | 'danger' | 'warning' | 'muted';

export interface TestOutcome {
  kind: TestOutcomeKind;
  label: string;
  tone: TestOutcomeTone;
  /** One-line explanation: tooltip and detail text. */
  title: string;
  /**
   * What decided the outcome: the run's own exit code, its bundle stages, or
   * an EDR kill. When it isn't 'exit', the final exit code can disagree with
   * the label (999 on an Unprotected bundle, -1 on an EDR stop).
   */
  basis: 'exit' | 'stages' | 'edr';
}

const PROTECTED_CODES = new Set([105, 126, 127]);

/** Short meaning of an exit code, shown next to it. */
export const EXIT_MEANING: Record<number, string> = {
  [-1]: 'run did not finish',
  0: 'exited without a result',
  1: 'test error',
  101: 'attack ran unblocked',
  105: 'quarantined on extraction',
  126: 'execution prevented',
  127: 'quarantined on execution',
  200: 'no output',
  259: 'timed out',
  260: 'blocked before launch',
  999: 'did not complete, cause not established',
};

const KIND: Record<TestOutcomeKind, { label: string; tone: TestOutcomeTone }> = {
  protected: { label: 'Protected', tone: 'accent' },
  unprotected: { label: 'Unprotected', tone: 'danger' },
  'not-run': { label: 'Not run', tone: 'warning' },
  'run-failed': { label: 'Run failed', tone: 'warning' },
  'test-error': { label: 'Test error', tone: 'warning' },
  inconclusive: { label: 'Inconclusive', tone: 'muted' },
};

function exitKind(code: number): TestOutcomeKind {
  if (PROTECTED_CODES.has(code)) return 'protected';
  if (code === 101) return 'unprotected';
  if (code === 260) return 'not-run';
  if (code === -1) return 'run-failed';
  if (code === 999 || code === 1) return 'test-error';
  return 'inconclusive';
}

interface StageResult {
  control_id: string;
  exit_code: number;
  skipped?: boolean;
  compliant?: boolean;
}

interface Stages {
  category: string | null;
  controls: StageResult[];
  /** From a light result of a cyber-hygiene bundle, which carries counts in place of its controls. */
  counts?: { evaluated: number; compliant: number };
}

function stagesOf(result: AgentTask['result']): Stages | null {
  const bundle = result?.bundle_results;
  const category = bundle?.bundle_category ?? null;
  const controls = bundle?.controls;
  if (Array.isArray(controls) && controls.length > 0) {
    return { category, controls: controls.filter((c) => typeof c?.control_id === 'string' && typeof c?.exit_code === 'number') };
  }
  // Only a light result carries counts; a whole result is judged from its controls.
  const counts = result?.summary === true ? bundle?.control_counts : undefined;
  if (counts && typeof counts.evaluated === 'number' && typeof counts.compliant === 'number') {
    return { category, controls: [], counts };
  }
  return null;
}

const describeExit = (code: number) => `Exit ${code}: ${EXIT_MEANING[code] ?? 'unrecognised exit code'}.`;

function outcome(kind: TestOutcomeKind, title: string, basis: TestOutcome['basis'] = 'exit'): TestOutcome {
  return { kind, ...KIND[kind], title, basis };
}

/** The outcome of an execute_test task, or null for other task types and runs still in progress. */
export function testOutcome(task: Pick<AgentTask, 'type' | 'status' | 'result'>): TestOutcome | null {
  if (task.type !== 'execute_test') return null;
  // The watchdog fails a run whose agent went offline or overran (exit -1).
  if (task.status === 'failed') {
    // ...unless the EDR reconciliation pass proved the EDR killed the agent:
    // Protected, as in campaigns, Analytics and the Defense Score (verdict.ts).
    const kill = task.result?.edr_terminated;
    if (kill) {
      return outcome(
        'protected',
        `Stopped by ${killVendorLabel(kill.vendors)}: the EDR terminated the agent and the test. Stages not reported.`,
        'edr',
      );
    }
    return outcome('run-failed', task.result?.error ?? 'The run did not finish, so there is no result.');
  }
  if (task.status !== 'completed' || !task.result) return null;

  const code = task.result.exit_code;
  const bundle = stagesOf(task.result);
  if (bundle && bundle.category === 'cyber-hygiene') {
    // The backend counts a light result by this same rule (taskResultSummary.ts): change both.
    const evaluated = bundle.controls.filter((c) => !c.skipped);
    const counts = bundle.counts ?? {
      evaluated: evaluated.length,
      compliant: evaluated.filter((c) => c.compliant ?? PROTECTED_CODES.has(c.exit_code)).length,
    };
    return outcome(exitKind(code), `${counts.compliant} of ${counts.evaluated} controls compliant. ${describeExit(code)}`);
  }
  if (bundle) {
    const blocked = bundle.controls.findIndex((c) => !c.skipped && PROTECTED_CODES.has(c.exit_code));
    if (blocked >= 0) {
      const c = bundle.controls[blocked];
      return outcome('protected', `Blocked at stage ${blocked + 1} (${c.control_id}), exit ${c.exit_code}.`, 'stages');
    }
    const ran = bundle.controls.filter((c) => !c.skipped && c.exit_code === 101).length;
    if (ran > 0) {
      const total = bundle.controls.filter((c) => !c.skipped).length;
      return outcome('unprotected', `${ran} of ${total} stage${total === 1 ? '' : 's'} ran without being blocked.`, 'stages');
    }
  }
  return outcome(exitKind(code), describeExit(code));
}

export type StageTone = TestOutcomeTone | 'hollow';

export interface StageMark {
  controlId: string;
  tone: StageTone;
  /** Lower-case words for the stage's result: "blocked", "not blocked", "skipped", or what its exit code means. */
  label: string;
}

/** More stages than this are not drawn one by one. */
export const MAX_STAGE_MARKS = 12;

/**
 * One mark per stage of a finished multi-stage test, in order. Null when
 * there is nothing to draw stage by stage: another task type, a run still in
 * progress, a test without stages, a cyber-hygiene bundle (its controls are
 * compliance checks, judged by the run's exit code), or too many stages.
 */
export function stageMarks(task: Pick<AgentTask, 'type' | 'status' | 'result'>): StageMark[] | null {
  if (task.type !== 'execute_test' || task.status !== 'completed') return null;
  const bundle = stagesOf(task.result);
  if (!bundle || bundle.category === 'cyber-hygiene') return null;
  if (bundle.controls.length === 0 || bundle.controls.length > MAX_STAGE_MARKS) return null;
  return bundle.controls.map((c): StageMark => {
    if (c.skipped) return { controlId: c.control_id, tone: 'hollow', label: 'skipped' };
    if (PROTECTED_CODES.has(c.exit_code)) return { controlId: c.control_id, tone: 'accent', label: 'blocked' };
    if (c.exit_code === 101) return { controlId: c.control_id, tone: 'danger', label: 'not blocked' };
    return {
      controlId: c.control_id,
      tone: KIND[exitKind(c.exit_code)].tone,
      label: EXIT_MEANING[c.exit_code] ?? `exit ${c.exit_code}`,
    };
  });
}

/**
 * Where a task counts in a run's summary. Tests count by outcome, other task types by lifecycle.
 * The backend counts the Tasks activity strip by its twin (taskBucket in
 * backend/src/services/outcomes/taskOutcome.ts); both read the same golden table. Change both.
 */
export type TaskBucket = 'unprotected' | 'no-verdict' | 'in-progress' | 'protected' | 'completed' | 'failed';

const IN_PROGRESS = new Set<AgentTask['status']>(['pending', 'assigned', 'downloading', 'executing']);

export function taskBucket(task: Pick<AgentTask, 'type' | 'status' | 'result'>): TaskBucket {
  if (IN_PROGRESS.has(task.status)) return 'in-progress';
  if (task.type === 'execute_test') {
    const kind = testOutcome(task)?.kind;
    return kind === 'protected' || kind === 'unprotected' ? kind : 'no-verdict';
  }
  // The agent marks every submitted result "completed"; a non-zero exit code
  // means the command did not work (the same rule as resolveTaskStatusDisplay).
  const succeeded = task.status === 'completed' && (!task.result || task.result.exit_code === 0);
  return succeeded ? 'completed' : 'failed';
}

export const TONE_TEXT: Record<TestOutcomeTone, string> = {
  accent: 'text-accent',
  danger: 'text-danger',
  warning: 'text-warning',
  muted: 'text-muted',
};

export const TONE_DOT: Record<TestOutcomeTone, string> = {
  accent: 'bg-accent',
  danger: 'bg-danger',
  warning: 'bg-warning',
  muted: 'bg-faint',
};
