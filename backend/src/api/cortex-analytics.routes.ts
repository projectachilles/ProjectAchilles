// Cortex XDR analytics routes — alerts, cross-correlation and posture,
// mirroring /api/analytics/sentinelone/*. Gated behind Clerk auth +
// analytics:dashboards:read, and 400 until Cortex XDR is configured.

import { Router } from 'express';
import { requireClerkAuth, requirePermission } from '../middleware/clerk.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { IntegrationsSettingsService } from '../services/integrations/settings.js';
import { CortexAnalyticsService } from '../services/cortex/analytics.service.js';
import { CortexPostureService } from '../services/cortex/posture.service.js';
import { unreadPartNotes } from '../services/cortex/posture-findings.js';
import { resolveActiveAchillesCert } from '../services/sophos/posture.service.js';
import { SettingsService as AnalyticsSettingsService } from '../services/analytics/settings.js';
import { getSharedEsClient } from '../services/analytics/sharedClient.js';
import {
  parseAlertSource,
  parseSeverityList,
  orgOf,
  parseWindowQuery,
} from '../services/analytics/integration-window.js';
import { defaultCoverageWindow } from '../services/analytics/technique-coverage.js';
import { answerAlertsForTests } from '../services/alerts/alertsForTest.js';

const SOURCE_TYPES = new Set(['agent', 'other']);

/** Posture queries read the local ES snapshot only — never the Cortex API. */
function postureService(): CortexPostureService | null {
  const es = new AnalyticsSettingsService().getSettings();
  const cortex = new IntegrationsSettingsService().getCortexCredentials();
  if (!es.configured || !cortex) return null;
  return new CortexPostureService(getSharedEsClient(es), null, cortex.api_url);
}

const parseDays = (value: unknown): number => Math.min(Math.max(parseInt(String(value ?? '30'), 10) || 30, 1), 365);

const router = Router();

router.use(requireClerkAuth());

const analyticsService = new CortexAnalyticsService();

router.use((_req, _res, next) => {
  if (!new IntegrationsSettingsService().isCortexConfigured()) {
    next(new AppError('Cortex XDR integration is not configured', 400));
    return;
  }
  next();
});

const READ = requirePermission('analytics:dashboards:read');

/** GET /api/analytics/cortex/alerts/summary — Alert counts by severity/status */
router.get('/alerts/summary', READ, asyncHandler(async (req, res) => {
  res.json(await analyticsService.getAlertSummary(parseWindowQuery(req.query)));
}));

/** GET /api/analytics/cortex/alerts — Paginated, filterable alerts list */
router.get('/alerts', READ, asyncHandler(async (req, res) => {
  const data = await analyticsService.getAlerts({
    page: req.query.page ? parseInt(String(req.query.page), 10) : undefined,
    pageSize: req.query.pageSize ? parseInt(String(req.query.pageSize), 10) : undefined,
    status: req.query.status ? String(req.query.status) : undefined,
    search: req.query.search ? String(req.query.search) : undefined,
    techniques: req.query.techniques
      ? String(req.query.techniques).split(',').map((t) => t.trim()).filter(Boolean)
      : undefined,
    sortField: req.query.sortField ? String(req.query.sortField) : undefined,
    sortOrder: req.query.sortOrder === 'asc' ? 'asc' : 'desc',
    source: parseAlertSource(req.query.source),
    severities: parseSeverityList(req.query.severity),
    window: parseWindowQuery(req.query),
    sourceType: SOURCE_TYPES.has(String(req.query.sourceType)) ? String(req.query.sourceType) : undefined,
  });
  res.json(data);
}));

/** GET /api/analytics/cortex/alerts/trend — Alert creation trend */
router.get('/alerts/trend', READ, asyncHandler(async (req, res) => {
  const days = parseInt(String(req.query.days ?? '30'), 10);
  res.json(await analyticsService.getAlertTrend(days, parseWindowQuery(req.query)));
}));

/** GET /api/analytics/cortex/correlation/scores — Defense Score vs Achilles protection score (the ztaScore series) over time */
router.get('/correlation/scores', READ, asyncHandler(async (req, res) => {
  const days = parseInt(String(req.query.days ?? '90'), 10);
  res.json(await analyticsService.getScoreComparison(days));
}));

/** GET /api/analytics/cortex/correlation/techniques — MITRE technique overlap */
router.get('/correlation/techniques', READ, asyncHandler(async (_req, res) => {
  res.json(await analyticsService.getTechniqueOverlap());
}));

