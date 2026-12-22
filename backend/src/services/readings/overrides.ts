// Confirmed overrides: a proposal a person confirmed.
//
// A reading proposes; the console's check says whether the proposal is one the
// rules of the feature allow; a person confirms it with a written reason. This
// module decides whether a stored proposal can be confirmed at all, and builds
// the record and what is shown of it. It reads no evidence text to decide:
// `checkProposal` does the deciding, again, on the pack as it was sent.
//
// Whether confirming is possible in this release is `confirmationAvailable()`
// (config.ts), and it is off.

import { NO_EVIDENCE_LIST, parseEvidenceShown } from './evidenceShown.js';
import type { Task } from '../../types/agent.js';
import { controlsOf } from '../outcomes/verdict.js';
import { parseAnswer } from './answer.js';
import { HONOURED_KINDS, setAsideOf } from './confirmedFields.js';
import { stageReport } from './evidencePack.js';
import { checkProposal } from './proposalCheck.js';
import type { CheckedProposal } from './proposalCheck.js';
import { json, record, ruleState, text } from './review.js';
import type { ProposalDetail, ProposalEvidenceItem } from './review.js';
import type { OverrideListRow, OverrideRow, OverrideSource, ReadingRow } from './store.js';
import type { ManualSnapshot } from './manualOverride.js';
import type { EvidencePack, RuleState, StageReport } from './types.js';

export type AcceptedProposal = Extract<CheckedProposal, { status: 'accepted' }>;

/** What a person was shown when they confirmed: kept with the override, because the reading is deleted after 90 days. */
export interface OverrideSnapshot {
  read_at: string;
  model: string;
  rule_reason: string;
  stages: Array<{ number: number; exit_code: number; report: StageReport }>;
  proposal: { kind: string; stage: number; weaker_to: string; reason: string };
  explanation: string;
  /** The items the proposal cites, as sent, real names put back. */
  evidence: Array<Omit<ProposalEvidenceItem, 'cited'>>;
}

export interface OverrideSummary {
  id: number;
  /** `reading`: a reading's proposal a person confirmed. `manual`: a person changed the verdict by hand. */
  source: OverrideSource;
  task_id: string;
  test: string;
  host: string;
  kind: string;
  /** The stage the override is about; 0 for the run as a whole. */
  stage: number;
  from: RuleState;
  to: RuleState;
  reason: string;
  confirmed: { by: string; at: string };
  revoked: { by: string; at: string; reason: string } | null;
  /**
   * Where the override stands on the run's results, as of the last write or
   * look at them. `in_effect`: written on the run's result documents, where
   * the verdict and the score read it. `pending`: confirmed, not written yet. `stale`: the
   * run's result is no longer the one confirmed, so it is on record only.
   * `removing`: revoked, not taken off yet. `removed`: revoked and taken off.
   * `none`: a row nothing was ever written for.
   */
  effect: 'in_effect' | 'pending' | 'stale' | 'removing' | 'removed' | 'none';
}

export interface OverrideDetail extends OverrideSummary {
  /** What the person was shown: a reading's proposal, or for a change by hand the run as it was. Null when unreadable. */
  snapshot: OverrideSnapshot | ManualSnapshot | null;
}

const STAGE_REPORTS: readonly StageReport[] = ['ran', 'blocked', 'did_not_complete', 'skipped'];

/**
 * The pack of a stored reading, when it has every field the check and the
 * comparison with the run read, and its stages say of themselves what their
 * exit codes say: a stage stored as `did_not_complete` with exit 101 is a
 * damaged row, not a stage that can have been stopped.
 */
function packOf(row: ReadingRow): EvidencePack | null {
  const pack = record(json(row.pack));
  if (pack.format !== 1 || !Array.isArray(pack.stages) || !Array.isArray(pack.items)) return null;
  if (!ruleState(record(pack.rule).state)) return null;
  if (typeof record(pack.run).status !== 'string') return null;
  if (pack.exit_code !== null && typeof pack.exit_code !== 'number') return null;
  const stagesOk = pack.stages.every((raw, i) => {
    const s = record(raw);
    return s.number === i + 1
      && typeof s.exit_code === 'number'
      && STAGE_REPORTS.includes(s.report as StageReport)
      && s.report === stageReport(s.exit_code, s.report === 'skipped');
  });
  const itemsOk = pack.items.every((raw) => {
    const item = record(raw);
    return typeof item.id === 'string' && typeof item.kind === 'string';
  });
  return stagesOk && itemsOk ? (pack as unknown as EvidencePack) : null;
}

const sameList = (a: readonly string[], b: unknown): boolean =>
  Array.isArray(b) && a.length === b.length && a.every((id, i) => id === b[i]);

const same = (a: AcceptedProposal, stored: Record<string, unknown>): boolean =>
  stored.status === 'accepted' && stored.kind === a.kind && stored.stage === a.stage && stored.from === a.from && stored.to === a.to
  && sameList(a.evidence, stored.evidence);

