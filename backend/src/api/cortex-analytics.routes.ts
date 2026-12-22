// Cortex XDR analytics routes — alerts and cross-correlation, mirroring
// /api/analytics/sentinelone/* without its posture routes. Gated behind Clerk
// auth + analytics:dashboards:read, and 400 until Cortex XDR is configured.

import { Router } from 'express';
import { requireClerkAuth, requirePermission } from '../middleware/clerk.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { IntegrationsSettingsService } from '../services/integrations/settings.js';
import { CortexAnalyticsService } from '../services/cortex/analytics.service.js';
import {
  parseAlertSource,
  parseSeverityList,
  parseWindowQuery,
} from '../services/analytics/integration-window.js';
import { defaultCoverageWindow } from '../services/analytics/technique-coverage.js';
import { answerAlertsForTests } from '../services/alerts/alertsForTest.js';

const SOURCE_TYPES = new Set(['agent', 'other']);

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

/** GET /api/analytics/cortex/correlation/scores — Defense Score over time; the ztaScore series is empty (no posture score yet) */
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

export default router;
