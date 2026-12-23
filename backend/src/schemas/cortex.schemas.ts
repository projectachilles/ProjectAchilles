/**
 * Zod schemas for the Cortex XDR integration endpoints.
 */

import { z } from 'zod';
import { CORTEX_MAX_BACKFILL_DAYS } from '../services/cortex/defaults.js';

// Both travel in request headers, so only printable ASCII without spaces works.
const headerSafe = (max: number) =>
  z.string().min(1).max(max).regex(/^[\x21-\x7e]+$/, 'must not contain spaces or line breaks');

const connection = {
  api_url: z.string().url().max(300).optional(),
  api_key_id: headerSafe(64).optional(),
  // Never logged/returned.
  api_key: headerSafe(4096).optional(),
  key_type: z.enum(['standard', 'advanced']).optional(),
};

export const CortexSettingsSchema = z.object({
  ...connection,
  label: z.string().max(120).optional(),
  permission_mode: z.enum(['read_only', 'response']).optional(),
  poll_interval_minutes: z.number().int().min(1).max(1440).optional(),
  backfill_days: z.number().int().min(1).max(CORTEX_MAX_BACKFILL_DAYS).optional(),
});

export const CortexTestSchema = z.object(connection);

export const CortexSyncSchema = z.object({
  /** Clear the checkpoint and redo the initial backfill. */
  reset: z.boolean().optional(),
});

export const CortexAutoResolveModeSchema = z.object({
  mode: z.enum(['disabled', 'dry_run', 'enabled']),
});
