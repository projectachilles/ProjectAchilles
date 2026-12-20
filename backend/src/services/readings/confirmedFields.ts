// What a confirmed override writes on its run's result documents.
//
// The record of an override is a row in SQLite (store.ts). What the verdict
// rules and the score read is on the run's result documents in Elasticsearch,
// as fields of their own, `f0rtika.confirmed_*`: never an EDR's flag, never a
// changed exit code. The rules count them where they count an EDR's own
// evidence (`evidenceSourceKeys`, outcomes/vendors.ts), so the fields have the
// meaning the vendor flags of those names have:
//
//   confirmed_stage_detected / confirmed_stage_prevented   this stage's own
//   confirmed_detected / confirmed_prevented               the run's (a standalone test's own)
//   confirmed_override_id                                  which override wrote them, on every document of the run
//
// A confirmed proposal that takes protection away writes the other way: it
// adds no evidence, it sets evidence aside (the meaning is in vendors.ts):
//
//   confirmed_not_prevented                                no source's prevention counts on the run
//   confirmed_not_detected                                 no source's evidence counts on the run at all
//
// The EDRs' own flags stay as the EDRs wrote them, and what the test itself
// reported is never set aside: no field here makes a result that exited 126
// read as anything else.
//
// This module is pure: it decides the fields from the override and the
// documents' exit codes, and writes nothing. The plan (`projectOverride`) is
// used only while the release lets a person confirm a proposal; the readings
// collector takes the fields off every document it reads (`withoutConfirmation`)
// whatever is switched off.

import { confirmationAvailable } from './config.js';

/** The kinds of confirmed proposal the readers honour. A kind not listed cannot be confirmed. */
export const HONOURED_KINDS: readonly string[] = ['stopped_by_control', 'alert_detected', 'weaker'];

export const CONFIRMED_FLAG_FIELDS = [
  'confirmed_detected', 'confirmed_stage_detected', 'confirmed_prevented', 'confirmed_stage_prevented',
  'confirmed_not_prevented', 'confirmed_not_detected',
] as const;
export const CONFIRMED_ID_FIELD = 'confirmed_override_id';
export const CONFIRMED_FIELDS = [...CONFIRMED_FLAG_FIELDS, CONFIRMED_ID_FIELD] as const;
export type ConfirmedField = (typeof CONFIRMED_FIELDS)[number];

/** The canonical mapping of the fields, put on an index before the first write there. */
export const CONFIRMED_FIELD_MAPPINGS: Record<ConfirmedField, { type: 'boolean' | 'long' }> = {
  confirmed_detected: { type: 'boolean' },
  confirmed_stage_detected: { type: 'boolean' },
  confirmed_prevented: { type: 'boolean' },
  confirmed_stage_prevented: { type: 'boolean' },
  confirmed_not_prevented: { type: 'boolean' },
  confirmed_not_detected: { type: 'boolean' },
  confirmed_override_id: { type: 'long' },
};

/** The fields as written on one document: every one of them, a value or null, so a write also takes away what an earlier one put. */
export type ConfirmedValues = Record<(typeof CONFIRMED_FLAG_FIELDS)[number], true | null> & { confirmed_override_id: number | null };

/** Every field null: what revoking an override writes. */
export const CLEARED: ConfirmedValues = {
  confirmed_detected: null,
  confirmed_stage_detected: null,
  confirmed_prevented: null,
  confirmed_stage_prevented: null,
  confirmed_not_prevented: null,
  confirmed_not_detected: null,
  confirmed_override_id: null,
};

export interface ProjectedOverride {
  id: number;
  kind: string;
  /** The stage the override is about; 0 for the run as a whole. */
  stage: number;
  /** The stage's control id in the run's result, for a stage override. */
  control_id: string | null;
  /** The verdict the override starts from and the one it gives. A lowering is written by these. */
  from_state: string;
  to_state: string;
}

/** Why a lowering that questions the test's own result is refused, wherever it is asked. */
export const NOT_THE_TESTS_OWN_RESULT = 'A confirmation can set an EDR\'s evidence aside, never what the test itself reported: this run reads as it does by its own exit codes';

/**
 * What a confirmed `weaker` proposal sets aside, by the verdict it gives, or
 * why it sets nothing aside. To Detected: the prevention only. To Unprotected
 * or to no verdict: all of the EDRs' evidence, after which the exit codes
 * alone decide which of the two the run reads as (the confirmation's live
 * check holds that to what was proposed). From Protected: nothing, because
 * that verdict is the test's own exit code and not evidence.
 */
export function setAsideOf(from: string, to: string): { ok: true; fields: Pick<ConfirmedValues, 'confirmed_not_prevented' | 'confirmed_not_detected'> } | { ok: false; why: string } {
  if (from !== 'prevented' && from !== 'detected') return { ok: false, why: NOT_THE_TESTS_OWN_RESULT };
  if (to === 'detected' && from === 'prevented') return { ok: true, fields: { confirmed_not_prevented: true, confirmed_not_detected: null } };
  if (to === 'unprotected' || to === 'none') return { ok: true, fields: { confirmed_not_prevented: true, confirmed_not_detected: true } };
  return { ok: false, why: `no reader takes a run from "${from}" to "${to}"` };
}

/** One result document of the run, as far as the projection reads it. */
export interface RunDoc {
  id: string;
  /** The document's control id; null for a standalone test's one document. */
  controlId: string | null;
  exitCode: number | null;
}

const SETTLED_CODES: readonly number[] = [0, 101, 105, 126, 127];

