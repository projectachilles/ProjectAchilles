// Run readings settings routes, mounted at /api/integrations/run-readings.
//
// Permission model (as the EDR integrations):
//   - integrations:read   → masked settings, status, the preview of what is sent
//   - integrations:write  → save, test and remove the provider key
// The settings are deployment-wide: one key and one switch, read by the
// background pass. The preview and the counts are limited to the caller's
// organization. No route here returns a reading: a run's explanation is served
// beside its verdict, by `GET /api/agent/admin/tasks/:id/reading`.

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { requireClerkAuth, requirePermission } from '../middleware/clerk.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { callerOrg } from '../middleware/orgScope.js';
import { validate } from '../middleware/validation.js';
import { RunReadingsSettingsSchema, RunReadingsTestSchema } from '../schemas/readings.schemas.js';
import { IntegrationsSettingsService } from '../services/integrations/settings.js';
import { userText } from '../services/readings/anthropicProvider.js';
import { collectReadingInput } from '../services/readings/collector.js';
import { RUN_READINGS_DEFAULT_MODEL, RUN_READINGS_PROVIDER } from '../services/readings/config.js';
import type { RunReadingsSettings } from '../services/readings/config.js';
import { buildEvidencePack } from '../services/readings/evidencePack.js';
import { lastPass } from '../services/readings/pass.js';
import { providerFor } from '../services/readings/provider.js';
import { JUDGE_VERSION, RUBRIC } from '../services/readings/rubric.js';
import { countsSince, newestFinishedRun } from '../services/readings/store.js';

const router = Router();
router.use(requireClerkAuth());

const settingsService = () => new IntegrationsSettingsService();

const ENV_MESSAGE = 'Run readings are set through environment variables (RUN_READINGS_API_KEY) and cannot be changed here. Remove them to configure run readings from the console.';

/**
 * One key and one switch serve every organization of the deployment, so in
 * multi-tenant mode (REQUIRE_ORG_ISOLATION=true) no organization account may
 * change them, as with the EDR integrations. There they are set through the
 * RUN_READINGS_* environment variables.
 */
function requireDeploymentScopeForReadingsWrite(_req: Request, _res: Response, next: NextFunction): void {
  if (process.env.REQUIRE_ORG_ISOLATION === 'true') {
    next(new AppError(
      'Run readings are shared by every organization in this deployment, so they cannot be changed from an organization account when REQUIRE_ORG_ISOLATION=true. Configure them with the RUN_READINGS_* environment variables.',
      403,
    ));
    return;
  }
  next();
}

/** GET /api/integrations/run-readings — masked settings (the key is never returned). */
router.get('/', requirePermission('integrations:read'), (_req, res) => {
  res.json(settingsService().getRunReadingsSettingsMasked());
});

/** POST /api/integrations/run-readings — save settings (partial update). */
router.post('/', requirePermission('integrations:write'), requireDeploymentScopeForReadingsWrite, validate(RunReadingsSettingsSchema), asyncHandler(async (req, res) => {
  const svc = settingsService();
  // The environment outranks a saved section, so a save would change nothing and look as if it had.
  if (svc.isEnvRunReadingsConfigured()) throw new AppError(ENV_MESSAGE, 400);
  try {
    svc.saveRunReadingsSettings(req.body as Partial<Pick<RunReadingsSettings, 'enabled' | 'model' | 'api_key' | 'batch' | 'daily_limit'>>);
  } catch (err) {
    throw new AppError(err instanceof Error ? err.message : String(err), 400);
  }
  res.json({ success: true, settings: svc.getRunReadingsSettingsMasked() });
}));

/**
 * DELETE /api/integrations/run-readings — remove the saved key and switch.
 * Stored readings stay. While the environment supplies the key, this removes
 * only a section saved earlier, which is not in use.
 */
router.delete('/', requirePermission('integrations:write'), requireDeploymentScopeForReadingsWrite, asyncHandler(async (_req, res) => {
  try {
    settingsService().deleteRunReadingsSettings();
  } catch (err) {
    throw new AppError(err instanceof Error ? err.message : String(err), 400);
  }
  res.json({ success: true });
}));

/**
 * POST /api/integrations/run-readings/test — prove the key and the model by
 * looking the model up. Asks for no reading and costs nothing.
 */
router.post('/test', requirePermission('integrations:write'), requireDeploymentScopeForReadingsWrite, validate(RunReadingsTestSchema), asyncHandler(async (req, res) => {
  const { api_key, model } = req.body as { api_key?: string; model?: string };
  const stored = settingsService().getRunReadingsSettings();
  const key = api_key || stored?.api_key;
  if (!key) {
    res.json({ success: false, error: 'Enter an API key to test' });
    return;
  }
  const provider = await providerFor({ provider: RUN_READINGS_PROVIDER, model: model ?? stored?.model ?? RUN_READINGS_DEFAULT_MODEL, api_key: key });
  const checked = await provider.check();
  res.json(checked.ok ? { success: true, model: checked.model } : { success: false, error: checked.error });
}));

/** GET /api/integrations/run-readings/status — the last pass and the last 24 hours, for the caller's organization. */
router.get('/status', requirePermission('integrations:read'), (req, res) => {
  const org = callerOrg(req);
  const settings = settingsService().getRunReadingsSettingsMasked();
  const pass = lastPass();
  res.json({
    enabled: settings.enabled && settings.configured,
    daily_limit: settings.daily_limit,
    last_pass_at: pass?.at ?? null,
    last_error: pass?.error ?? null,
    last_24h: countsSince(new Date(Date.now() - 24 * 60 * 60_000).toISOString(), org),
  });
});

/**
 * GET /api/integrations/run-readings/preview — exactly what a reading of the
 * organization's newest finished run would send: the instructions and the
 * evidence text, names already replaced. Sends nothing; works with readings
 * off, so an administrator can read it before switching them on.
 */
router.get('/preview', requirePermission('integrations:read'), asyncHandler(async (req, res) => {
  const task = newestFinishedRun(callerOrg(req));
  if (!task) {
    res.json({ available: false, reason: 'no_run' });
    return;
  }
  const collected = await collectReadingInput(task);
  if (!collected.ok) {
    res.json({ available: false, reason: collected.reason });
    return;
  }
  const built = buildEvidencePack(collected.input);
  if (!built) {
    res.json({ available: false, reason: 'not_readable' });
    return;
  }
  res.json({
    available: true,
    judge: JUDGE_VERSION,
    model: settingsService().getRunReadingsSettingsMasked().model,
    run: { task_id: task.id, test_name: task.payload?.test_name ?? '', completed_at: task.completed_at ?? null },
    instructions: RUBRIC,
    evidence: userText(built.pack),
    names_replaced: Object.keys(built.names).length,
  });
}));

export default router;
