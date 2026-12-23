// Cortex XDR integration routes — mounted at /api/integrations/cortex.
//
// Permission model (mirrors SentinelOne and Sophos):
//   - integrations:read   → view settings (masked), sync status, auto-resolve status/receipts
//   - integrations:write  → save/test/delete credentials, manual sync, auto-resolve mode
// Ingested alerts are read through /api/analytics/cortex. No route writes to
// Cortex XDR: only the opt-in auto-resolve pass of the sync does, and it needs
// permission_mode 'response', without which the client refuses the write too.

import { Router } from 'express';
import type { Request } from 'express';
import type { z } from 'zod';
import { requireClerkAuth, requirePermission } from '../middleware/clerk.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { requireDeploymentScopeForEdrWrite } from '../middleware/edrScope.middleware.js';
import { validateUrlForSSRF } from '../middleware/urlValidation.js';
import { validate } from '../middleware/validation.js';
import { CortexAutoResolveModeSchema, CortexSettingsSchema, CortexSyncSchema, CortexTestSchema } from '../schemas/cortex.schemas.js';
import { CORTEX_KEY_FOR_NEW_TENANT, IntegrationsSettingsService } from '../services/integrations/settings.js';
import { CortexClient, normalizeCortexApiUrl } from '../services/cortex/cortex-client.js';
import { CortexSyncService } from '../services/cortex/sync.service.js';
import { CORTEX_INDEX } from '../services/cortex/index-management.js';
import { cortexTenantKey } from '../services/cortex/normalize.js';
import { SettingsService as AnalyticsSettingsService } from '../services/analytics/settings.js';
import { getSharedEsClient } from '../services/analytics/sharedClient.js';
import { prepareEdrEs } from '../services/edr/es-readiness.js';
import { RECEIPT_TIME_SORT } from '../services/edr/receipt-sort.js';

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

// ---------------------------------------------------------------------------
// Auto-resolve (default disabled)
// ---------------------------------------------------------------------------

function esClientOrNull() {
  const settings = new AnalyticsSettingsService().getSettings();
  return settings.configured ? getSharedEsClient(settings) : null;
}

/** This tenant's alerts, or null while none is configured. Alert ids are numbered per tenant, so receipts of an earlier one would mislead. */
function tenantAlerts(): object[] | null {
  const creds = settingsService().getCortexCredentials();
  return creds && [{ term: { doc_type: 'alert' } }, { term: { tenant: cortexTenantKey(creds.api_url) } }];
}

const WINDOWS = [['last24h', 'now-24h'], ['last7d', 'now-7d'], ['last30d', 'now-30d']] as const;

/**
 * Receipts without an error over 24h / 7d / 30d: alerts resolved, and apart
 * from them alerts a dry run would have resolved (it never sets auto_resolved).
 */
async function receiptCounts() {
  const counts = { last24h: 0, last7d: 0, last30d: 0 };
  const dryRun = { last24h: 0, last7d: 0, last30d: 0 };
  const es = esClientOrNull();
  const alerts = tenantAlerts();
  if (!es || !alerts) return { counts, dryRun };
  const failed = { exists: { field: 'f0rtika.auto_resolve_error' } };
  const resolved = { term: { 'f0rtika.auto_resolved': true } };
  const count = async (filter: object[], mustNot: object[]): Promise<number> => {
    try {
      const res = await es.count({
        index: CORTEX_INDEX,
        query: { bool: { filter: [...alerts, ...filter], must_not: mustNot } },
      });
      return res.count;
    } catch {
      return 0; // Missing index / transient.
    }
  };
  for (const [key, gte] of WINDOWS) {
    counts[key] = await count([resolved, { range: { 'f0rtika.auto_resolved_at': { gte } } }], [failed]);
    dryRun[key] = await count([{ range: { 'f0rtika.auto_resolve_dry_run_at': { gte } } }], [resolved, failed]);
  }
  return { counts, dryRun };
}

const RECEIPT_FIELDS = ['auto_resolved_at', 'auto_resolve_dry_run_at', 'auto_resolve_mode', 'auto_resolve_error'] as const;

interface ReceiptSource {
  alert_id?: string;
  alert_title?: string;
  severity?: string;
  source_type?: string;
  f0rtika?: Partial<Record<'achilles_test_uuid' | (typeof RECEIPT_FIELDS)[number], string | null>>;
}

/** Real and dry-run receipts, newest first. */
async function receiptList(req: Request) {
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 100);
  const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0);
  const es = esClientOrNull();
  const alerts = tenantAlerts();
  if (!es || !alerts) return { items: [], total: 0, limit, offset };
  try {
    const res = await es.search<ReceiptSource>({
      index: CORTEX_INDEX,
      size: limit,
      from: offset,
      query: { bool: {
        filter: alerts,
        should: [{ term: { 'f0rtika.auto_resolved': true } }, { exists: { field: 'f0rtika.auto_resolve_dry_run_at' } }],
        minimum_should_match: 1,
      } },
      sort: [RECEIPT_TIME_SORT],
      _source: ['alert_id', 'alert_title', 'severity', 'source_type', 'f0rtika.achilles_test_uuid', ...RECEIPT_FIELDS.map((f) => `f0rtika.${f}`)],
    });
    const { hits, total } = res.hits;
    const items = hits.map(({ _source: src }) => ({
      alert_id: src?.alert_id ?? '',
      alert_title: src?.alert_title ?? '',
      severity: src?.severity ?? '',
      source_type: src?.source_type ?? null,
      achilles_test_uuid: src?.f0rtika?.achilles_test_uuid ?? null,
      ...Object.fromEntries(RECEIPT_FIELDS.map((f) => [f, src?.f0rtika?.[f] ?? null])),
    }));
    return { items, total: typeof total === 'number' ? total : total?.value ?? items.length, limit, offset };
  } catch (err) {
    const e = err as { statusCode?: number; message?: string };
    // No index yet is an empty list; anything else must not look like "no receipts".
    if (e?.statusCode === 404) return { items: [], total: 0, limit, offset };
    console.warn('[Cortex] auto-resolve receipts query failed:', e?.message ?? String(err));
    throw new AppError(`Could not load auto-resolve receipts: ${e?.message ?? 'Elasticsearch query failed'}`, 502);
  }
}

/** GET /api/integrations/cortex/auto-resolve/status */
router.get('/auto-resolve/status', requirePermission('integrations:read'), asyncHandler(async (_req, res) => {
  const svc = settingsService();
  const { counts, dryRun } = await receiptCounts();
  res.json({
    success: true,
    data: {
      mode: svc.getCortexAutoResolveMode(),
      permission_mode: svc.getCortexPermissionMode(),
      counts,
      dry_run_counts: dryRun,
      lastAutoResolve: cortexSyncService.getSyncStatus().lastSyncResult?.autoResolve ?? null,
    },
  });
}));

/** PUT /api/integrations/cortex/auto-resolve/mode — { mode }; 'enabled' requires Response mode */
router.put('/auto-resolve/mode', requirePermission('integrations:write'), requireDeploymentScopeForEdrWrite, validate(CortexAutoResolveModeSchema), asyncHandler(async (req, res) => {
  const { mode } = req.body as z.infer<typeof CortexAutoResolveModeSchema>;
  try {
    settingsService().setCortexAutoResolveMode(mode);
  } catch (err) {
    throw badRequest(err);
  }
  res.json({ success: true, data: { mode } });
}));

/** GET /api/integrations/cortex/auto-resolve/receipts?limit&offset */
router.get('/auto-resolve/receipts', requirePermission('integrations:read'), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await receiptList(req) });
}));

export default router;
