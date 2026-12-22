import './env.js';
import cluster from 'node:cluster';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { cspDirectives } from './middleware/securityHeaders.js';
import morgan from 'morgan';
import { esTimingMiddleware } from './services/analytics/esTiming.js';
import rateLimit from 'express-rate-limit';
import http from 'http';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { getBuildInfo } from './lib/buildInfo.js';
import { isReleaseCheckEnabled, startReleaseCheck } from './services/about/releaseCheck.js';

import { buildSessionAuth, buildCliAuth, buildCliRoutes } from './middleware/authChain.js';
import { corsOptions } from './middleware/corsOptions.js';
import { getAuthConfig, AuthConfigError, ignoredOidcSettingsWarning, revalidationNotes } from './services/auth/authConfig.js';
import { describeRoleMap } from './services/auth/roleMapping.js';
import type { AuthConfig, OidcConfig } from './services/auth/authConfig.js';
import { findOrgKeyedData, oidcOrgVerdict } from './services/auth/orgKeyedData.js';
import { getDatabase } from './services/agent/database.js';
import { logMissingReferences } from './services/browser/missingTests.js';
import { createAuthRouter, logSafeUrl } from './api/auth.routes.js';
import { getSharedOidcClient } from './services/auth/oidcClient.js';
import { createBrowserRouter, getIndexedUuids } from './api/browser.routes.js';
import analyticsRoutes from './api/analytics.routes.js';
import { createTestsRouter } from './api/tests.routes.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { GitSyncService } from './services/browser/gitSyncService.js';
import { TestIndexer } from './services/browser/testIndexer.js';
import { TestVersionsService, setTestVersionsService, getTestVersionsService } from './services/browser/testVersions.service.js';
import { LibraryVersions, winnerOf } from './services/browser/libraryVersions.js';
import { BuildService } from './services/tests/buildService.js';
import { TestsSettingsService } from './services/tests/settings.js';
import { GitHubMetadataService } from './services/browser/githubMetadataService.js';
import { resolveLibraryConfig, initLibrarySources, librarySourceRoots, registerLibraryRepositoryRoots } from './services/browser/librarySources.js';
import { setGuidanceRoots } from './services/notices/guidanceLookup.js';
import { repoHost } from './services/browser/repoCredentials.js';
import { localTestsSourceWarning } from './services/browser/testsSource.js';
import { createAgentRouter } from './api/agent/index.js';
import usersRoutes from './api/users.routes.js';
import integrationsRoutes, { alertsService } from './api/integrations.routes.js';
import { processSchedules } from './services/agent/schedules.service.js';
import { processAutoRotation } from './services/agent/autoRotation.service.js';
import { pruneHeartbeatHistory, detectOfflineAgents } from './services/agent/heartbeat.service.js';
import { runRetentionTick } from './services/agent/retention.service.js';
import { deleteExpiredSessions } from './services/auth/sessions.js';
import { deleteExpiredBreakGlassTokens } from './services/auth/breakGlass.js';
import { deleteExpiredCliRows } from './services/cliSessions.js';
import { initCatalog } from './services/agent/test-catalog.service.js';
import { startIngestionRetryWorker, stopIngestionRetryWorker } from './services/agent/ingestionWorker.service.js';
import { IntegrationsSettingsService } from './services/integrations/settings.js';
import { defenderSyncService } from './api/integrations.routes.js';
import { prepareConfiguredEdrEs } from './services/edr/es-readiness.js';
import { crowdstrikeSyncService } from './api/integrations.routes.js';
import { runAgentKillReconciliation } from './services/edr/agent-kill-reconcile.service.js';
import { runCompletedStageCleanup } from './services/edr/completedStageCleanup.js';
import { runRunStartBackfill } from './services/agent/runStartBackfill.js';
import { runLaunchBlockReconciliation } from './services/edr/launch-block-reconcile.service.js';
import defenderRoutes from './api/defender.routes.js';
import crowdstrikeRoutes from './api/crowdstrike.routes.js';
import sentinelOneAnalyticsRoutes from './api/sentinelone-analytics.routes.js';
import sentinelOneRoutes, { sentinelOneSyncService } from './api/sentinelone.routes.js';
import sophosAnalyticsRoutes from './api/sophos-analytics.routes.js';
import sophosRoutes, { sophosSyncService } from './api/sophos.routes.js';
import cortexAnalyticsRoutes from './api/cortex-analytics.routes.js';
import cortexRoutes, { cortexSyncService } from './api/cortex.routes.js';
import readingsRoutes from './api/readings.routes.js';
import { reconcileOverrideProjections } from './services/readings/overrideProjection.js';
import { PASS_INTERVAL_MS, runReadingsPass } from './services/readings/pass.js';
import { manualOverridesAvailable } from './services/readings/config.js';
import riskAcceptanceRoutes from './api/risk-acceptance.routes.js';
import noticesRoutes from './api/notices.routes.js';
import campaignsRoutes from './api/campaigns.routes.js';
import { processNotices } from './services/notices/notices.service.js';
import { processAdvanceDigests } from './services/notices/digest.service.js';
import reportsRoutes from './api/reports.routes.js';
import apiKeysRoutes from './api/api-keys.routes.js';
import consoleIdentityRoutes from './api/consoleIdentity.routes.js';
import aboutRoutes from './api/about.routes.js';
import { acceptApiKey } from './middleware/apiKeyAuth.middleware.js';
import { uiLimiterKey, uiLimiterSkip } from './middleware/rateLimitKeys.js';
import { BACKEND_DATA_DIR } from './lib/dataDir.js';

