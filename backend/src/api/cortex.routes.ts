// Cortex XDR integration routes — mounted at /api/integrations/cortex.
//
// Permission model (mirrors SentinelOne and Sophos):
//   - integrations:read   → view settings (masked), sync status
//   - integrations:write  → save/test/delete credentials, manual sync
// Ingested alerts are read through /api/analytics/cortex. Nothing here writes
// to Cortex XDR: permission_mode is stored, but the client has no write path.

import { Router } from 'express';
import type { z } from 'zod';
import { requireClerkAuth, requirePermission } from '../middleware/clerk.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { requireDeploymentScopeForEdrWrite } from '../middleware/edrScope.middleware.js';
import { validateUrlForSSRF } from '../middleware/urlValidation.js';
import { validate } from '../middleware/validation.js';
import { CortexSettingsSchema, CortexSyncSchema, CortexTestSchema } from '../schemas/cortex.schemas.js';
import { CORTEX_KEY_FOR_NEW_TENANT, IntegrationsSettingsService } from '../services/integrations/settings.js';
import { CortexClient, normalizeCortexApiUrl } from '../services/cortex/cortex-client.js';
import { CortexSyncService } from '../services/cortex/sync.service.js';
import { prepareEdrEs } from '../services/edr/es-readiness.js';

const router = Router();
router.use(requireClerkAuth());

/**
 * The one sync service of the process: its lock, its reset count and isDue()
 * live in the instance, so the background tick in server.ts uses this one too.
 */
export const cortexSyncService = new CortexSyncService();

/** Deployment-wide, like the other EDRs: the background sync reads only these settings. */
function settingsService(): IntegrationsSettingsService {
  return new IntegrationsSettingsService();
}

/** An error about the request itself (a bad URL, incomplete settings), answered as 400. */
function badRequest(err: unknown): AppError {
  return new AppError(err instanceof Error ? err.message : String(err), 400);
}

function normalizeUrl(raw: string): string {
  try {
    return normalizeCortexApiUrl(raw);
  } catch (err) {
    throw badRequest(err);
  }
}

async function checkSsrf(url: string): Promise<void> {
  try {
    await validateUrlForSSRF(url);
  } catch (err) {
    throw badRequest(err);
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** GET /api/integrations/cortex — masked settings (key never returned). */
router.get('/', requirePermission('integrations:read'), (_req, res) => {
  res.json(settingsService().getCortexSettingsMasked());
});

/** POST /api/integrations/cortex — save settings (partial update). */
router.post('/', requirePermission('integrations:write'), requireDeploymentScopeForEdrWrite, validate(CortexSettingsSchema), asyncHandler(async (req, res) => {
  const svc = settingsService();
  // A saved file section outranks the env credentials, so it would silently
  // shadow them (and desync the checkpoint, which lives under cortex_sync).
  if (svc.isEnvCortexConfigured()) {
    throw new AppError('Cortex XDR credentials are set via environment variables (CORTEX_API_URL, CORTEX_API_KEY_ID, CORTEX_API_KEY) and cannot be changed here. Remove these env vars to configure Cortex XDR from the UI.', 400);
  }
  const body = req.body as z.infer<typeof CortexSettingsSchema>;
  if (body.api_url) {
    body.api_url = normalizeUrl(body.api_url);
    await checkSsrf(body.api_url);
  }

  try {
    // Refuses an incomplete first save, and the stored key for another host or key ID.
    svc.saveCortexSettings(body);
  } catch (err) {
    throw badRequest(err);
  }

  // Check the Elasticsearch key and create the indices now, so a key that
  // can't write shows on the Settings card instead of as a silent sync failure.
  const elasticsearch = await prepareEdrEs('cortex');

  // Start pulling right away instead of waiting for the next poll tick.
  cortexSyncService.syncAll().catch((err) => {
    console.warn('⚠ Cortex XDR sync after settings save failed:', err instanceof Error ? err.message : err);
  });

  res.json({ success: true, elasticsearch });
}));

/** DELETE /api/integrations/cortex — remove stored settings. */
router.delete('/', requirePermission('integrations:write'), requireDeploymentScopeForEdrWrite, asyncHandler(async (_req, res) => {
  try {
    settingsService().deleteCortexSettings();
  } catch (err) {
    throw badRequest(err);
  }
  res.json({ success: true });
}));

/**
 * POST /api/integrations/cortex/test — read alerts and endpoints, reported
 * separately. What Cortex answers, a refused key included, comes back as 200
 * with `success`; 400 means the request itself could not be tested.
 */
router.post('/test', requirePermission('integrations:write'), requireDeploymentScopeForEdrWrite, validate(CortexTestSchema), asyncHandler(async (req, res) => {
  const body = req.body as z.infer<typeof CortexTestSchema>;
  const stored = settingsService().getCortexCredentials();
  const apiUrl = body.api_url ? normalizeUrl(body.api_url) : stored?.api_url;
  const keyId = body.api_key_id ?? stored?.api_key_id;
  // The stored key is only ever sent to the stored host, with the stored key ID.
  const storedKey = stored && apiUrl === stored.api_url && keyId === stored.api_key_id ? stored.api_key : undefined;
  const apiKey = body.api_key ?? storedKey;
  if (!apiUrl || !keyId || !apiKey) {
    throw new AppError(stored ? CORTEX_KEY_FOR_NEW_TENANT : 'api_url, api_key_id and api_key are required', 400);
  }
  await checkSsrf(apiUrl);

  let client: CortexClient;
  try {
    client = new CortexClient({
      api_url: apiUrl,
      api_key_id: keyId,
      api_key: apiKey,
      key_type: body.key_type ?? stored?.key_type ?? 'advanced',
      permission_mode: 'read_only',
    });
  } catch (err) {
    throw badRequest(err);
  }
  const { success, message, alerts, endpoints } = await client.testConnection();
  res.json(success ? { success, message, alerts, endpoints } : { success, error: message, alerts, endpoints });
}));

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

/**
 * POST /api/integrations/cortex/sync — start a manual sync ({ reset: true }
 * re-runs the backfill). Returns 202 at once; poll /sync/status. A request
 * while a sync runs starts nothing and does not reset: `started: false`.
 */
router.post('/sync', requirePermission('integrations:write'), requireDeploymentScopeForEdrWrite, validate(CortexSyncSchema), asyncHandler(async (req, res) => {
  if (!settingsService().isCortexConfigured()) {
    throw new AppError('Cortex XDR integration is not configured', 400);
  }
  if (cortexSyncService.getSyncStatus().inProgress) {
    res.status(202).json({ success: true, data: { started: false, inProgress: true } });
    return;
  }
  const { reset } = req.body as z.infer<typeof CortexSyncSchema>;
  if (reset) cortexSyncService.resetCheckpoints();
  cortexSyncService.syncAll().catch((err) => {
    console.warn('⚠ Cortex XDR manual sync failed:', err instanceof Error ? err.message : err);
  });
  res.status(202).json({ success: true, data: { started: true, inProgress: true } });
}));

/** GET /api/integrations/cortex/sync/status */
router.get('/sync/status', requirePermission('integrations:read'), (_req, res) => {
  res.json(cortexSyncService.getSyncStatus());
});

export default router;
