// Changing a run's verdict by hand: a person, from the run's detail, with a
// written reason. Off unless the deployment sets MANUAL_VERDICT_OVERRIDES=true
// (`manualOverridesAvailable()`), independent of run readings.
//
// It makes the same moves a reading's proposal can, and nothing more: mark a
// stage that did not run to the end as stopped (Prevented), raise Unprotected
// to Detected, or set an EDR's evidence aside (a lowering). Never Protected,
// never a stage that exited 101 as stopped, never the test's own result set
// aside. Each move is the one an override of the same kind makes, so it is
// recorded as an override like a confirmed one (source `manual`, no reading) and reaches
// the verdict and the score through the same fields, projection and sweep.
//
// What is offered is proved, not listed: every move goes through `liveCheck`
// on the run's documents as they are, and only the ones it accepts are shown.
// The change itself is checked again under the write lock, against the verdict
// and the EDR evidence the person was shown: a run that reads otherwise now,
// or carries other evidence, is refused rather than changed in a way nobody
// chose.

import type { Task } from '../../types/agent.js';
import { AppError } from '../../middleware/error.middleware.js';
import { controlsOf } from '../outcomes/verdict.js';
import { categoryOf } from './collector.js';
import { manualOverridesAvailable } from './config.js';
import { stageReport } from './evidencePack.js';
import { evidenceShown } from './evidenceShown.js';
import { liveCheck, liveVerdict, readLiveRun, type LiveRun } from './overrideProjection.js';
import { MANUAL_OFF, NO_READING, activeOverrideOf, insertOverride, inWriteTransaction, loadRunTask } from './store.js';
import type { RuleState, StageReport } from './types.js';

export type ManualKind = 'stopped_by_control' | 'alert_detected' | 'weaker';

export interface ManualStage {
  number: number;
  control_id: string;
  exit_code: number;
  report: StageReport;
}

/** One change the rules allow on this run: the verdict it gives, and the stage for a stop (0 for the run as a whole). */
export interface ManualTarget {
  to: RuleState;
  kind: ManualKind;
  stage: number;
}

export interface ManualOptions {
  /** The verdict the rules alone give the run now. The change is refused if it is another when it is made. */
  from: RuleState;
  /** The rules' reason for it. */
  reason: string;
  stages: ManualStage[];
  /** Empty when no change is possible; `why` then says why. */
  targets: ManualTarget[];
  why?: string;
  /** What the EDRs report on each result document now, by document id. Sent back with the change. */
  evidence: Record<string, string[]>;
}

/** What a person was shown when they made the change, kept with the override (the run's documents can change later). */
export interface ManualSnapshot {
  source: 'manual';
  rule_reason: string;
  stages: ManualStage[];
  evidence: Record<string, string[]>;
}

export const ALREADY_OVERRIDDEN = 'This run already has an override in effect. Revoke it first.';
const GONE = 'The run no longer exists';
const NOT_FINISHED = 'Only a finished run has a verdict to change';
const HYGIENE = 'A cyber-hygiene result has no verdict to change';
const MOVED = 'The run reads differently now than when you opened it. Open it again.';
const EVIDENCE_MOVED = 'The EDRs reported something new on this run since you opened it. Open it again to see it.';
const NOT_OFFERED = 'This change is not one the rules allow for this run';
const NONE_POSSIBLE = 'No change the rules allow is possible for this run';

const STRENGTH: Record<RuleState, number> = { none: 0, unprotected: 1, detected: 2, prevented: 3, protected: 4 };

/** The run's own checks, before its documents: a finished attack test of the caller's organization. */
function runOf(task: Task | null, org: string | undefined): { ok: true; category: string | null } | { ok: false; why: string; status: number } {
  if (!task || task.type !== 'execute_test') return { ok: false, why: GONE, status: 404 };
  if (org && task.org_id !== org) return { ok: false, why: GONE, status: 404 };
  if (task.status !== 'completed' && task.status !== 'failed') return { ok: false, why: NOT_FINISHED, status: 409 };
  const category = categoryOf(task);
  if (category === 'cyber-hygiene') return { ok: false, why: HYGIENE, status: 409 };
  return { ok: true, category };
}

