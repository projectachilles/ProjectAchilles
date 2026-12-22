import express from 'express';
import { getBuildInfo } from './lib/buildInfo.js';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { esTimingMiddleware } from './services/analytics/esTiming.js';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import path from 'path';

import { clerkAuth } from './middleware/clerk.middleware.js';
import { hydrateClaimsFromClerk } from './middleware/clerkClaimsFallback.middleware.js';
import { uiLimiterKey } from './middleware/rateLimitKeys.js';
import { createBrowserRouter } from './api/browser.routes.js';
import analyticsRoutes from './api/analytics.routes.js';
import { createTestsRouter } from './api/tests.routes.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { createAgentRouter } from './api/agent/index.js';
import usersRoutes from './api/users.routes.js';
import integrationsRoutes from './api/integrations.routes.js';
import defenderRoutes from './api/defender.routes.js';
import crowdstrikeRoutes from './api/crowdstrike.routes.js';
import riskAcceptanceRoutes from './api/risk-acceptance.routes.js';
import reportsRoutes from './api/reports.routes.js';
import cronRoutes from './api/cron.routes.js';
import { initCatalog } from './services/agent/test-catalog.service.js';

// Load environment variables
dotenv.config();

// Validate required environment variables
if (!process.env.CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
  console.error('CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be set');
  process.exit(1);
}

const app = express();

// Trust proxy (Vercel reverse proxy)
app.set('trust proxy', 1);

// ============ MIDDLEWARE ============

// Security headers — PA-012: unsafe-inline required by Clerk SDK v5 (no nonce support)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:", "blob:"],
      connectSrc: ["'self'", "https://*.clerk.com", "https://*.clerk.accounts.dev"],
      frameSrc: ["'self'", "blob:"],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
      workerSrc: ["'self'", "blob:"],
      upgradeInsecureRequests: [],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// CORS configuration
app.use(cors({
  origin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['Authorization', 'Content-Disposition'],
}));

// Request logging (short format for serverless — less noise)
app.use(morgan('short'));

// Elasticsearch time per API request: Server-Timing header + [es-timing] log line.
app.use('/api', esTimingMiddleware());

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Clerk authentication middleware
app.use(clerkAuth);

// Role/org from Clerk when the session token lacks the metadata claim (a new
// Clerk instance has no session token customisation).
app.use(hydrateClaimsFromClerk());

// Global API rate limiter (dashboard/UI traffic only). Keyed on the Clerk
// user id (uiLimiterKey), NOT the IP: every analyst at a customer shares one
// NAT egress IP, and the dashboard polls hard, so a per-IP budget would make
// a handful of analysts collectively drain 1000/15min. Matches Docker backend.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: uiLimiterKey,
  message: { success: false, error: 'Too many requests, please try again later' },
  skip: (req) => {
    const p = req.originalUrl;
    // Skip for agent device endpoints and cron endpoints
    return (p.startsWith('/api/agent/') && !p.startsWith('/api/agent/admin/'))
      || p.startsWith('/api/cron/');
  },
});
app.use('/api', apiLimiter);

// ============ INITIALIZATION ============

// Tests source path: baked in at build time via vercel-build script
// In Vercel runtime, process.cwd() is /var/task — __dirname is unreliable
// because @vercel/node bundles the source and changes the directory layout.
const testsSourcePath = process.env.TESTS_SOURCE_PATH
  || path.resolve(process.cwd(), 'data/f0_library/tests_source');

// Initialize test catalog (lazy — scans on first request or at module load)
initCatalog(testsSourcePath);

// ============ ROUTES ============

// Health check
app.get('/api/health', (_req, res) => {
  const build = getBuildInfo();
  res.json({
    status: 'ok',
    service: 'ProjectAchilles',
    platform: 'vercel',
    version: build.version,
    commit: build.commit,
    commit_short: build.commitShort,
    branch: build.branch,
    timestamp: new Date().toISOString(),
  });
});

// Capabilities endpoint — tells frontend what features are available
app.get('/api/capabilities', (_req, res) => {
  res.json({
    build: false,
    buildUpload: true,
    certGenerate: true,
    certUpload: true,
    gitSync: false,
    agentBuild: false,
    preExecutionNotices: false,
    campaigns: false,
    testVersions: false,
    consoleIdentity: false,
    outcomeBreakdown: false,
    stageCoverage: false,
    coverageMatrix: false,
    activityStrip: false,
    scoreMovement: false,
    taskVerdict: false,
    runReadings: false,
    sentinelone: false,
    sophos: false,
    cortex: false,
    alerting: false,
    about: false,
    platform: 'vercel',
  });
});

// Cron routes (Vercel Crons — protected by CRON_SECRET)
app.use('/api/cron', cronRoutes);

// Browser module — no git sync, reads from build-time clone
const browserRouter = createBrowserRouter({
  testsSourcePath,
  // No gitSync or githubMetadata in serverless
});
app.use('/api/browser', browserRouter);

// Analytics module
app.use('/api/analytics', analyticsRoutes);

// Tests module — platform, certificate & build settings
const testsRouter = createTestsRouter({ testsSourcePath });
app.use('/api/tests', testsRouter);

// Agent module
app.use('/api/agent', createAgentRouter({ testsSourcePath }));

// User management
app.use('/api/users', usersRoutes);

// Integrations (Azure / Entra ID + Microsoft Defender)
app.use('/api/integrations', integrationsRoutes);

// Defender analytics (Secure Score, alerts, controls, cross-correlation)
app.use('/api/analytics/defender', defenderRoutes);

// CrowdStrike analytics (ZTA score, alerts, cross-correlation)
app.use('/api/analytics/crowdstrike', crowdstrikeRoutes);

// Risk acceptance management
app.use('/api/risk-acceptances', riskAcceptanceRoutes);

// Compliance reports (SB-PC-2026-001 etc.) — read-only ES projections
app.use('/api/reports', reportsRoutes);

// ============ ERROR HANDLING ============
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
