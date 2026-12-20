// The verdict of one completed test run on one host (a campaign cell, or one
// line of a notice's Finished email), its
// human-readable reason, and an EDR summary. Matches Analytics' group label:
// Protected (a stage was blocked) > Prevented (an EDR confirmed prevention) >
// Detected (an EDR alert matched) > Unprotected (a stage ran unblocked) >
// Error. Per-stage outcomes use the report's classifyStage, which is pinned to
// the console's rule by a shared golden table.

import { CONFIRMED_PREVENTION_ACTIONS, classifyStage, evidenceSetAside, getSourceField, stagePreventedBy } from '../reports/stageOutcome.js';
import { classifyOutcome } from '../notices/render.js';
import type { StageOutcome } from '../../types/reports.js';
import type { TaskResult } from '../../types/agent.js';
import type { EdrDocs } from './edr.js';
import type { EdrTermination, EdrVendorKey } from '../edr/agent-kill-evidence.js';
import { CONFIRMED_SOURCE, EDR_VENDORS, evidenceSourceKeys, setAsideFields } from './vendors.js';
import type { EvidenceSourceKey } from './vendors.js';

export type VerdictState = 'protected' | 'prevented' | 'detected' | 'unprotected' | 'error';

export interface StageInput {
  control_id: string;
  exit_code: number;
  skipped?: boolean;
  compliant?: boolean;
  status?: string;
}

export interface VerdictInput {
  taskId: string;
  exitCode: number | null;
  /** result.error reported by the agent */
  error: string | null;
  /** Last few hundred characters of result.stderr */
  stderrTail: string | null;
  /** payload.metadata.category */
  category: string | null;
  /** result.bundle_results.controls, or null for a single-binary test */
  controls: StageInput[] | null;
  edr: EdrDocs;
}

export interface StageView {
  label: string;
  exit_code: number | null;
  outcome: StageOutcome;
}

export interface Verdict {
  state: VerdictState;
  reason: string;
  /** "Defender: prevented (process killed)", "Defender: alert raised", "unavailable", or null. */
  edr: string | null;
  stages: StageView[];
  /** Compact stage list for the CSV: "1:101 2:999 3:skip" or "47 of 52 controls compliant". */
  stagesText: string;
  /**
   * Set when the state rests on a person's confirmation of what the run's
   * reading proposed, and on no EDR's own evidence of that strength. Absent
   * otherwise, so a verdict the rules reach alone is unchanged. The last two
   * are a lowering: the person set an EDR's prevention (`not_prevented`) or
   * all of the EDRs' evidence (`not_detected`) aside, and the EDRs' own
   * evidence alone would give a higher state.
   */
  confirmed?: 'prevented' | 'detected' | 'not_prevented' | 'not_detected';
}

const PROTECTED_CODES = [105, 126, 127];

/** result.bundle_results.controls → stage inputs, or null for a single-binary result. */
export function controlsOf(value: unknown): StageInput[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out = value
    .filter((c) => c && typeof c.control_id === 'string' && typeof c.exit_code === 'number')
    .map((c) => ({
      control_id: c.control_id,
      exit_code: c.exit_code,
      skipped: c.skipped === true,
      compliant: typeof c.compliant === 'boolean' ? c.compliant : undefined,
      status: typeof c.status === 'string' ? c.status : undefined,
    }));
  return out.length > 0 ? out : null;
}

export interface HygieneView {
  compliant: number;
  evaluated: number;
  failed: Array<{ id: string; name: string }>;
  /** Ids of the evaluated controls that are compliant. */
  compliantIds: string[];
}

const NOT_EVALUATED = new Set(['NOT_APPLICABLE', 'UNKNOWN', 'ERROR', 'SKIPPED', 'NOT_EVALUATED']);