/** GET /api/analytics/cortex/correlation/technique-coverage — Evidence-based per-technique coverage */
router.get('/correlation/technique-coverage', READ, asyncHandler(async (req, res) => {
  const window = parseWindowQuery(req.query) ?? defaultCoverageWindow();
  res.json(await analyticsService.getTechniqueCoverage(window));
}));

/** GET /api/analytics/cortex/correlation/detection-rate — Per-technique detection rates */
router.get('/correlation/detection-rate', READ, asyncHandler(async (req, res) => {
  const days = parseInt(String(req.query.days ?? '30'), 10);
  const windowMinutes = parseInt(String(req.query.windowMinutes ?? '60'), 10);
  res.json(await analyticsService.getDetectionRate(days, windowMinutes));
}));

/** GET /api/analytics/cortex/correlation/alerts-for-test — Alerts correlated to a specific test execution */
router.get('/correlation/alerts-for-test', READ, asyncHandler(async (req, res) => {
  const techniques = String(req.query.techniques ?? '');
  const timestamp = String(req.query.timestamp ?? '');
  const windowMinutes = parseInt(String(req.query.windowMinutes ?? '30'), 10);
  const hostname = req.query.hostname ? String(req.query.hostname) : undefined;
  const binaryName = req.query.binaryName ? String(req.query.binaryName) : undefined;
  const bundleName = req.query.bundleName ? String(req.query.bundleName) : undefined;

  if (!techniques || !timestamp) {
    throw new AppError('techniques and timestamp are required', 400);
  }

  res.json(await analyticsService.getAlertsForTest(
    techniques.split(',').map((t) => t.trim()).filter(Boolean),
    timestamp,
    windowMinutes,
    hostname,
    binaryName,
    bundleName,
  ));
}));

/**
 * POST /api/analytics/cortex/correlation/alerts-for-tests — the same lookup
 * for many executions at once (the stages of an Executions row), one msearch
 * per tier. Body: { items: [{ techniques, timestamp, windowMinutes?, hostname?,
 * binaryName?, bundleName? }] } (max 100). Returns { results, errors } in input
 * order: null + its reason for a malformed stage, null alone where a search failed. Read-only, hence the read permission.
 */
router.post('/correlation/alerts-for-tests', READ, asyncHandler(async (req, res) => {
  res.json(await answerAlertsForTests(req.body, (items) => analyticsService.getAlertsForTests(items)));
}));

// ---------------------------------------------------------------------------
// Posture (read from the local snapshot the posture pass writes)
// ---------------------------------------------------------------------------

/** GET /api/analytics/cortex/posture/status — how the last read of each part went (ok, not available, refused, error) */
router.get('/posture/status', READ, asyncHandler(async (_req, res) => {
  const svc = postureService();
  res.json(svc ? await svc.getStatus() : { timestamp: null, parts: null });
}));

/** GET /api/analytics/cortex/posture/endpoint-health?days=30 — latest endpoint counts + trend */
router.get('/posture/endpoint-health', READ, asyncHandler(async (req, res) => {
  const svc = postureService();
  res.json(svc ? await svc.getEndpointHealth(parseDays(req.query.days)) : { latest: null, trend: [] });
}));

/** GET /api/analytics/cortex/posture/protection-score?days=30 — Achilles protection score + trend */
router.get('/posture/protection-score', READ, asyncHandler(async (req, res) => {
  const svc = postureService();
  res.json(svc ? await svc.getProtectionScore(parseDays(req.query.days)) : { latest: null, trend: [] });
}));

/** GET /api/analytics/cortex/posture/profiles — prevention profiles, and how their last read went */
router.get('/posture/profiles', READ, asyncHandler(async (_req, res) => {
  const svc = postureService();
  res.json(svc ? await svc.getProfiles() : { state: 'not_read', items: [] });
}));

/** GET /api/analytics/cortex/posture/exclusion-gaps — rules that blind Cortex XDR to Achilles, and the missed tests they cover */
router.get('/posture/exclusion-gaps', READ, asyncHandler(async (req, res) => {
  const svc = postureService();
  if (!svc) {
    res.json({ critical: [], gaps: [], notes: unreadPartNotes(null) });
    return;
  }
  const indexPattern = new AnalyticsSettingsService().getSettings().indexPattern;
  res.json(await svc.getExclusionGaps(indexPattern, parseWindowQuery(req.query), resolveActiveAchillesCert(), orgOf(req.query)));
}));

export default router;
