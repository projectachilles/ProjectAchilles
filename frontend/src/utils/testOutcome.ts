import type { AgentTask } from '@/types/agent';
import { killVendorLabel } from '@/pages/analytics/components/executions/stageVerdict';

// What a security-test run reported, from its exit code(s) alone. Mirrors the
// backend's ERROR_CODE_MAP (services/analytics/elasticsearch.ts): a bundle counts
// as blocked when any stage was blocked, as ran unblocked when none was but one
// ran. Only "ran unblocked" (and a hygiene bundle's "not compliant") is red: a
// run that never happened says nothing about the endpoint.
//
// The labels are the test's words, not a verdict: Blocked, Ran unblocked, Did
// not complete; Compliant / Not compliant for a cyber-hygiene bundle. The
// verdict (Protected, Prevented, Detected, Unprotected) also weighs the EDR's
// alerts and is Analytics' to give (services/outcomes/verdict.ts); the task
// detail shows it beside this report. The kinds keep their older names
// ('protected', 'unprotected'): they are counted under those names by the API.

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
  protected: { label: 'Blocked', tone: 'accent' },
  unprotected: { label: 'Ran unblocked', tone: 'danger' },
  'not-run': { label: 'Not run', tone: 'warning' },
  'run-failed': { label: 'Run failed', tone: 'warning' },
  'test-error': { label: 'Did not complete', tone: 'warning' },
  inconclusive: { label: 'Inconclusive', tone: 'muted' },
};

/** A cyber-hygiene bundle checks settings; nothing is blocked or runs. Its two results have their own words. */
const HYGIENE_LABEL: Partial<Record<TestOutcomeKind, string>> = {
  protected: 'Compliant',
  unprotected: 'Not compliant',
};

/** What a hygiene bundle's own exit code means; other codes mean what they mean for any test. */
const HYGIENE_EXIT_MEANING: Record<number, string> = {
  101: 'not every control is compliant',
  126: 'every control is compliant',
};

const HYGIENE = 'cyber-hygiene';

/** A result of a cyber-hygiene bundle (the backend's isHygieneResult). */
export function isHygieneResult(result: AgentTask['result']): boolean {
  return result?.bundle_results?.bundle_category === HYGIENE;
}

/** Short meaning of a finished test's exit code, in the words of its kind of test. */
export function exitMeaning(result: NonNullable<AgentTask['result']>): string | undefined {
  const code = result.exit_code;
  return (isHygieneResult(result) ? HYGIENE_EXIT_MEANING[code] : undefined) ?? EXIT_MEANING[code];
}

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

const describeExit = (code: number, meaning = EXIT_MEANING[code]) => `Exit ${code}: ${meaning ?? 'unrecognised exit code'}.`;

function outcome(kind: TestOutcomeKind, title: string, basis: TestOutcome['basis'] = 'exit'): TestOutcome {
  return { kind, ...KIND[kind], title, basis };
}

/** Up to this many stages, an unblocked run's sentence names each stage; beyond it, it counts them. */
const MAX_STAGE_SENTENCES = 6;

/** "Stage 1 ran unblocked. Stage 2 did not complete, cause not established. Stage 3 skipped." */
function stageSentences(controls: StageResult[]): string {
  return controls.map((c, i) => `Stage ${i + 1} ${stageLabel(c)}.`).join(' ');
}

/** Lower-case words for one stage's result. */
function stageLabel(c: StageResult): string {
  if (c.skipped) return 'skipped';
  if (PROTECTED_CODES.has(c.exit_code)) return 'blocked';
  if (c.exit_code === 101) return 'ran unblocked';
  return EXIT_MEANING[c.exit_code] ?? `exit ${c.exit_code}`;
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
  if (isHygieneResult(task.result)) {
    const kind = exitKind(code);
    const exit = describeExit(code, HYGIENE_EXIT_MEANING[code] ?? EXIT_MEANING[code]);
    // A bundle that sent no controls (and so no counts) is still a hygiene result: worded by its exit code alone.
    let title = exit;
    if (bundle) {
      // The backend counts a light result by this same rule (taskResultSummary.ts): change both.
      const evaluated = bundle.controls.filter((c) => !c.skipped);
      const counts = bundle.counts ?? {
        evaluated: evaluated.length,
        compliant: evaluated.filter((c) => c.compliant ?? PROTECTED_CODES.has(c.exit_code)).length,
      };
      title = `${counts.compliant} of ${counts.evaluated} controls compliant. ${exit}`;
    }
    return { ...outcome(kind, title), label: HYGIENE_LABEL[kind] ?? KIND[kind].label };
  }
  if (bundle) {
    const blocked = bundle.controls.findIndex((c) => !c.skipped && PROTECTED_CODES.has(c.exit_code));
    if (blocked >= 0) {
      const c = bundle.controls[blocked];
      return outcome('protected', `Blocked at stage ${blocked + 1} (${c.control_id}), exit ${c.exit_code}.`, 'stages');
    }
    const ran = bundle.controls.filter((c) => !c.skipped && c.exit_code === 101).length;
    if (ran > 0) {
      // Each stage in the test's words, so a stage that did not complete is not read as one that ran.
      if (bundle.controls.length <= MAX_STAGE_SENTENCES) return outcome('unprotected', stageSentences(bundle.controls), 'stages');
      const total = bundle.controls.filter((c) => !c.skipped).length;
      return outcome('unprotected', `${ran} of ${total} stages ran without being blocked.`, 'stages');
    }
  }
  return outcome(exitKind(code), describeExit(code));
}

export type StageTone = TestOutcomeTone | 'hollow';

export interface StageMark {
  controlId: string;
  tone: StageTone;
  /** Lower-case words for the stage's result: "blocked", "ran unblocked", "skipped", or what its exit code means. */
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
    const tone: StageTone = c.skipped
      ? 'hollow'
      : PROTECTED_CODES.has(c.exit_code) ? 'accent' : c.exit_code === 101 ? 'danger' : KIND[exitKind(c.exit_code)].tone;
    return { controlId: c.control_id, tone, label: stageLabel(c) };
  });
}

/**
 * Where a task counts in a run's summary. Tests count by outcome, other task types by lifecycle.
 * The backend counts the Tasks activity strip by its twin (taskBucket in
 * backend/src/services/outcomes/taskOutcome.ts); both read the same golden table. Change both.
 */
export type TaskBucket = 'unprotected' | 'no-verdict' | 'in-progress' | 'protected' | 'completed' | 'failed';

const IN_PROGRESS = new Set<AgentTask['status']>(['pending', 'assigned', 'downloading', 'executing']);

/**
 * Whether a finished task counts in the cyber-hygiene part of its bucket: a hygiene bundle that
 * reported compliant ('protected') or not compliant ('unprotected'). The backend's isHygieneOutcome.
 */
export function isHygieneOutcome(task: Pick<AgentTask, 'type' | 'status' | 'result'>): boolean {
  if (task.type !== 'execute_test' || task.status !== 'completed' || !isHygieneResult(task.result)) return false;
  const kind = testOutcome(task)?.kind;
  return kind === 'protected' || kind === 'unprotected';
}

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