// Get __dirname equivalent in ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// The sign-in settings, read once. Everything below uses this one value.
function readAuthConfig(): AuthConfig {
  try {
    return getAuthConfig();
  } catch (error) {
    if (!(error instanceof AuthConfigError)) throw error;
    console.error('❌ Sign-in configuration:');
    for (const problem of error.problems) console.error(`   - ${problem}`);
    process.exit(1);
  }
}
const authConfig = readAuthConfig();

// Validate required environment variables
if (authConfig.mode === 'clerk' && (!process.env.CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY)) {
  console.error('❌ CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be set');
  process.exit(1);
}

// Printed once per start: by the lone process, or by the cluster primary.
if (!cluster.isWorker) {
  console.log(authConfig.mode === 'oidc' ? `Sign-in: OIDC (${authConfig.issuer})` : 'Sign-in: Clerk');
  if (authConfig.mode === 'oidc') {
    console.log(`Roles: ${describeRoleMap(authConfig.roleMap)}`);
    console.log(`Revalidation: every ${authConfig.revalidateMinutes} min, ${authConfig.revalidateMinutes} min of grace`);
    for (const note of revalidationNotes(authConfig)) console.warn(`⚠ ${note}`);
  } else {
    const ignored = ignoredOidcSettingsWarning(process.env);
    if (ignored) console.warn(`⚠ ${ignored}`);
  }
}

/**
 * OIDC mode only. Refuses to start when the install already stores data under
 * organization ids that OIDC sign-in would hide (OIDC_ORG_ID unset), or when
 * that cannot be checked. Runs in every process before it serves or forks.
 */