/**
 * Counts a cyber-hygiene result's controls by the one rule cellVerdict uses: a control is evaluated
 * unless skipped or in a not-evaluated status, and compliant by its flag, else by a protected exit
 * code. A failed control is named by `control_name`, else its id; a compliant one is listed by id.
 * Null when none was evaluated.
 * Takes the raw `bundle_results.controls` value.
 */
export function hygieneView(rawControls: unknown): HygieneView | null {
  const all = controlsOf(rawControls) ?? [];
  const names = new Map<string, string>();
  if (Array.isArray(rawControls)) {
    for (const c of rawControls) {
      if (c && typeof c.control_id === 'string' && typeof c.control_name === 'string' && c.control_name) names.set(c.control_id, c.control_name);
    }
  }
  const evaluated = all.filter((c) => !c.skipped && !NOT_EVALUATED.has(c.status ?? ''));
  if (evaluated.length === 0) return null;
  const isOk = (c: StageInput) => c.compliant ?? PROTECTED_CODES.includes(c.exit_code);
  return {
    compliant: evaluated.filter(isOk).length,
    evaluated: evaluated.length,
    failed: evaluated.filter((c) => !isOk(c)).map((c) => ({ id: c.control_id, name: names.get(c.control_id) ?? c.control_id })),
    compliantIds: evaluated.filter(isOk).map((c) => c.control_id),
  };
}

/**
 * Elasticsearch ids of a completed result: `<task_id>`, or `<task_id>::<control_id>`
 * per stage. Cyber-hygiene bundles keep their own verdict, so none are needed.
 */
export function resultDocIds(taskId: string, category: string | null, controls: StageInput[] | null): string[] {
  if (category === 'cyber-hygiene') return [];
  return controls ? controls.map((c) => `${taskId}::${c.control_id}`) : [taskId];
}

const EXIT_MEANING: Record<number, string> = {
  0: 'exited without a result',
  1: 'test error',
  200: 'no output',
  259: 'timed out',
  260: 'blocked before execution by an EDR/AV or app control (e.g. Defender ASR), technique not evaluated',
  999: 'did not complete, cause not established',
};

const ACTION_TEXT: Record<string, string> = { process_killed: 'process killed', quarantined: 'quarantined', blocked: 'blocked' };

const flag = (src: Record<string, unknown>, field: string) => getSourceField(src, `f0rtika.${field}`) === true;

function fallbackOutcome(exit: number | null, skipped: boolean, isBundle: boolean): StageOutcome {
  if (skipped || (isBundle && exit === 0)) return 'skipped';
  if (exit !== null && PROTECTED_CODES.includes(exit)) return 'protected';
  return exit === 101 ? 'unprotected' : 'inconclusive';
}

interface Signal { vendor: string; action: string | null; stage: number | null; confirmed: boolean }

/** How a person's confirmation is named where an EDR would be: it is not one. */
const CONFIRMED_NAME = 'a person\'s confirmation';

/** The evidence sources with the name a verdict gives each. */
function signalSources(): Array<{ key: EvidenceSourceKey; name: string }> {
  return evidenceSourceKeys().map((key) => ({
    key,
    name: key === CONFIRMED_SOURCE ? CONFIRMED_NAME : EDR_VENDORS.find((v) => v.key === key)!.name,
  }));
}

/**
 * Evidence signals across the cell's docs, in stage order, one per source.
 * `setAside: false` reads the sources' flags as they are, without what a
 * person set aside: the verdict uses it only to say that a lowering changed it.
 */
