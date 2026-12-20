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
// This module is pure: it decides the fields from the override and the
// documents' exit codes, and writes nothing. The plan (`projectOverride`) is
// used only while the release lets a person confirm a proposal; the readings
// collector takes the fields off every document it reads (`withoutConfirmation`)
// whatever is switched off.

/** The kinds of confirmed proposal the readers honour. A kind not listed cannot be confirmed. */
export const HONOURED_KINDS: readonly string[] = ['stopped_by_control', 'alert_detected'];

export const CONFIRMED_FLAG_FIELDS = ['confirmed_detected', 'confirmed_stage_detected', 'confirmed_prevented', 'confirmed_stage_prevented'] as const;
export const CONFIRMED_ID_FIELD = 'confirmed_override_id';
export const CONFIRMED_FIELDS = [...CONFIRMED_FLAG_FIELDS, CONFIRMED_ID_FIELD] as const;
export type ConfirmedField = (typeof CONFIRMED_FIELDS)[number];

/** The canonical mapping of the fields, put on an index before the first write there. */
export const CONFIRMED_FIELD_MAPPINGS: Record<ConfirmedField, { type: 'boolean' | 'long' }> = {
  confirmed_detected: { type: 'boolean' },
  confirmed_stage_detected: { type: 'boolean' },
  confirmed_prevented: { type: 'boolean' },
  confirmed_stage_prevented: { type: 'boolean' },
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
  confirmed_override_id: null,
};

export interface ProjectedOverride {
  id: number;
  kind: string;
  /** The stage the override is about; 0 for the run as a whole. */
  stage: number;
  /** The stage's control id in the run's result, for a stage override. */
  control_id: string | null;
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
      ? { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true, confirmed_override_id: o.id }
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