function checkOidcOrganizations(config: OidcConfig): void {
  let verdict: ReturnType<typeof oidcOrgVerdict>;
  try {
    verdict = oidcOrgVerdict(findOrgKeyedData(getDatabase()), config.orgId);
  } catch (error) {
    console.error(`❌ Organization check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (verdict.refuse) {
    console.error(`❌ ${verdict.refuse}`);
    process.exit(1);
  }
  // Cluster workers make the same check; only the first process says it.
  if (verdict.warn && !cluster.isWorker) console.warn(`⚠ ${verdict.warn}`);
}

const app = express();
const PORT = process.env.PORT || 3000;

// Trust proxy hops: configure per deployment topology (default 1 for PaaS)
app.set('trust proxy', parseInt(process.env.TRUST_PROXY_HOPS || '1', 10));

// ============ MIDDLEWARE ============

// Security headers with Content Security Policy (the directives, by sign-in
// mode, are in middleware/securityHeaders.ts)
app.use(helmet({
  contentSecurityPolicy: {
    directives: cspDirectives(authConfig.mode),
  },
  crossOriginEmbedderPolicy: false,
}));

// CORS configuration for the sign-in mode: in Clerk mode CORS_ORIGIN with
// credentials (Clerk authentication flows); in OIDC mode the public address,
// no credentials, and the CSRF header allowed. See corsOptions.
app.use(cors(corsOptions(authConfig)));

// Request logging
// The URL token is the default one (originalUrl, else url) less the query of
// the OIDC callback, which holds the authorization code, and the break-glass
// link, which holds its one-time token.
morgan.token('url', (req) => logSafeUrl((req as express.Request).originalUrl || req.url || ''));
app.use(morgan('dev'));

// Elasticsearch time per API request: Server-Timing header + [es-timing] log line.
app.use('/api', esTimingMiddleware());

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Session auth for the sign-in mode. In Clerk mode: Clerk authentication
// (parses JWT, populates req.auth, does NOT reject), then role/org from Clerk
// when the session token lacks the metadata claim (a new Clerk instance has no
// session token customisation). Runs before CLI and API key auth, so the
// claims fallback only ever sees Clerk-verified users. app.use() with no
// handler throws, so an empty chain mounts nothing.
const sessionAuth = await buildSessionAuth(authConfig);
if (sessionAuth.length > 0) app.use(sessionAuth);

// CLI token auth: a limiter for unverified Bearer tokens, then the CLI JWT
// check (in OIDC mode with the re-check of its user). See buildCliAuth.
const cliAuth = buildCliAuth(authConfig);
if (cliAuth.length > 0) app.use(cliAuth);

// Rate-limit pa_-prefixed bearer authentication attempts. The acceptApiKey
// middleware below performs a SHA-256 hash + indexed DB lookup on every
// request bearing such a header; without an explicit limit, an attacker
// could hammer that surface before reaching the global /api limiter (which
// mounts later in the chain). 60 attempts/minute per IP is comfortable for
// a legitimate polling consumer (~1 req/s) while clamping brute-force and
// amplification attempts. Other auth schemes (Clerk session, CLI JWT, no
// auth header) are skipped — only Bearer pa_… traffic is throttled here.
const apiKeyAuthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many API key authentication attempts' },
  skip: (req) => {
    const h = req.headers.authorization;
    return !h || !h.startsWith('Bearer pa_');
  },
});
app.use(apiKeyAuthLimiter);

// API key auth — accepts `Authorization: Bearer pa_…` and synthesises req.auth.
// Runs after the CLI token auth so session and CLI tokens take precedence.
app.use(acceptApiKey());

// Global API rate limiter (dashboard/UI traffic only).
// Keyed on the Clerk user id (see uiLimiterKey), NOT the IP: the dashboard
// polls hard (AgentsPage 15s, TasksPage 10s, NotificationBell, Analytics
// widgets — see cliBearerLimiterSkip), and every analyst at a customer shares
// one NAT egress IP. A per-IP budget would make a handful of analysts
// collectively drain 1000/15min; per-user gives each their own budget.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000,                 // 1000 requests per 15-minute window per user
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: uiLimiterKey,
  message: { success: false, error: 'Too many requests, please try again later' },
  // Agent device endpoints have their own dedicated rate limiters
  skip: uiLimiterSkip,
});
app.use('/api', apiLimiter);

// ============ ASYNC STARTUP ============
function resolveServerLibraryConfig() {
  return resolveLibraryConfig(process.env, {
    mainClonePath: path.join(BACKEND_DATA_DIR, 'f0_library'),
    ownClonePath: path.join(BACKEND_DATA_DIR, 'custom-library'),
    testsSourcePath: path.resolve(__dirname, '../../tests_source'),
    customFolderPath: path.join(os.homedir(), '.projectachilles', 'custom-tests'),
  });
}

async function startServer() {
  if (authConfig.mode === 'oidc') checkOidcOrganizations(authConfig);

  // ============ TEST LIBRARY (main + own repository + custom folder) ============
  const libraryConfig = resolveServerLibraryConfig();
  for (const warning of libraryConfig.warnings) console.warn(`⚠ ${warning}`);

  const library = await initLibrarySources(libraryConfig);
  // The Finished email reads remediation advice from these folders, by path.
  setGuidanceRoots(librarySourceRoots(libraryConfig));
  const gitSyncService = library.mainSync;
  const { testSources, testsSourcePath } = library;
  if (!libraryConfig.main && libraryConfig.localSourcePath) {
    const sourceWarning = localTestsSourceWarning(libraryConfig.localSourcePath);
    if (sourceWarning) console.warn(sourceWarning);
  }

  // ============ TEST CATALOG ============
  initCatalog(testSources);

  // ============ GITHUB METADATA SERVICE ============
  let githubMetadata: GitHubMetadataService | undefined;
  // Only a credentialed https github.com repository: a token is never sent elsewhere.
  const mainRepo = libraryConfig.main;
  if (mainRepo?.credential && mainRepo.url.startsWith('https:') && repoHost(mainRepo.url) === 'github.com') {
    try {
      githubMetadata = new GitHubMetadataService({
        repoUrl: mainRepo.url,
        branch: mainRepo.branch,
        githubToken: mainRepo.credential.token,
      });
      console.log('✓ GitHub metadata service initialized');
    } catch (error) {
      console.warn('⚠ GitHub metadata service unavailable:', error instanceof Error ? error.message : error);
    }
  }

  // Dates for the own repository's tests: only on github.com over https with a token.
  // Elsewhere the clone is shallow, so `git log` cannot supply them.
  let ownGithubMetadata: GitHubMetadataService | undefined;
  const ownRepo = libraryConfig.own;
  if (ownRepo?.credential && repoHost(ownRepo.url) === 'github.com' && ownRepo.url.startsWith('https:')) {
    try {
      ownGithubMetadata = new GitHubMetadataService({
        repoUrl: ownRepo.url,
        branch: ownRepo.branch,
        githubToken: ownRepo.credential.token,
      });
      console.log('✓ GitHub metadata service initialized (own repository)');
    } catch (error) {
      console.warn('⚠ GitHub metadata service unavailable (own repository):', error instanceof Error ? error.message : error);
    }
  }

  // ============ AGENT SOURCE GIT SYNC ============
  let agentSourcePath: string;
  // Set only when the source is a git clone, so builds can refresh it first.
  let agentSourceSync: GitSyncService | undefined;

  const agentRepoUrl = process.env.AGENT_REPO_URL;
  if (agentRepoUrl) {
    console.log('');
    console.log('📦 Initializing agent source sync...');

    const agentGitSync = new GitSyncService({
      repoUrl: agentRepoUrl,
      branch: process.env.AGENT_REPO_BRANCH || 'main',
      localPath: process.env.AGENT_LOCAL_PATH || path.join(BACKEND_DATA_DIR, 'agent-source'),
      credential: process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN, username: 'x-access-token' } : undefined,
      sparseCheckoutPaths: ['agent'],
      sourceSubdir: 'agent',
    });

    try {
      await agentGitSync.ensureRepo();
      agentSourcePath = agentGitSync.getSourcePath();
      agentSourceSync = agentGitSync;
      console.log(`✓ Agent source ready at: ${agentSourcePath}`);
    } catch (error) {
      console.warn('⚠ Failed to sync agent source:', error instanceof Error ? error.message : error);
      agentSourcePath = process.env.AGENT_SOURCE_PATH || path.resolve(__dirname, '../../agent');
      console.warn(`  Falling back to: ${agentSourcePath}`);
    }
  } else {
    agentSourcePath = process.env.AGENT_SOURCE_PATH || path.resolve(__dirname, '../../agent');
    console.log(`📁 Using local agent source: ${agentSourcePath}`);
  }

  // ============ ROUTES ============

  // Health check
  app.get('/api/health', (_req, res) => {
    const build = getBuildInfo();
    res.json({
      status: 'ok',
      service: 'ProjectAchilles',
      version: build.version,
      commit: build.commit,
      commit_short: build.commitShort,
      branch: build.branch,
      tag: build.tag,
      timestamp: new Date().toISOString(),
    });
  });

  // Capabilities endpoint — tells frontend what features are available
  app.get('/api/capabilities', (_req, res) => {
    res.json({
      build: true,
      buildUpload: true,
      certGenerate: true,
      certUpload: true,
      gitSync: true,
      agentBuild: true,
      preExecutionNotices: true,
      campaigns: true,
      testVersions: true,
      consoleIdentity: true,
      outcomeBreakdown: true,
      sentinelone: true,
      sophos: true,
      cortex: true,
      alerting: true,
      randomizedOnce: true,
      testFleet: true,
      stageCoverage: true,
      coverageMatrix: true,
      activityStrip: true,
      scoreMovement: true,
      testRunRecency: true,
      taskVerdict: true,
      runReadings: true,
      // Whether a person can change a run's verdict by hand on this install (MANUAL_VERDICT_OVERRIDES).
      manualOverrides: manualOverridesAvailable(),
      about: true,
      platform: 'docker',
    });
  });

  // Per-test version tracking: one versions service per Git repository (the
  // main library and the organization's own), behind one LibraryVersions that
  // is shared with the build service (which stamps each build with the version
  // it was built from). Each lists the tests the console takes from it.
  const versionIndexer = new TestIndexer(testSources);
  const listedUuids = (): string[] => versionIndexer.listLocations().map(t => t.uuid);
  const versionCommon = {
    sourceSubdir: 'tests_source',
    listedUuids,
    // A cluster worker spreads its first timed check over a minute.
    startJitterMs: cluster.isWorker ? 60_000 : undefined,
    // Every embed dependency is left out of a folder's content fingerprint:
    // build-made ones are output, uploaded ones are tracked by the deps hash.
    embedDependencyFiles: (uuid: string) => buildService.embedDependencyNames(uuid),
  };
  const mainVersions = new TestVersionsService({
    ...versionCommon,
    gitSync: gitSyncService,
    repoKey: libraryConfig.main?.key,
    listTests: () => versionIndexer.listLocations().filter(t => t.provenance !== 'own'),
  });
  const ownVersions = library.ownSync && libraryConfig.own
    ? new TestVersionsService({
        ...versionCommon,
        gitSync: library.ownSync,
        gitProvenance: 'own',
        repoKey: libraryConfig.own.key,
        listTests: () => versionIndexer.listLocations().filter(t => t.provenance === 'own'),
        stateFile: path.join(os.homedir(), '.projectachilles', 'test-versions-published-own.json'),
      })
    : undefined;
  const testVersions = new LibraryVersions({
    main: mainVersions,
    own: ownVersions,
    winner: winnerOf(() => versionIndexer.listLocations()),
  });
  const buildService: BuildService = new BuildService(
    new TestsSettingsService(),
    testSources.map(s => s.path),
    testVersions,
  );
  setTestVersionsService(testVersions);
  // Every process that serves HTTP checks the published versions (a cluster
  // worker has the git sync; the primary has none). The jitter and the shared
  // state file keep the workers from all fetching at once.
  testVersions.start();

  // Browser module - with Git sync integration
  const browserRouter = createBrowserRouter({
    testSources,
    testsSourcePath,         // git sync scope (upstream path only)
    gitSync: gitSyncService,
    ownSync: library.ownSync,
    mainRepoKey: libraryConfig.main?.key,
    githubMetadata,
    ownGithubMetadata,
    testVersions,
    buildService,
  });
  app.use('/api/browser', browserRouter);
  logMissingReferences(getDatabase, getIndexedUuids, () => buildService.listBuiltUuids());

  // Analytics module - Settings-based auth (Elasticsearch)
  app.use('/api/analytics', analyticsRoutes);

  // Tests module - Platform, certificate & build settings
  const testsRouter = createTestsRouter({
    testSourcePaths: testSources.map(s => s.path),
    testsSourcePath,
    buildService,
  });
  app.use('/api/tests', testsRouter);

  // Agent module - Achilles Agent management
  // A local or mounted checkout (no AGENT_REPO_URL): builds record its commit
  // from this .git. Docker mounts it at AGENT_SOURCE_GIT_DIR; a plain checkout
  // has it next to agent/.
  const agentSourceGitDir = process.env.AGENT_SOURCE_GIT_DIR || path.resolve(agentSourcePath, '..', '.git');
  app.use('/api/agent', createAgentRouter({ testSources, testsSourcePath, agentSourcePath, agentSourceSync, agentSourceGitDir }));

  // User management - RBAC role assignment (admin-only)
  app.use('/api/users', usersRoutes);

  // SentinelOne integration (settings, background sync, auto-resolve / automatic mitigation)
  app.use('/api/integrations/sentinelone', sentinelOneRoutes);
  // Sophos Central integration (settings, background sync, auto-resolve)
  app.use('/api/integrations/sophos', sophosRoutes);
  // Palo Alto Cortex XDR integration (settings, background sync)
  app.use('/api/integrations/cortex', cortexRoutes);
  // Run readings: the model provider's key and switches (deployment-wide)
  app.use('/api/integrations/run-readings', readingsRoutes);

  // Integrations - external service credentials (Azure, etc.)
  app.use('/api/integrations', integrationsRoutes);

  // Defender analytics - Secure Score, alerts, controls
  app.use('/api/analytics/defender', defenderRoutes);

  // CrowdStrike analytics - ZTA score, alerts
  app.use('/api/analytics/crowdstrike', crowdstrikeRoutes);

  // SentinelOne analytics - alerts, correlation, technique coverage
  app.use('/api/analytics/sentinelone', sentinelOneAnalyticsRoutes);

  // Sophos analytics - alerts, SIEM events, XDR detections, correlation, Health Check posture
  app.use('/api/analytics/sophos', sophosAnalyticsRoutes);

  // Cortex XDR analytics - alerts, correlation, technique coverage
  app.use('/api/analytics/cortex', cortexAnalyticsRoutes);

  // Risk acceptance - formal risk acceptance for security controls
  app.use('/api/risk-acceptances', riskAcceptanceRoutes);

  // Pre-execution notices - settings, status, admin release
  app.use('/api/notices', noticesRoutes);

  // Campaigns - saved test plans, one-click runs, evidence matrix
  app.use('/api/campaigns', campaignsRoutes);

  // Compliance reports (SB-PC-2026-001 etc.) - read-only ES projections
  app.use('/api/reports', reportsRoutes);

  // CLI auth - device flow for headless CLI authentication (see buildCliRoutes)
  app.use('/api/cli/auth', buildCliRoutes(authConfig));

  app.use('/api/api-keys', apiKeysRoutes);

  // Console identity (org code / name / colour); writes are session-only
  app.use('/api/settings/identity', consoleIdentityRoutes);

  // About dialog: running release, its notes, official agent version
  app.use('/api/about', aboutRoutes);

  // Sign-in: which mode the install runs (public, read before sign-in); in
  // OIDC mode also sign-in, the session and sign-out. The client loads the
  // openid-client library on first use, so Clerk mode never loads it. The
  // process's one client: sign-ins and refreshes share its discovery.
  app.use('/api/auth', createAuthRouter(
    authConfig,
    authConfig.mode === 'oidc' ? { client: getSharedOidcClient() } : undefined,
  ));

  // ============ ERROR HANDLING ============
  app.use(notFoundHandler);
  app.use(errorHandler);

  // ============ SERVER ============
  const httpServer = http.createServer(app);

  httpServer.listen(PORT, () => {
    // Daily look at GitHub for newer releases (About dialog). Background only:
    // no request waits on it, and RELEASE_CHECK=off disables it.
    startReleaseCheck();
    console.log(
      isReleaseCheckEnabled()
        ? 'Release check: on (daily, api.github.com)'
        : 'Release check: off (RELEASE_CHECK)',
    );
    console.log('');
    console.log('╔═══════════════════════════════════════════════════════════╗');
    console.log('║   ProjectAchilles Backend Server                          ║');
    console.log('╠═══════════════════════════════════════════════════════════╣');
    console.log(`║   Running on: http://localhost:${PORT}                         ║`);
    console.log('║                                                           ║');
    console.log('║   Routes:                                                 ║');
    console.log('║     /api/browser/*     - Security Test Browser            ║');
    console.log('║     /api/analytics/*   - Test Results Analytics           ║');
    console.log('║     /api/agent/*       - Achilles Agent Management        ║');
    console.log('║                                                           ║');
    if (gitSyncService) {
      const status = gitSyncService.getStatus();
      console.log(`║   Tests: ${status.testCount || 0} tests from ${status.branch} branch             ║`);
    }
    console.log('╚═══════════════════════════════════════════════════════════╝');
    console.log('');

    // Background jobs only run in single-process mode (no clustering) or
    // cluster primary. In cluster mode, workers skip these to avoid duplicates.
    if (!cluster.isWorker) {
      startBackgroundJobs(httpServer);
    } else {
      // Worker: just handle graceful shutdown for HTTP
      const shutdown = () => { testVersions.stop(); httpServer.close(); };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    }
  });
}

