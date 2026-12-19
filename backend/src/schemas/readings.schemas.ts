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
});

export const RunReadingsTestSchema = z.object({
  model: Model.optional(),
  api_key: ApiKey.optional(),
});