/**
 * Whether a stored proposal can be confirmed, and as what. The check is run
 * again, with today's table, on the pack as it was sent, and has to agree with
 * the result stored when the reading was made: a proposal that an older table
 * let through is not confirmed under a newer one, and a stored result that was
 * changed by hand is not trusted.
 */
export function confirmable(row: ReadingRow): { ok: true; proposal: AcceptedProposal; pack: EvidencePack } | { ok: false; why: string } {
  const NOT_PASSED = 'Only a proposal that passed the console\'s check can be confirmed';
  if (row.status !== 'read' || !row.answer) return { ok: false, why: NOT_PASSED };
  const stored = record(json(row.checked));
  if (stored.status !== 'accepted') return { ok: false, why: NOT_PASSED };
  const answer = parseAnswer(row.answer);
  const pack = packOf(row);
  if (!answer || !pack) return { ok: false, why: 'The stored reading cannot be read back, so its proposal cannot be confirmed' };
  let now: CheckedProposal;
  try {
    now = checkProposal(pack, answer);
  } catch {
    return { ok: false, why: 'The stored reading cannot be read back, so its proposal cannot be confirmed' };
  }
  if (now.status !== 'accepted' || !same(now, stored)) {
    return { ok: false, why: 'The console\'s check no longer passes this proposal as it was stored' };
  }
  // A confirmation nothing would read is not taken: the verdict rules honour these kinds and no other.
  if (!HONOURED_KINDS.includes(now.kind)) {
    return { ok: false, why: 'No rule reads a confirmed proposal of this kind, so it cannot be confirmed' };
  }
  // A lowering sets an EDR's evidence aside. One that questions the test's own result has nothing to set aside.
  if (now.kind === 'weaker') {
    const aside = setAsideOf(now.from, now.to);
    if (!aside.ok) return { ok: false, why: aside.why };
    // What it would set aside is what the reading was made on: a reading that does not say cannot be confirmed this way.
    if (!parseEvidenceShown(row.evidence)) return { ok: false, why: NO_EVIDENCE_LIST };
  }
  return { ok: true, proposal: now, pack };
}

const RESULT_CHANGED = 'The run\'s result no longer matches what the reading was given';

/**
 * Whether the run, as it is in the database now, is still the run the reading
 * was given, for a proposal of any kind: a result can arrive after a reading
 * (a watchdog-failed task whose agent reports late), and a proposal made on
 * "no result" must not be confirmed over one that says the attack ran.
 * Returns the stage's own id in the run's result, which is what the override
 * is about (the pack's id went through the stand-ins).
 */
export function runStillMatches(
  task: Task | null,
  row: Pick<ReadingRow, 'org_id'>,
  pack: EvidencePack,
  proposal: AcceptedProposal,
): { ok: true; controlId: string | null } | { ok: false; why: string } {
  if (!task || task.type !== 'execute_test') return { ok: false, why: 'The run this proposal is about no longer exists' };
  if ((task.org_id ?? null) !== (row.org_id ?? null)) return { ok: false, why: 'The run this proposal is about no longer exists' };
  if (task.status !== 'completed' && task.status !== 'failed') return { ok: false, why: RESULT_CHANGED };
  const category = task.payload?.metadata?.category ?? task.result?.bundle_results?.bundle_category ?? null;
  if (category === 'cyber-hygiene') return { ok: false, why: 'A cyber-hygiene result has no verdict to change' };

  if (task.status !== pack.run.status) return { ok: false, why: RESULT_CHANGED };
  const exitCode = typeof task.result?.exit_code === 'number' ? task.result.exit_code : null;
  if (exitCode !== pack.exit_code) return { ok: false, why: RESULT_CHANGED };
  // The pack has stages only for a completed run, as the builder made it.
  const controls = task.status === 'completed' ? controlsOf(task.result?.bundle_results?.controls) ?? [] : [];
  if (controls.length !== pack.stages.length) return { ok: false, why: RESULT_CHANGED };
  const stagesMatch = controls.every((c, i) =>
    c.exit_code === pack.stages[i].exit_code && stageReport(c.exit_code, c.skipped === true) === pack.stages[i].report);
  if (!stagesMatch) return { ok: false, why: RESULT_CHANGED };

  // Said again here, on the run's own result: what ran to the end was not stopped.
  if (proposal.kind === 'stopped_by_control') {
    const code = proposal.stage > 0 ? controls[proposal.stage - 1]?.exit_code : exitCode;
    if (code === 101 || (proposal.stage > 0 && code === undefined)) return { ok: false, why: RESULT_CHANGED };
  }
  return { ok: true, controlId: proposal.stage > 0 ? controls[proposal.stage - 1].control_id : null };
}