/** The run's stages, as a reading's pack numbers them: a completed run's controls, in order. */
function stagesOf(task: Task): ManualStage[] {
  const controls = task.status === 'completed' ? controlsOf(task.result?.bundle_results?.controls) ?? [] : [];
  return controls.map((c, i) => ({ number: i + 1, control_id: c.control_id, exit_code: c.exit_code, report: stageReport(c.exit_code, c.skipped === true) }));
}

/**
 * The moves of the proposal check's table from this verdict, before any is
 * proved: a stop on a stage that did not complete (or on the run, when it has
 * no stages and did not run to the end); Detected from Unprotected; and the
 * lowerings, a blocked run only to no verdict. No verdict is never raised to
 * Detected (a reading cannot propose it, and the score never counts it).
 */
function candidates(from: RuleState, stages: ManualStage[], exitCode: number | null): ManualTarget[] {
  const out: ManualTarget[] = [];
  if (from !== 'protected' && from !== 'prevented') {
    if (stages.length > 0) {
      for (const s of stages) if (s.report === 'did_not_complete') out.push({ to: 'prevented', kind: 'stopped_by_control', stage: s.number });
    } else if (exitCode !== 101) {
      out.push({ to: 'prevented', kind: 'stopped_by_control', stage: 0 });
    }
  }
  if (from === 'unprotected') out.push({ to: 'detected', kind: 'alert_detected', stage: 0 });
  // A lowering takes away credit the EDRs gave: from Unprotected or no verdict there is none to take (`not_allowed` in the check).
  if (from !== 'none' && from !== 'unprotected') {
    for (const to of ['detected', 'unprotected', 'none'] as const) {
      if (STRENGTH[to] < STRENGTH[from] && (from !== 'protected' || to === 'none')) out.push({ to, kind: 'weaker', stage: 0 });
    }
  }
  return out;
}

const controlIdOf = (stages: ManualStage[], stage: number): string | null => (stage > 0 ? stages[stage - 1]?.control_id ?? null : null);

/** The documents' evidence, in the stored form (`evidenceShown`): ids sorted, each list in the order `evidenceOn` gives. */
function shownOf(run: LiveRun): string {
  return evidenceShown(Object.fromEntries(run.sources));
}

/** The person's copy, written the same way, so two lists of the same evidence compare equal as text. */
function canonical(evidence: Record<string, string[]>): string {
  return JSON.stringify(Object.fromEntries(Object.keys(evidence).sort().map((id) => [id, evidence[id]])));
}

/** The moves `liveCheck` accepts on the run as read, with what it starts from. Pure. */
function provedTargets(task: Task, category: string | null, run: LiveRun):
  { ok: true; from: RuleState; reason: string; stages: ManualStage[]; targets: ManualTarget[]; shown: string } | { ok: false; why: string } {
  const now = liveVerdict(task, category, run, true);
  if (!now.ok) return now;
  const stages = stagesOf(task);
  const exitCode = typeof task.result?.exit_code === 'number' ? task.result.exit_code : null;
  const shown = shownOf(run);
  const targets = candidates(now.before, stages, exitCode).filter((t) =>
    liveCheck(task, category, { kind: t.kind, stage: t.stage, from: now.before, to: t.to }, controlIdOf(stages, t.stage), run, shown, true).ok);
  return { ok: true, from: now.before, reason: now.reason, stages, targets, shown };
}

/**
 * What a person may change this run's verdict to, now. Refused while the
 * install has it off, for a run of another organization (404), for a run that
 * has an override in effect, and for a run whose results cannot be read.
 */