function edrSignals(docs: Array<Record<string, unknown> | undefined>, isBundle: boolean, setAside = true) {
  const prevented: Signal[] = [];
  const detected: Signal[] = [];
  for (const v of signalSources()) {
    const confirmed = v.key === CONFIRMED_SOURCE;
    docs.forEach((src, i) => {
      if (!src) return;
      const notDetected = setAside && evidenceSetAside(src, 'detection');
      const notPrevented = setAside && evidenceSetAside(src, 'prevention');
      const action = confirmed ? null : String(getSourceField(src, `f0rtika.${v.key}_prevention_action`) ?? '') || null;
      const alerted = !notDetected && (flag(src, `${v.key}_detected`) || flag(src, `${v.key}_stage_detected`));
      const stopped = Number(getSourceField(src, 'event.ERROR')) !== 101
        && (flag(src, `${v.key}_prevented`) || (alerted && !!action && CONFIRMED_PREVENTION_ACTIONS.includes(action)));
      // A stage that exited 101 ran to completion, so an action recorded on it is never prevention.
      const prev = isBundle
        ? (setAside ? stagePreventedBy(src, v.key) : stagePreventedBy(withoutSetAside(src), v.key))
        : !notPrevented && stopped;
      const stage = isBundle ? i + 1 : null;
      if (prev && !prevented.some((s) => s.vendor === v.name)) prevented.push({ vendor: v.name, action, stage, confirmed });
      if (alerted && !detected.some((s) => s.vendor === v.name)) detected.push({ vendor: v.name, action: null, stage, confirmed });
    });
  }
  return { prevented, detected };
}

/** A document's source without the set-aside fields, in nested or flattened form: the sources' flags as they are. */
function withoutSetAside(src: Record<string, unknown>): Record<string, unknown> {
  const fields = setAsideFields();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (fields.includes(key)) continue;
    out[key] = key === 'f0rtika' && value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => !fields.includes(`f0rtika.${k}`)))
      : value;
  }
  return out;
}

/** What a lowering says, after the lead of the verdict the rules give without the evidence set aside. */
const LOWERED_TEXT = {
  not_prevented: 'An EDR recorded an action on this run; a person confirmed from the run\'s reading that it did not stop the test, and it is not counted.',
  not_detected: 'EDR alerts were matched to this run; a person confirmed from the run\'s reading that they are not evidence of it, and they are not counted.',
} as const;