/**
 * Whether a result with this exit code can have been stopped by a control: it
 * reported, and neither ran to the end (101), nor was skipped (0), nor was
 * blocked as the test itself saw (105, 126, 127). The gate `stagePreventedBy`
 * applies to an EDR's own evidence, said here for the write: the views of a
 * whole chain read the run's `_prevented` flag without looking at the exit
 * code, so the flag must never be on a result that ran.
 */
export function canHaveBeenStopped(exitCode: number | null): boolean {
  return exitCode !== null && Number.isFinite(exitCode) && !SETTLED_CODES.includes(exitCode);
}

/**
 * The fields an override puts on each document of its run, or why it puts
 * none. All or nothing: an override that cannot be written whole on the run as
 * it is, is not written in part.
 */
export function projectOverride(
  o: ProjectedOverride,
  docs: readonly RunDoc[],
): { ok: true; writes: Map<string, ConfirmedValues> } | { ok: false; why: string } {
  if (!HONOURED_KINDS.includes(o.kind)) return { ok: false, why: `no reader honours a confirmed "${o.kind}" proposal` };
  if (docs.length === 0) return { ok: false, why: 'the run has no result document' };
  const mark: ConfirmedValues = { ...CLEARED, confirmed_override_id: o.id };

  if (o.kind === 'alert_detected') {
    // The run's alert: on every document, as an EDR's own run-wide flag is. It names no stage.
    return { ok: true, writes: new Map(docs.map((d) => [d.id, { ...mark, confirmed_detected: true }])) };
  }

  if (o.kind === 'weaker') {
    // Evidence set aside: on every document of the run, because the rules read each document by itself.
    const aside = setAsideOf(o.from_state, o.to_state);
    if (!aside.ok) return { ok: false, why: aside.why };
    return { ok: true, writes: new Map(docs.map((d) => [d.id, { ...mark, ...aside.fields }])) };
  }

  // stopped_by_control: the stage's own document, or a standalone test's one document.
  const standalone = docs.length === 1 && docs[0].controlId === null;
  const target = o.stage === 0
    ? (standalone ? docs[0] : undefined)
    : (o.control_id === null ? undefined : docs.find((d) => d.controlId === o.control_id));
  if (!target) return { ok: false, why: 'the run\'s result has no document for the stage the override is about' };
  if (!canHaveBeenStopped(target.exitCode)) return { ok: false, why: 'the result ran to the end, was skipped or was blocked: it cannot be recorded as stopped' };
  return {
    ok: true,
    writes: new Map(docs.map((d) => [d.id, d.id === target.id
      ? { ...mark, confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true }
      : mark])),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A result document's source without any confirmation on it, in nested or
 * flattened form: what the rules alone see. A reading is made on this, so a
 * person's confirmation never comes back as evidence for the next reading.
 */
export function withoutConfirmation(source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith('f0rtika.confirmed_')) continue;
    if (key === 'f0rtika' && isRecord(value)) {
      out[key] = Object.fromEntries(Object.entries(value).filter(([k]) => !k.startsWith('confirmed_')));
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** A result document's source as it would be with these fields written: null takes a field away. */
export function withConfirmation(source: Record<string, unknown>, values: ConfirmedValues): Record<string, unknown> {
  const bare = withoutConfirmation(source);
  const set = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
  return { ...bare, f0rtika: { ...(isRecord(bare.f0rtika) ? bare.f0rtika : {}), ...set } };
}

// ── How many overrides are in effect on the results a search matches ──
//
// A count for the places that show a score or a report: they say how many
// confirmations are in effect on the results of the period, so a reader of the
// number knows a person's judgment is in it. It is a count of the overrides'
// ids on the documents, never a rule: nothing reads it to decide an outcome.
// The Proposals tab lists the same overrides, one by one.

/** `confirmed: { overrides, setAside }` on the answers that carry the count; absent when none is in effect. */
export interface OverridesInEffect {
  /** Overrides in effect on the results matched: one per run a person confirmed something on. */
  overrides: number;
  /** Of those, the ones that set an EDR's evidence aside (took protection away). */
  setAside: number;
}

const OVERRIDES_AGG = 'confirmed_overrides';
const SET_ASIDE_AGG = 'confirmed_set_aside';
const idCardinality = () => ({ cardinality: { field: `f0rtika.${CONFIRMED_ID_FIELD}` } });

/**
 * The aggregations that count them, to put beside a search's own. None while
 * confirming is off, so every request is then what it was.
 */
export function overridesInEffectAggs(): Record<string, unknown> {
  if (!confirmationAvailable()) return {};
  return {
    [OVERRIDES_AGG]: idCardinality(),
    // A lowering writes this field on every document of its run; a confirmation that adds evidence never does.
    [SET_ASIDE_AGG]: { filter: { term: { 'f0rtika.confirmed_not_prevented': true } }, aggs: { overrides: idCardinality() } },
  };
}

/** The count from a response that asked for `overridesInEffectAggs`; null when none is in effect or none was asked for. */
export function overridesInEffectOf(aggregations: unknown): OverridesInEffect | null {
  if (!isRecord(aggregations)) return null;
  const value = (agg: unknown): number => {
    const v = isRecord(agg) ? Number(agg.value) : 0;
    return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  };
  const overrides = value(aggregations[OVERRIDES_AGG]);
  if (overrides === 0) return null;
  const aside = aggregations[SET_ASIDE_AGG];
  return { overrides, setAside: Math.min(overrides, value(isRecord(aside) ? aside.overrides : undefined)) };
}