/**
 * Start all periodic background jobs. Runs in a single process only:
 * either the lone process (no clustering) or the cluster primary.
 */
function startBackgroundJobs(httpServer?: http.Server) {
  // --- Task scheduler: process due schedules every 60s ---
  processSchedules(); // Startup recovery: catch up on past-due schedules
  const noticeTick = () => {
    processNotices().catch((err: unknown) => console.error('[Notices] Tick failed:', err));
  };
  // The advance digest runs beside the notice pass, never inside or after it:
  // a slow digest send must not delay the pre-execution notice gate.
  const digestTick = () => {
    processAdvanceDigests().catch((err: unknown) => console.error('[Digest] Tick failed:', err));
  };
  noticeTick();
  digestTick();
  const schedulerInterval = setInterval(() => {
    processSchedules();
    noticeTick();
    digestTick();
  }, 60_000);

  // --- Auto key rotation: check every 60s ---
  const autoRotationInterval = setInterval(processAutoRotation, 60_000);

  // --- Heartbeat history pruning: every hour ---
  const heartbeatPruneInterval = setInterval(pruneHeartbeatHistory, 60 * 60 * 1000);

  // --- Retention: compact old task output + prune old agent events, every hour ---
  const retentionInterval = setInterval(() => {
    try {
      runRetentionTick();
    } catch (err) {
      console.error('[retention] Tick failed:', err);
    }
    try {
      deleteExpiredSessions();
    } catch (err) {
      console.error('[sessions] Expired session cleanup failed:', err);
    }
    try {
      deleteExpiredBreakGlassTokens();
    } catch (err) {
      console.error('[break-glass] Expired token cleanup failed:', err);
    }
    try {
      deleteExpiredCliRows();
    } catch (err) {
      console.error('[cli-auth] Expired CLI row cleanup failed:', err);
    }
  }, 60 * 60 * 1000);

  // --- Offline agent detection + agent alerts: every 60s ---
  const offlineDetectionInterval = setInterval(() => {
    detectOfflineAgents();
    alertsService.evaluateAgentAlerts().catch((err: unknown) => {
      console.error('[Agent Alerts] Evaluation failed:', err);
    });
  }, 60_000);

  // --- ES ingestion retry worker: every 5 min ---
  // Drains tasks where the synchronous ingestion attempt in the result
  // route failed. Capped at MAX_INGEST_ATTEMPTS=10 retries per task to
  // avoid burning ES capacity on permanent failures.
  startIngestionRetryWorker();

  // --- EDR Elasticsearch readiness: check the key and create the indices for
  // every configured EDR (env-var credentials never go through Save), so the
  // Settings cards can show a key that can't write. Runs beside the syncs. ---
  prepareConfiguredEdrEs().catch(() => { /* never throws; logs its own warnings */ });

  // --- Defender sync: scores every 6h, alerts every 5min ---
  let defenderScoreInterval: ReturnType<typeof setInterval> | undefined;
  let defenderAlertInterval: ReturnType<typeof setInterval> | undefined;

  // Timers always run and check configuration on each tick, so Defender
  // configured (or repaired) through the UI after boot starts syncing
  // without a restart. Sync methods report failures via getSyncStatus();
  // the catches below only guard against unexpected throws.
  const isDefenderConfigured = () => new IntegrationsSettingsService().isDefenderConfigured();
  const logDefenderError = (step: string) => (err: unknown) => {
    console.warn(`⚠ Defender ${step} failed:`, err instanceof Error ? err.message : err);
  };

  if (isDefenderConfigured()) {
    console.log('🛡  Defender integration configured — starting background sync');
    defenderSyncService.syncAll().catch(logDefenderError('initial sync'));
  }
  defenderScoreInterval = setInterval(() => {
    if (!isDefenderConfigured()) return;
    defenderSyncService.syncSecureScores().catch(logDefenderError('score sync'));
    defenderSyncService.syncControlProfiles().catch(logDefenderError('control sync'));
  }, 6 * 60 * 60 * 1000); // 6 hours
  defenderAlertInterval = setInterval(async () => {
    if (!isDefenderConfigured()) return;
    // Order matters and each step catches its own errors so one failure
    // doesn't silence the others:
    //   1. syncAlerts   — pull fresh alerts from Graph into ES
    //   2. enrichment   — tag freshly-arrived alerts that match Achilles tests
    //                     (without this on the 5-min cadence, correlation
    //                     would only update on boot)
    //   3. agent kills  — turn watchdog-failed runs the EDR killed into
    //                     Protected results (never throws)
    //   3b. launch blocks — turn exit-260 runs a (non-Defender) EDR's alert
    //                     proves it blocked at launch into Protected results;
    //                     links the alerts, so before auto-resolve (never throws)
    //   4. auto-resolve — PATCH correlated alerts to status=resolved
    //                     when the customer has opted in (mode != 'disabled')
    await defenderSyncService.syncAlerts().catch(logDefenderError('alert sync'));
    await defenderSyncService.runEnrichmentPass().catch(logDefenderError('enrichment'));
    await runAgentKillReconciliation();
    await runLaunchBlockReconciliation();
    await defenderSyncService.runAutoResolvePass().catch(logDefenderError('auto-resolve'));
  }, 5 * 60 * 1000); // 5 minutes

  // --- Completed-stage clean-up: clear stored prevention flags on exit-101 results ---
  // Vendor-independent: runs whether or not any EDR is configured (it only
  // needs Analytics/Elasticsearch, which runCompletedStageCleanup checks).
  void runCompletedStageCleanup();
  const completedStageCleanupInterval: ReturnType<typeof setInterval> = setInterval(() => {
    void runCompletedStageCleanup();
  }, 5 * 60 * 1000); // 5 minutes

  // --- Run-start backfill: one pass at start-up, no interval ---
  void runRunStartBackfill();

  // --- CrowdStrike sync: ZTA scores every 6h, alerts every 5min ---
  let crowdstrikeZtaInterval: ReturnType<typeof setInterval> | undefined;
  let crowdstrikeAlertInterval: ReturnType<typeof setInterval> | undefined;

  // Same always-on timer pattern as Defender: ticks check configuration so
  // CrowdStrike configured (or repaired) through the UI after boot starts
  // syncing without a restart.
  const isCrowdStrikeConfigured = () => new IntegrationsSettingsService().isCrowdStrikeConfigured();
  const logCrowdStrikeError = (step: string) => (err: unknown) => {
    console.warn(`⚠ CrowdStrike ${step} failed:`, err instanceof Error ? err.message : err);
  };

  if (isCrowdStrikeConfigured()) {
    console.log('🛡  CrowdStrike integration configured — starting background sync');
    crowdstrikeSyncService.syncAll().catch(logCrowdStrikeError('initial sync'));
  }
  crowdstrikeZtaInterval = setInterval(() => {
    if (!isCrowdStrikeConfigured()) return;
    crowdstrikeSyncService.syncZtaScores().catch(logCrowdStrikeError('ZTA score sync'));
  }, 6 * 60 * 60 * 1000); // 6 hours
  crowdstrikeAlertInterval = setInterval(async () => {
    if (!isCrowdStrikeConfigured()) return;
    // Order matters and each step catches its own errors so one failure
    // doesn't silence the others:
    //   1. syncAlerts   — pull fresh alerts from Falcon into ES
    //   2. enrichment   — tag freshly-arrived alerts that match Achilles tests
    //   3. agent kills  — turn watchdog-failed runs the EDR killed into
    //                     Protected results (never throws)
    //   3b. launch blocks — turn exit-260 runs a (non-Defender) EDR's alert
    //                     proves it blocked at launch into Protected results;
    //                     links the alerts, so before auto-resolve (never throws)
    //   4. auto-resolve — PATCH correlated alerts to status=closed
    //                     when the customer has opted in (mode != 'disabled')
    await crowdstrikeSyncService.syncAlerts().catch(logCrowdStrikeError('alert sync'));
    await crowdstrikeSyncService.runEnrichmentPass().catch(logCrowdStrikeError('enrichment'));
    await runAgentKillReconciliation();
    await runLaunchBlockReconciliation();
    await crowdstrikeSyncService.runAutoResolvePass().catch(logCrowdStrikeError('auto-resolve'));
  }, 5 * 60 * 1000); // 5 minutes

  // EDR integrations are deployment-wide; sections saved under an org never
  // synced. Say so once instead of leaving them silently dormant.
  try {
    for (const { orgId, integrations } of new IntegrationsSettingsService().listDormantOrgEdrSections()) {
      console.warn(`⚠ ${integrations.join(', ')} settings saved for org ${orgId} are not used: EDR integrations are deployment-wide. Re-enter them in Settings → Integrations.`);
    }
  } catch (err) {
    console.warn('⚠ Could not check for org-scoped EDR settings:', err instanceof Error ? err.message : err);
  }

  // --- SentinelOne sync: poll at the integration's configured interval ---
  // A 1-minute tick checks configuration and whether poll_interval_minutes
  // has elapsed, so settings changed in the UI apply without a restart.
  // syncAll() runs the S1 enrichment pass after each poll.
  const logSentinelOneError = (err: unknown) => {
    console.warn('⚠ SentinelOne sync failed:', err instanceof Error ? err.message : err);
  };
  // A throw here would be an uncaught exception inside setInterval.
  const isSentinelOneDue = () => {
    try {
      return sentinelOneSyncService.isDue();
    } catch (err) {
      logSentinelOneError(err);
      return false;
    }
  };
  if (isSentinelOneDue()) {
    console.log('🛡  SentinelOne integration configured — starting background sync');
    sentinelOneSyncService.syncAll().catch(logSentinelOneError);
  }
  const sentinelOneInterval = setInterval(() => {
    if (!isSentinelOneDue()) return;
    sentinelOneSyncService.syncAll().catch(logSentinelOneError);
  }, 60_000);

  // --- Sophos sync: same tick/interval pattern as SentinelOne ---
  const logSophosError = (err: unknown) => {
    console.warn('⚠ Sophos sync failed:', err instanceof Error ? err.message : err);
  };
  const isSophosDue = () => {
    try {
      return sophosSyncService.isDue();
    } catch (err) {
      logSophosError(err);
      return false;
    }
  };
  if (isSophosDue()) {
    console.log('🛡  Sophos integration configured — starting background sync');
    sophosSyncService.syncAll().catch(logSophosError);
  }
  const sophosInterval = setInterval(() => {
    if (!isSophosDue()) return;
    sophosSyncService.syncAll().catch(logSophosError);
  }, 60_000);

  // --- Cortex XDR sync: same tick/interval pattern as SentinelOne ---
  const logCortexError = (err: unknown) => {
    console.warn('⚠ Cortex XDR sync failed:', err instanceof Error ? err.message : err);
  };
  const isCortexDue = () => {
    try {
      return cortexSyncService.isDue();
    } catch (err) {
      logCortexError(err);
      return false;
    }
  };
  if (isCortexDue()) {
    console.log('🛡  Cortex XDR integration configured — starting background sync');
    cortexSyncService.syncAll().catch(logCortexError);
  }
  const cortexInterval = setInterval(() => {
    if (!isCortexDue()) return;
    cortexSyncService.syncAll().catch(logCortexError);
  }, 60_000);

  // --- Run readings: a model's reading of finished attack-test runs ---
  // Off unless switched on in Settings (or RUN_READINGS_ENABLED=true): the pass
  // returns at once then, and loads no provider SDK. It never throws.
  // Beside it, whether readings are on or off: a confirmed override's standing
  // on its run's result documents (a failed write finished, a revocation taken
  // off). With confirming off and no override it asks Elasticsearch nothing.
  const readingsInterval = setInterval(() => {
    void runReadingsPass();
    void reconcileOverrideProjections();
  }, PASS_INTERVAL_MS);

  const shutdown = () => {
    clearInterval(schedulerInterval);
    clearInterval(readingsInterval);
    getTestVersionsService()?.stop();
    clearInterval(sentinelOneInterval);
    clearInterval(sophosInterval);
    clearInterval(cortexInterval);
    clearInterval(autoRotationInterval);
    clearInterval(heartbeatPruneInterval);
    clearInterval(retentionInterval);
    clearInterval(offlineDetectionInterval);
    stopIngestionRetryWorker();
    if (defenderScoreInterval) clearInterval(defenderScoreInterval);
    if (defenderAlertInterval) clearInterval(defenderAlertInterval);
    clearInterval(completedStageCleanupInterval);
    if (crowdstrikeZtaInterval) clearInterval(crowdstrikeZtaInterval);
    if (crowdstrikeAlertInterval) clearInterval(crowdstrikeAlertInterval);
    if (httpServer) httpServer.close();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// ============ CLUSTER MODE ============
// CLUSTER_WORKERS env var controls parallelism:
//   unset / 0 / 1 → single-process (current behavior, backward-compatible)
//   2-8           → cluster mode (primary manages workers + background jobs)
const CLUSTER_WORKERS = Math.max(0, parseInt(process.env.CLUSTER_WORKERS || '0', 10) || 0);

if (cluster.isPrimary && CLUSTER_WORKERS > 1) {
  if (authConfig.mode === 'oidc') checkOidcOrganizations(authConfig);
  console.log(`[cluster] Primary ${process.pid} forking ${CLUSTER_WORKERS} workers`);
  for (let i = 0; i < CLUSTER_WORKERS; i++) {
    cluster.fork();
  }

  cluster.on('exit', (worker, code, signal) => {
    if (!worker.exitedAfterDisconnect) {
      console.warn(`[cluster] Worker ${worker.process.pid} died (${signal || code}), restarting`);
      cluster.fork();
    }
  });

  // The primary has no test catalog; the Finished email finds guidance by path.
  // Nothing is cloned here, and the config warnings are printed by the workers.
  const primaryLibraryConfig = resolveServerLibraryConfig();
  registerLibraryRepositoryRoots(primaryLibraryConfig);
  setGuidanceRoots(librarySourceRoots(primaryLibraryConfig));

  // Background jobs run in primary only — no HTTP server here
  startBackgroundJobs();

} else {
  // Single-process mode OR cluster worker: run Express
  startServer().catch(error => {
    console.error('❌ Failed to start server:', error);
    process.exit(1);
  });
}

export default app;