const joinNames = (names: string[]) => names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
const actionText = (a: string | null) => (a && ACTION_TEXT[a]) || null;
export const exitMeaning = (code: number) => EXIT_MEANING[code] ?? 'test error';
const lastLine = (s: string | null) => (s ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? '';

export function cellVerdict(input: VerdictInput): Verdict {
  const { taskId, exitCode, controls, edr } = input;

  if (input.category === 'cyber-hygiene') {
    const all = controls ?? [];
    const view = hygieneView(all);
    const ok = view?.compliant ?? 0;
    const evaluatedCount = view?.evaluated ?? 0;
    const pending = all.filter((c) => c.skipped || NOT_EVALUATED.has(c.status ?? ''));
    const o = classifyOutcome({ status: 'completed', result: exitCode === null ? null : ({ exit_code: exitCode } as TaskResult) });
    const state: VerdictState = o === 'protected' ? 'protected' : o === 'unprotected' ? 'unprotected' : 'error';
    const counted = view !== null;
    const incomplete = pending.length > 0 ? ` Assessment incomplete: ${pending.length} control(s) not evaluated.` : '';
    const reason = counted
      ? `${ok} of ${evaluatedCount} controls compliant${ok < evaluatedCount ? `; ${evaluatedCount - ok} not` : ''}.${incomplete}`
      : all.length > 0 ? `No controls evaluated.${incomplete}`
        : exitCode === null ? 'No result.' : `Exit ${exitCode}: ${exitMeaning(exitCode)}.`;
    const summary = counted ? `${ok} of ${evaluatedCount} controls compliant` : '';
    return { state, reason, edr: null, stages: [], stagesText: summary };
  }

  const isBundle = !!controls && controls.length > 0;
  const list = isBundle ? controls! : [{ control_id: '', exit_code: exitCode ?? -1, skipped: false }];
  const docs = list.map((c) => edr.docs.get(isBundle ? `${taskId}::${c.control_id}` : taskId));
  const stages: StageView[] = list.map((c, i) => ({
    label: isBundle ? `Stage ${i + 1} (${c.control_id})` : '',
    exit_code: isBundle ? c.exit_code : exitCode,
    outcome: docs[i] ? classifyStage(docs[i]!) : fallbackOutcome(isBundle ? c.exit_code : exitCode, !!c.skipped, isBundle),
  }));
  const signals = edrSignals(docs, isBundle);
  // A lowering: evidence a person set aside, when the sources' flags as they are would give more than what is left.
  const present = docs.filter((d): d is Record<string, unknown> => !!d);
  const asideKind = present.some((d) => evidenceSetAside(d, 'detection')) ? 'not_detected' as const
    : present.some((d) => evidenceSetAside(d, 'prevention')) ? 'not_prevented' as const : null;
  const asIs = asideKind ? edrSignals(docs, isBundle, false) : signals;
  const changed = (asIs.prevented.length > 0) !== (signals.prevented.length > 0) || (asIs.detected.length > 0) !== (signals.detected.length > 0);
  const lowered = asideKind !== null && changed ? asideKind : null;
  // An EDR's own evidence names the verdict when there is any; a person's confirmation only where there is none.
  const edrPrevented = signals.prevented.filter((s) => !s.confirmed);
  const edrDetected = signals.detected.filter((s) => !s.confirmed);
  const prevented = edrPrevented.length > 0 ? edrPrevented : signals.prevented;
  const detected = edrDetected.length > 0 ? edrDetected : signals.detected;
  let confirmed: Verdict['confirmed'];

  // Sentences about stages that did not reach a verdict.
  const tail = isBundle
    ? stages.flatMap((s) =>
        s.outcome === 'skipped' ? [`${s.label} skipped.`]
          : s.outcome === 'inconclusive' && s.exit_code !== null ? [`${s.label} reported no verdict (${s.exit_code}: ${exitMeaning(s.exit_code)}).`]
            : [])
    : [];
  const join = (...parts: string[]) => parts.filter(Boolean).join(' ');
  const edrNote = edr.status === 'ok' ? 'No EDR alert matched.' : edr.status === 'unavailable' ? 'EDR results unavailable.' : '';

  let state: VerdictState;
  let lead: string;
  const blocked = stages.findIndex((s) => s.outcome === 'protected');
  if (blocked >= 0) {
    state = 'protected';
    const code = stages[blocked].exit_code;
    const launchBlockedBy = !isBundle && docs[0] ? launchBlockVendors(docs[0]) : null;
    lead = isBundle
      ? `Blocked at stage ${blocked + 1} (${list[blocked].control_id}), exit ${code}.`
      : launchBlockedBy
        ? `Blocked before it ran by ${launchBlockedBy}; the EDR's own alert confirms it (exit ${code}).`
        : `Blocked, exit ${code}.`;
  } else if (prevented.length > 0) {
    state = 'prevented';
    const act = actionText(prevented.find((p) => actionText(p.action))?.action ?? null);
    const at = prevented[0].stage !== null ? ` during stage ${prevented[0].stage} (${list[prevented[0].stage - 1].control_id})` : '';
    if (prevented[0].confirmed) {
      confirmed = 'prevented';
      lead = `Stopped by a control${at}: confirmed by a person from the run's reading, not by the rules.`;
    } else {
      lead = `${joinNames(prevented.map((p) => p.vendor))} prevented it${act ? ` (${act})` : ''}${at}.`;
    }
  } else if (detected.length > 0) {
    state = 'detected';
    if (detected[0].confirmed) {
      confirmed = 'detected';
      lead = 'An alert on the run was raised and did not stop the test: confirmed by a person from the run\'s reading, not by the rules.';
    } else {
      lead = `${joinNames(detected.map((d) => d.vendor))} raised an alert; it did not stop the test.`;
    }
  } else if (stages.some((s) => s.outcome === 'unprotected')) {
    state = 'unprotected';
    if (isBundle) {
      const ran = stages.filter((s) => s.outcome === 'unprotected').length;
      const total = stages.filter((s) => s.outcome !== 'skipped').length;
      lead = `${ran} of ${total} stage${total === 1 ? '' : 's'} ran without being blocked.`;
    } else {
      lead = `Ran without being blocked (exit ${exitCode}).`;
    }
    return finish(state, join(lead, ...tail, lowered ? '' : edrNote));
  } else {
    state = 'error';
    lead = isBundle || exitCode === null ? '' : join(`Exit ${exitCode}: ${exitMeaning(exitCode)}.`, input.error ?? lastLine(input.stderrTail));
  }
  return finish(state, join(lead, ...tail));

  function finish(s: VerdictState, reason: string): Verdict {
    // A stage the test itself saw blocked outranks everything: no evidence, and no setting aside, decided that verdict.
    const low = lowered && s !== 'protected' ? lowered : null;
    const edrText = edr.status === 'unavailable'
      ? 'unavailable'
      : [
          ...edrPrevented.map((p) => `${p.vendor}: prevented${actionText(p.action) ? ` (${actionText(p.action)})` : ''}`),
          ...edrDetected.filter((d) => !edrPrevented.some((p) => p.vendor === d.vendor)).map((d) => `${d.vendor}: alert raised`),
          ...(confirmed ? [`confirmed by a person: ${confirmed === 'prevented' ? 'stopped by a control' : 'alert raised'}`] : []),
          ...(low ? [`confirmed by a person: ${low === 'not_prevented' ? 'an EDR\'s action did not stop it' : 'the EDR alerts are not evidence of this run'}`] : []),
        ].join('; ') || null;
    const said = reason || (exitCode === null ? 'No result.' : `Exit ${exitCode}.`);
    return {
      ...(confirmed && s === confirmed ? { confirmed } : low ? { confirmed: low } : {}),
      state: s,
      reason: low ? `${said} ${LOWERED_TEXT[low]}` : said,
      edr: edrText,
      stages: isBundle ? stages : [],
      stagesText: isBundle ? stages.map((st, i) => `${i + 1}:${st.outcome === 'skipped' ? 'skip' : st.exit_code}`).join(' ') : '',
    };
  }
}

/**
 * The vendor names of a launch-blocked result doc (the reconciliation pass
 * rewrote the agent's 260 to 126 because the EDR's alert proves it), or null.
 */
function launchBlockVendors(src: Record<string, unknown>): string | null {
  if (getSourceField(src, 'f0rtika.edr_launch_blocked') !== true) return null;
  const raw = getSourceField(src, 'f0rtika.launch_block.vendors');
  const keys = (Array.isArray(raw) ? raw : []).filter((k): k is EdrVendorKey => EDR_VENDORS.some((v) => v.key === k));
  return joinNames(vendorNames(keys)) || 'an EDR';
}

const vendorNames = (keys: EdrVendorKey[]) =>
  keys.flatMap((k) => EDR_VENDORS.filter((v) => v.key === k).map((v) => v.name as string));

/** "Stopped by SentinelOne: the EDR terminated the agent and the test. Stages not reported." */
export function edrTerminatedReason(vendors: EdrVendorKey[]): string {
  return `Stopped by ${joinNames(vendorNames(vendors))}: the EDR terminated the agent and the test. Stages not reported.`;
}

/**
 * A watchdog-failed run that the EDR reconciliation pass proved was stopped by
 * the EDR killing the agent (`result.edr_terminated`). Protected, but we never
 * learn which stage was running, so no stages are reported.
 */
export function edrTerminatedVerdict(t: EdrTermination): Verdict {
  const names = vendorNames(t.vendors);
  return {
    state: 'protected',
    reason: edrTerminatedReason(t.vendors),
    edr: names.map((n) => `${n}: prevented (agent terminated)`).join('; ') || null,
    stages: [],
    stagesText: 'stages unknown',
  };
}