export async function manualOptions(taskId: string, org: string | undefined): Promise<ManualOptions> {
  if (!manualOverridesAvailable()) throw new AppError(MANUAL_OFF, 409);
  const task = loadRunTask(taskId);
  const run = runOf(task, org);
  if (!run.ok) throw new AppError(run.why, run.status);
  if (activeOverrideOf(taskId)) throw new AppError(ALREADY_OVERRIDDEN, 409);
  const live = await readLiveRun(task!);
  if (!live.ok) throw new AppError(live.why, 409);
  const proved = provedTargets(task!, run.category, live.run);
  if (!proved.ok) throw new AppError(proved.why, 409);
  return {
    from: proved.from,
    reason: proved.reason,
    stages: proved.stages,
    targets: proved.targets,
    ...(proved.targets.length === 0 ? { why: NONE_POSSIBLE } : {}),
    evidence: JSON.parse(proved.shown) as Record<string, string[]>,
  };
}

export interface ManualChange {
  from: RuleState;
  to: RuleState;
  /** The stage marked stopped; 0 for the run as a whole and for every other move. */
  stage: number;
  /** What the EDRs reported on each document, as `manualOptions` gave it. */
  evidence: Record<string, string[]>;
  reason: string;
}

export interface ManualActor {
  userId: string;
  name: string | null;
  /** Whether the person's session is still live; asked under the write lock. */
  sessionLive: () => boolean;
}

/**
 * Make the change. The run's documents are read first (the one wait);
 * everything that decides is then read and written under one write lock, as a
 * confirmation is: the session, the switch, the run, no override in effect,
 * the documents held to the run's result, the verdict and the evidence the
 * person was shown, the move itself proved by `liveCheck`. Returns the new
 * override's id; the caller writes it on the documents.
 */
export async function makeManualOverride(taskId: string, org: string | undefined, change: ManualChange, actor: ManualActor): Promise<number> {
  const before = loadRunTask(taskId);
  const live = before ? await readLiveRun(before) : null;
  return inWriteTransaction(() => {
    if (!actor.sessionLive()) throw new AppError('Not signed in', 401);
    if (!manualOverridesAvailable()) throw new AppError(MANUAL_OFF, 409);
    const task = loadRunTask(taskId);
    const run = runOf(task, org);
    if (!run.ok) throw new AppError(run.why, run.status);
    if (activeOverrideOf(taskId)) throw new AppError(ALREADY_OVERRIDDEN, 409);
    if (!live) throw new AppError(GONE, 404);
    if (!live.ok) throw new AppError(live.why, 409);
    // The documents were read before the lock; `liveVerdict` holds each one to the run's result as it is now.
    const proved = provedTargets(task!, run.category, live.run);
    if (!proved.ok) throw new AppError(proved.why, 409);
    if (proved.from !== change.from) throw new AppError(MOVED, 409);
    if (canonical(change.evidence) !== proved.shown) throw new AppError(EVIDENCE_MOVED, 409);
    const target = proved.targets.find((t) => t.to === change.to && t.stage === change.stage);
    if (!target) throw new AppError(NOT_OFFERED, 409);
    const controlId = controlIdOf(proved.stages, target.stage);
    const checked = liveCheck(task!, run.category, { kind: target.kind, stage: target.stage, from: proved.from, to: target.to }, controlId, live.run, proved.shown, true);
    if (!checked.ok) throw new AppError(checked.why, 409);
    const snapshot: ManualSnapshot = { source: 'manual', rule_reason: proved.reason, stages: proved.stages, evidence: JSON.parse(proved.shown) as Record<string, string[]> };
    return insertOverride({
      source: 'manual',
      task_id: taskId,
      org_id: task!.org_id ?? null,
      reading_id: NO_READING,
      kind: target.kind,
      stage: target.stage,
      control_id: controlId,
      from_state: proved.from,
      to_state: target.to,
      reason: change.reason,
      test: task!.payload?.test_name ?? '',
      host: task!.agent_hostname ?? '',
      snapshot: JSON.stringify(snapshot),
      confirmed_by: actor.userId,
      confirmed_by_name: actor.name,
      confirmed_at: new Date().toISOString(),
      projection_docs: JSON.stringify(checked.docs),
    });
  });
}
