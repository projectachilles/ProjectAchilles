/**
 * Zod schemas for the run readings settings endpoints.
 */

import { z } from 'zod';
import { RUN_READINGS_MAX_DAILY_LIMIT, RUN_READINGS_MODEL_PATTERN } from '../services/readings/config.js';

// A provider key is a long opaque string. Never logged, never returned.
const ApiKey = z.string().min(20).max(512).regex(/^\S+$/, 'The API key must not contain spaces');
const Model = z.string().regex(RUN_READINGS_MODEL_PATTERN, 'The model must be a model id such as claude-opus-5-5');

export const RunReadingsSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  model: Model.optional(),
  api_key: ApiKey.optional(),
  batch: z.boolean().optional(),
  daily_limit: z.number().int().min(1).max(RUN_READINGS_MAX_DAILY_LIMIT).optional(),
  review: z.boolean().optional(),
});

/** A reviewer's judgment of what a reading proposes. It changes no verdict. */
export const ProposalJudgmentSchema = z.object({
  judgment: z.enum(['right', 'wrong']),
  note: z.string().trim().max(1000).optional(),
});

/** Why a person confirms a proposal, or revokes a confirmed one: written, and long enough to say something. */
const REASON = z.string().trim().max(1000)
  // Counted on what a person can read: control and invisible format characters say nothing.
  .refine((s) => s.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().length >= 10, 'Give a reason of at least 10 characters');
export const ProposalConfirmSchema = z.object({ reason: REASON });
export const OverrideRevokeSchema = z.object({ reason: REASON });

/** The confirmed overrides: those in effect by default. */
export const OverrideListQuerySchema = z.object({
  state: z.enum(['active', 'revoked', 'all']).default('active'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

/** The proposals list: what waits for a judgment by default, a page at a time. */
export const ProposalListQuerySchema = z.object({
  state: z.enum(['waiting', 'reviewed', 'all']).default('waiting'),
  check: z.enum(['accepted', 'dropped', 'all']).default('all'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export const RunReadingsTestSchema = z.object({
  model: Model.optional(),
  api_key: ApiKey.optional(),
});

const RULE_STATE = z.enum(['none', 'unprotected', 'detected', 'prevented', 'protected']);

/**
 * A person's change of a run's verdict by hand: the verdict and the EDR
 * evidence they were shown (both must still be the run's when it is made), the
 * verdict they chose, the stage for a stop (0 for the run), and why.
 */
export const ManualOverrideSchema = z.object({
  from: RULE_STATE,
  to: RULE_STATE,
  stage: z.number().int().min(0).max(1000),
  evidence: z.record(z.string().max(300), z.array(z.string().max(300)).max(100))
    .refine((e) => Object.keys(e).length <= 5000, 'Too many result documents'),
  reason: REASON,
});
