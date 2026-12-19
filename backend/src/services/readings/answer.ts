// The closed answer format of a reading.
//
// The JSON schema is written by hand, inside what structured outputs accept
// (no length or number limits, every property required, no nullable fields).
// `parseAnswer` checks the same shape again in code: a refusal or a cut-off
// answer can end a response that does not match the schema.

import { z } from 'zod';

export const PROPOSAL_KINDS = ['none', 'stopped_by_control', 'alert_detected', 'weaker'] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const WEAKER_TARGETS = ['not_applicable', 'detected', 'unprotected', 'no_verdict'] as const;
export type WeakerTarget = (typeof WEAKER_TARGETS)[number];

export const STAGE_FINDINGS = ['ran', 'stopped_by_control', 'blocked', 'did_not_complete', 'skipped', 'unknown'] as const;

export const ANSWER_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['what_happened', 'stages', 'cause_established', 'proposal'],
  properties: {
    what_happened: {
      type: 'string',
      description: 'What happened in the run, in plain words, in at most 90 words. Cite evidence ids in brackets, like [E3].',
    },
    stages: {
      type: 'array',
      description: 'One entry per stage of the test, in order. Empty for a test with no stages.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['stage', 'finding', 'evidence'],
        properties: {
          stage: { type: 'integer', description: 'The stage number.' },
          finding: { type: 'string', enum: STAGE_FINDINGS },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Evidence ids, like "E3".' },
        },
      },
    },
    cause_established: {
      type: 'boolean',
      description: 'False when the evidence does not show why a stage or the run did not complete.',
    },
    proposal: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'stage', 'weaker_to', 'evidence', 'reason'],
      properties: {
        kind: { type: 'string', enum: PROPOSAL_KINDS },
        stage: { type: 'integer', description: 'The stage the proposal is about; 0 for the run as a whole or when kind is "none".' },
        weaker_to: { type: 'string', enum: WEAKER_TARGETS, description: '"not_applicable" unless kind is "weaker".' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'The evidence ids the proposal rests on. Empty when kind is "none".' },
        reason: { type: 'string', description: 'One or two sentences. Empty when kind is "none".' },
      },
    },
  },
} as const;

const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : v);
/** `E3`, however it was written: ` e3 `, `[E3]`, `(E3)`. Anything else is kept, and then matches no item. */
const evidenceId = (raw: string) => {
  const id = raw.trim().toUpperCase();
  return /^[[(]?E\d{1,4}[\])]?$/.test(id) ? id.replace(/[[\]()]/g, '') : id;
};
const evidenceIds = z.array(z.string()).transform((ids) => [...new Set(ids.map(evidenceId))]);

// Strict at every level: a key the format does not have means the text is not the format.
const AnswerSchema = z.strictObject({
  what_happened: z.string(),
  stages: z.array(z.strictObject({
    stage: z.number().int(),
    // An enum value can come back with different capitalisation, with no error.
    finding: z.preprocess(lower, z.enum(STAGE_FINDINGS)),
    evidence: evidenceIds,
  })),
  cause_established: z.boolean(),
  proposal: z.strictObject({
    kind: z.preprocess(lower, z.enum(PROPOSAL_KINDS)),
    stage: z.number().int(),
    weaker_to: z.preprocess(lower, z.enum(WEAKER_TARGETS)),
    evidence: evidenceIds,
    reason: z.string(),
  }),
});

export type ReadingAnswer = z.infer<typeof AnswerSchema>;

/** The answer, or null when the text is not one. Never throws. */
export function parseAnswer(text: string): ReadingAnswer | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = AnswerSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