// An override is never deleted, so what it keeps is bounded: the pack builder
// already cuts its texts, and these hold whatever a stored row may contain.
const SNAPSHOT_TEXT = 8_000;
const SNAPSHOT_LINE = 2_000;
const SNAPSHOT_ITEMS = 40;
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)} […]` : s);

/**
 * What stays with the override of what the person was shown: the items the
 * accepted proposal cites, not the whole pack. The stage and the cited ids are
 * the check's, as on the row, never the model's own numbers.
 */
export function snapshotOf(detail: ProposalDetail, proposal: AcceptedProposal): OverrideSnapshot {
  const cited = new Set(proposal.evidence);
  return {
    read_at: detail.read_at,
    model: detail.model,
    rule_reason: cut(detail.rule_reason, SNAPSHOT_LINE),
    stages: detail.stages,
    proposal: { kind: proposal.kind, stage: proposal.stage, weaker_to: detail.proposal.weaker_to, reason: cut(detail.proposal.reason, SNAPSHOT_LINE) },
    explanation: cut(detail.explanation, SNAPSHOT_TEXT),
    evidence: detail.evidence.filter((item) => cited.has(item.id)).slice(0, SNAPSHOT_ITEMS)
      .map(({ cited: _cited, ...item }) => ({ ...item, title: cut(item.title, SNAPSHOT_LINE), text: cut(item.text, SNAPSHOT_TEXT) })),
  };
}

/** The stored snapshot, read back field by field; null when it cannot be read. */
function readSnapshot(stored: string): OverrideSnapshot | null {
  const s = record(json(stored));
  if (Object.keys(s).length === 0) return null;
  const proposal = record(s.proposal);
  return {
    read_at: text(s.read_at),
    model: text(s.model),
    rule_reason: text(s.rule_reason),
    stages: (Array.isArray(s.stages) ? s.stages : []).flatMap((raw) => {
      const stage = record(raw);
      return typeof stage.number === 'number' && typeof stage.exit_code === 'number' && STAGE_REPORTS.includes(stage.report as StageReport)
        ? [{ number: stage.number, exit_code: stage.exit_code, report: stage.report as StageReport }]
        : [];
    }),
    proposal: {
      kind: text(proposal.kind),
      stage: typeof proposal.stage === 'number' ? proposal.stage : 0,
      weaker_to: text(proposal.weaker_to),
      reason: text(proposal.reason),
    },
    explanation: text(s.explanation),
    evidence: (Array.isArray(s.evidence) ? s.evidence : []).flatMap((raw) => {
      const item = record(raw);
      if (typeof item.id !== 'string' || typeof item.kind !== 'string' || typeof item.title !== 'string') return [];
      return [{
        id: item.id,
        kind: item.kind as ProposalEvidenceItem['kind'],
        title: item.title,
        text: text(item.text),
        ...(typeof item.in_run === 'boolean' ? { in_run: item.in_run } : {}),
        ...(item.own_mitigation === true ? { own_mitigation: true as const } : {}),
      }];
    }),
  };
}

/** A change by hand's snapshot, read back field by field; null when it cannot be read. */
function readManualSnapshot(stored: string): ManualSnapshot | null {
  const s = record(json(stored));
  if (s.source !== 'manual') return null;
  const evidence: Record<string, string[]> = {};
  for (const [id, list] of Object.entries(record(s.evidence))) {
    if (Array.isArray(list)) evidence[id] = list.filter((e): e is string => typeof e === 'string');
  }
  return {
    source: 'manual',
    rule_reason: text(s.rule_reason),
    stages: (Array.isArray(s.stages) ? s.stages : []).flatMap((raw) => {
      const stage = record(raw);
      return typeof stage.number === 'number' && typeof stage.exit_code === 'number' && typeof stage.control_id === 'string'
        && STAGE_REPORTS.includes(stage.report as StageReport)
        ? [{ number: stage.number, control_id: stage.control_id, exit_code: stage.exit_code, report: stage.report as StageReport }]
        : [];
    }),
    evidence,
  };
}

/** An override as it is listed. A person is shown by name, never by user id. */
function effectOf(row: Pick<OverrideListRow, 'revoked_at' | 'projection_state'>): OverrideSummary['effect'] {
  const state = row.projection_state;
  if (row.revoked_at) return state === 'removed' ? 'removed' : 'removing';
  if (state === 'applied') return 'in_effect';
  return state === 'pending' || state === 'stale' ? state : 'none';
}

export function overrideSummary(row: OverrideListRow): OverrideSummary {
  return {
    id: row.id,
    source: row.source === 'manual' ? 'manual' : 'reading',
    task_id: row.task_id,
    test: row.test,
    host: row.host,
    kind: row.kind,
    stage: row.stage,
    from: row.from_state,
    to: row.to_state,
    reason: row.reason,
    confirmed: { by: row.confirmed_by_name || '', at: row.confirmed_at },
    revoked: row.revoked_at
      ? { by: row.revoked_by_name || '', at: row.revoked_at, reason: row.revoke_reason ?? '' }
      : null,
    effect: effectOf(row),
  };
}

export function overrideDetail(row: OverrideRow): OverrideDetail {
  return { ...overrideSummary(row), snapshot: row.source === 'manual' ? readManualSnapshot(row.snapshot) : readSnapshot(row.snapshot) };
}
