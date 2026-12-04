// API routes for security tests

import { Router, Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { listOrgScope } from '../middleware/orgScope.js';
import { getDatabase } from '../services/agent/database.js';
import { findMissingReferences, logMissingReferences, type MissingReport } from '../services/browser/missingTests.js';
import { requireClerkAuth, requirePermission, hasRequestPermission } from '../middleware/clerk.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { TestIndexer } from '../services/browser/testIndexer.js';
import { CheckBusyError, checkErrorCategory, getTestVersionsService, SYNC_FAILED_ERROR } from '../services/browser/testVersions.service.js';
import type { RepositoryKind, VersionsService } from '../services/browser/libraryVersions.js';
import { deriveStatus, embedsLeftOutFiles } from '../services/browser/testVersionStatus.js';
import type { BuildService } from '../services/tests/buildService.js';
import type {
  TestVersionIdentity, TestVersionRow, TestVersionsResponse, VersionRef,
} from '../types/testVersion.js';
import { FileService } from '../services/browser/fileService.js';
import { GitSyncError, GitSyncService, SyncStatus } from '../services/browser/gitSyncService.js';
import { sanitizeLibraryGitError, DEFAULT_TESTS_REPO_URL } from '../services/browser/librarySources.js';
import { MIN_KIT_VERSION, readKitVersion } from '../services/browser/kitVersion.js';
import { readBuildFailure } from '../services/tests/lastBuildFailure.js';
import { redactRepoUrl, normalizeRepo } from '../services/browser/repoCredentials.js';
import { GitHubMetadataService, parseGitHubRepo } from '../services/browser/githubMetadataService.js';
import { initCatalog } from '../services/agent/test-catalog.service.js';
import { extractOverview } from '../services/browser/overviewExtractor.js';
import type { TestSource, TestOverview, TestMetadata, TestSourceProvenance, LibrarySourceStatus, LibraryReport } from '../types/test.js';

// Get __dirname equivalent in ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Module-level state (initialized by createBrowserRouter)
let testIndexer: TestIndexer | null = null;

/** Uuids of the tests some source lists now (empty before a router exists). */
export function getIndexedUuids(): Set<string> {
  return new Set((testIndexer?.getAllTests() ?? []).map(t => t.uuid));
}
let gitSyncService: GitSyncService | null = null;
let ownSyncService: GitSyncService | null = null;
let githubMetadataService: GitHubMetadataService | null = null;
let ownGithubMetadataService: GitHubMetadataService | null = null;

/**
 * Create and configure the browser router
 * @param options - Configuration options
 * @returns Configured Express router
 */
export function createBrowserRouter(options: {
  testSources: TestSource[];
  testsSourcePath: string;     // scopes git sync operations (upstream path only)
  gitSync?: GitSyncService;
  /** The organization's own repository (synced beside the main library). */
  ownSync?: GitSyncService;
  /** `normalizeRepo(url, branch)` of the main repository (for the f0_library kit exception). */
  mainRepoKey?: string;
  githubMetadata?: GitHubMetadataService;
  /** Modification dates for tests of the own repository (github.com only). */
  ownGithubMetadata?: GitHubMetadataService;
  testVersions?: VersionsService;
  buildService?: BuildService;
}): Router {
  const router = Router();

  // Per-router memo of computed overviews, keyed by uuid + last git change.
  // Capped; cleared on sync/refresh so edited files are re-read.
  const OVERVIEW_MEMO_MAX = 200;
  const overviewMemo = new Map<string, TestOverview>();

  // The versions service of this router (tests pass one), else the process-wide one.
  const versionsService = (): VersionsService | undefined => options.testVersions ?? getTestVersionsService();

  // Protect all browser routes with Clerk authentication + library read permission
  router.use(requireClerkAuth());
  router.use(requirePermission('tests:library:read'));

  // Initialize the test indexer with multi-source support
  testIndexer = new TestIndexer(options.testSources);
  gitSyncService = options.gitSync || null;
  ownSyncService = options.ownSync || null;
  githubMetadataService = options.githubMetadata || null;
  ownGithubMetadataService = options.ownGithubMetadata || null;

  // Each metadata service reads dates for the tests of its own repository only.
  const fetchGithubMetadata = (all: TestMetadata[], clear: boolean, label: string): void => {
    const run = (service: GitHubMetadataService | null, tests: TestMetadata[]): void => {
      if (!service || tests.length === 0) return;
      if (clear) service.clearCache();
      service.fetchAllModificationDates(tests).catch(err => {
        console.warn(`⚠ ${label} GitHub metadata fetch failed:`, err instanceof Error ? err.message : err);
      });
    };
    run(githubMetadataService, all.filter(t => t.source !== 'own'));
    run(ownGithubMetadataService, all.filter(t => t.source === 'own'));
  };

  // Initial scan on startup (if tests directory exists)
  console.log(`Scanning tests from ${options.testSources.length} source(s)`);
  try {
    testIndexer.scanAllTests();
    console.log('✓ Tests scanned successfully');

    // Trigger background GitHub metadata fetch
    fetchGithubMetadata(testIndexer.getAllTests(), false, 'Background');
  } catch (error) {
    console.warn('⚠ Tests directory not found - browser module will have no tests available');
    console.warn('  Tests will be available after sync completes');
  }

  // ============ SYNC ENDPOINTS ============

  /**
   * The fixed category of a failed sync, from git's text (credentials
   * redacted first). Never git's text itself: the answer goes to every
   * library reader.
   */
  const syncErrorCategory = (detail: string): string =>
    checkErrorCategory(sanitizeLibraryGitError(detail), SYNC_FAILED_ERROR);

  /** The text to categorise for a caught sync error: GitSyncService's detail, else its message. */
  const caughtDetail = (error: unknown): string =>
    error instanceof GitSyncError ? error.detail : error instanceof Error ? error.message : '';

  /**
   * Per source: the folder (when configured), the own repository, the main
   * library. `failed` holds the repositories whose sync just failed, with the
   * caught error's text.
   */
  const describeSources = (failed: Map<GitSyncService, string> = new Map()): LibrarySourceStatus[] => {
    const all = testIndexer?.getAllTests() ?? [];
    const countOf = (provenance: TestSourceProvenance): number => all.filter(t => (t.source ?? 'upstream') === provenance).length;
    const sources: LibrarySourceStatus[] = [];
    if (options.testSources.some(s => s.provenance === 'custom')) {
      sources.push({
        kind: 'folder', provenance: 'custom', url: null, branch: null, commitHash: null,
        lastSyncTime: null, status: 'synced', error: null, testCount: countOf('custom'),
      });
    }
    const repo = (kind: 'own' | 'main', provenance: TestSourceProvenance, service: GitSyncService | null): void => {
      if (!service) return;
      const st = service.getStatus();
      const isError = st.status === 'error' || failed.has(service);
      const detail = failed.get(service) ?? service.getLastErrorDetail?.() ?? st.error ?? '';
      sources.push({
        kind, provenance,
        url: redactRepoUrl(service.getRepoUrl()),
        branch: st.branch ?? null,
        commitHash: st.commitHash ?? null,
        lastSyncTime: st.lastSyncTime ?? null,
        status: isError ? 'error' : st.status,
        error: isError ? syncErrorCategory(detail) : null,
        testCount: countOf(provenance),
      });
    };
    repo('own', 'own', ownSyncService);
    repo('main', 'upstream', gitSyncService);
    return sources;
  };

  /**
   * GET /api/browser/library
   * What the console shows an author about their library: sources (with kit
   * version and layout findings), tests that override others, per-test problems.
   */
  router.get('/library', asyncHandler(async (req: Request, res: Response) => {
    const indexer = testIndexer;
    const findings = indexer?.getFindings() ?? { layout: [], tests: new Map() };
    const listed = indexer?.getAllTests() ?? [];
    const byUuid = new Map(listed.map(t => [t.uuid, t]));
    const canSeeMessage = hasRequestPermission(req, 'tests:builds:create');
    const byNameThenUuid = (a: { name: string; uuid: string }, b: { name: string; uuid: string }): number =>
      a.name.localeCompare(b.name) || a.uuid.localeCompare(b.uuid);

    // Until f0_library carries KIT_VERSION it is not called outdated (Plan 2 removes this).
    const defaultMainKey = normalizeRepo(DEFAULT_TESTS_REPO_URL, 'main');
    // With Git off there is no main repository: the local copy is not called the organization's.
    const mainIsOwn = options.mainRepoKey !== undefined && options.mainRepoKey !== defaultMainKey;
    const repoRoot = (kind: string): string | null =>
      kind === 'own' ? ownSyncService?.getRepoPath() ?? null
        : kind === 'main' ? gitSyncService?.getRepoPath() ?? null : null;

    const sources: LibraryReport['sources'] = describeSources().map(s => {
      const root = repoRoot(s.kind);
      const kitVersion = root ? readKitVersion(root) : null;
      const exempt = s.kind === 'folder' || (s.kind === 'main' && options.mainRepoKey === defaultMainKey);
      return {
        ...s,
        kitVersion,
        kitOutdated: exempt ? false : kitVersion === null || kitVersion < MIN_KIT_VERSION,
        layout: findings.layout
          .filter(f => f.provenance === s.provenance)
          .map(({ code, path: p }) => ({ code, path: p })),
      };
    });

    const overrides: LibraryReport['overrides'] = indexer
      ? indexer.getOverrides().flatMap(o => {
          const t = byUuid.get(o.uuid);
          return t ? [{ uuid: o.uuid, name: t.name, winner: o.winner, hidden: o.hidden }] : [];
        }).sort(byNameThenUuid)
      : [];

    const problems: LibraryReport['problems'] = [];
    for (const t of listed) {
      const warnings = findings.tests.get(t.uuid) ?? [];
      const failure = readBuildFailure(t.uuid);
      if (warnings.length === 0 && !failure) continue;
      problems.push({
        uuid: t.uuid,
        name: t.name,
        source: t.source ?? 'upstream',
        warnings: [...warnings],
        buildFailure: failure
          ? (canSeeMessage ? { failedAt: failure.failedAt, message: failure.message } : { failedAt: failure.failedAt })
          : null,
      });
    }
    problems.sort(byNameThenUuid);

    const report: LibraryReport = { minKitVersion: MIN_KIT_VERSION, mainIsOwn, sources, overrides, problems };
    res.json({ success: true, data: report });
  }));

  /**
   * GET /api/browser/library/missing
   * Schedules, campaigns and build folders that refer to tests no source lists.
   * Reports only: nothing is paused, deleted or changed.
   */
  router.get('/library/missing', asyncHandler(async (req: Request, res: Response) => {
    const orgId = listOrgScope(req);
    const canBuilds = hasRequestPermission(req, 'tests:builds:read');
    const full = findMissingReferences(
      getDatabase(), getIndexedUuids(), canBuilds ? options.buildService?.listBuiltUuids() ?? [] : [], orgId,
    );
    const report: MissingReport = {
      schedules: hasRequestPermission(req, 'endpoints:schedules:read') ? full.schedules : [],
      campaigns: hasRequestPermission(req, 'endpoints:tasks:read') ? full.campaigns : [],
      builds: canBuilds ? full.builds : [],
    };
    res.json({ success: true, data: report });
  }));

  /**
   * POST /api/browser/tests/sync
   * Sync every configured repository (main library, then own repository)
   */
  router.post('/tests/sync', requirePermission('tests:sync:execute'), asyncHandler(async (_req: Request, res: Response) => {
    const repos = [gitSyncService, ownSyncService].filter((s): s is GitSyncService => s !== null);
    if (repos.length === 0) {
      throw new AppError('Git sync is not configured', 503);
    }

    if (repos.some(s => s.isSyncing())) {
      throw new AppError('Sync already in progress', 409);
    }

    console.log('Manual sync triggered...');
    overviewMemo.clear();

    // One failing repository does not stop the other.
    const failed = new Map<GitSyncService, string>();
    const errors: string[] = [];
    for (const repo of repos) {
      try {
        await repo.sync();
      } catch (error) {
        failed.set(repo, caughtDetail(error));
        errors.push(error instanceof Error ? error.message : 'Unknown sync error');
      }
    }

    if (failed.size === repos.length) {
      const errorMessage = sanitizeLibraryGitError(errors[0]);
      console.error('Sync failed:', errorMessage);
      throw new AppError(`Sync failed: ${errorMessage}`, 500);
    }
    for (const message of errors) console.error('Sync failed:', sanitizeLibraryGitError(message));

    // Re-scan tests after sync
    const tests = testIndexer?.refresh() || [];
    overviewMemo.clear();

    // The pull just fetched the published branch: record it as the
    // published version before answering, so the page never compares the
    // new synced commit with an older published one. Only for the
    // repositories that synced: a failed one's local ref was not fetched.
    const succeeded = new Set<RepositoryKind>();
    if (gitSyncService && !failed.has(gitSyncService)) succeeded.add('main');
    if (ownSyncService && !failed.has(ownSyncService)) succeeded.add('own');
    try {
      await versionsService()?.recordPublishedFromLocal(succeeded);
    } catch (err) {
      console.warn('Could not record the published test versions after the sync: %s',
        sanitizeLibraryGitError(err instanceof Error ? err.message : String(err)));
    }

    logMissingReferences(getDatabase, getIndexedUuids, () => options.buildService?.listBuiltUuids() ?? []);

    // Reload agent test catalog so new tests are available for enrichment
    initCatalog(options.testSources);

    // Re-fetch GitHub metadata in background
    fetchGithubMetadata(tests, true, 'Post-sync');

    // Top-level fields describe the main library (older clients)
    const main = gitSyncService ?? ownSyncService!;
    res.json({
      success: true,
      message: failed.size ? 'Sync completed with errors' : 'Sync completed successfully',
      syncStatus: main.getStatus(),
      sources: describeSources(failed),
      testCount: tests.length,
    });
  }));

  /**
   * GET /api/browser/tests/sync/status
   * Get current sync status
   */
  router.get('/tests/sync/status', asyncHandler(async (_req: Request, res: Response) => {
    const status: SyncStatus = gitSyncService?.getStatus() || {
      lastSyncTime: null,
      commitHash: null,
      branch: 'main',
      status: 'never_synced',
      error: 'Git sync not configured',
    };

    // Add test count from indexer
    status.testCount = testIndexer?.getAllTests().length || 0;

    res.json({
      success: true,
      syncStatus: status,
      sources: describeSources(),
    });
  }));

  // ============ TEST VERSION ENDPOINTS ============
  // Registered before /tests/:uuid, which would otherwise take these paths.

  const versionRef = (id: TestVersionIdentity | undefined): VersionRef | null =>
    id ? { commit: id.commit, commitDate: id.commit_date, fingerprint: id.fingerprint } : null;

  /** https://github.com/<owner>/<repo> for a github.com remote; never carries credentials. */
  const repoWebUrl = (sync: GitSyncService | null | undefined): string | null => {
    const remote = sync?.getRepoUrl();
    if (!remote || !/^(?:https?:\/\/[^/@]*@?|ssh:\/\/git@|git@)github\.com[/:]/i.test(remote)) return null;
    const parsed = parseGitHubRepo(remote);
    return parsed ? `https://github.com/${parsed.owner}/${parsed.repo}` : null;
  };

  async function buildVersionsResponse(
    versions: VersionsService,
    builds: BuildService,
  ): Promise<TestVersionsResponse> {
    const published = versions.published();
    let synced = new Map<string, TestVersionIdentity>();
    let syncError: string | null = null;
    try {
      synced = await versions.synced();
    } catch (err) {
      // A git problem must not turn into a 500: answer with what can be built.
      // The detail (paths, repository URL) goes to the log, not to readers.
      console.warn('Could not read the synced test versions: %s',
        sanitizeLibraryGitError(err instanceof Error ? err.message : String(err)));
      syncError = 'The test library could not be read';
    }
    const commit = await versions.syncedCommit().catch(() => null);
    const publishedKnown = published.checkedAt !== null;
    // A test is judged by the check of the repository its published version
    // comes from: an own test never reads as checked because the main one was.
    const checkedBySource = new Map(
      versions.publishedBySource().map(s => [s.kind, s.state.checkedAt !== null] as const),
    );
    // An own repository's test links to its own repository, not the library's.
    const ownWebUrl = options.ownSync ? repoWebUrl(options.ownSync) : null;

    const rows: Record<string, TestVersionRow> = {};
    let updatesAvailable = 0;
    let rebuildsNeeded = 0;
    for (const t of testIndexer?.getAllTests() ?? []) {
      const sync = synced.get(t.uuid);
      const source = t.source ?? sync?.provenance;
      const custom = source === 'custom';
      const ownLink = source === 'own' ? { repoWebUrl: ownWebUrl } : {};
      let row: TestVersionRow;
      try {
        const hasGit = versions.gitEnabled && !custom && !!sync && sync.commit !== null;
        const rowKnown = checkedBySource.get(versions.publishedSourceOf(t.uuid)) ?? publishedKnown;
        const pub = hasGit && rowKnown ? (published.byTest.get(t.uuid) ?? sync) : undefined;
        const info = builds.getBuildInfo(t.uuid);
        const derived = deriveStatus({
          build: { exists: info.exists, source: info.source, version: info.version },
          synced: sync,
          published: hasGit && rowKnown ? published.byTest.get(t.uuid) : undefined,
          publishedKnown: rowKnown,
          hasGit,
          currentDepsHash: info.exists ? builds.currentDepsHash(t.uuid) : null,
          // Embeds that build_all.sh makes are left out of a folder test's
          // fingerprint, so a file the author put in such a folder is only
          // seen here. Sound because those outputs only change when a build
          // runs, and a build rewrites the stamp. Not for git tests: their
          // authored content is already in the tree fingerprint, and Sync's
          // `git clean` can remove untracked build outputs, which would show a
          // false "Rebuild needed" after every Sync.
          currentOutputsHash: info.exists && !hasGit ? builds.currentOutputsHash(t.uuid) : undefined,
        });
        const stamp = info.version && !info.version.modified && !embedsLeftOutFiles(info.version) ? info.version : undefined;
        row = {
          status: derived.status,
          ...(derived.reason ? { reason: derived.reason } : {}),
          ...(derived.updateNote ? { updateNote: true } : {}),
          custom,
          published: versionRef(pub),
          synced: versionRef(sync),
          built: info.exists && info.builtAt
            ? {
                commit: stamp?.commit ?? null,
                commitDate: stamp?.commit_date ?? null,
                fingerprint: stamp?.fingerprint ?? null,
                builtAt: info.builtAt,
                signed: info.signed === true,
              }
            : null,
          ...ownLink,
        };
      } catch (err) {
        // One test that can't be read must not take down every other row.
        console.warn('Could not compute the version of test %s: %s', t.uuid, err instanceof Error ? err.message : String(err));
        row = { status: 'unknown_build', custom, published: null, synced: null, built: null, ...ownLink };
      }
      rows[t.uuid] = row;
      if (row.status === 'update_available' || (row.status === 'not_built' && row.updateNote)) updatesAvailable++;
      if (row.status === 'rebuild_needed') rebuildsNeeded++;
    }

    return {
      library: {
        gitEnabled: versions.gitEnabled,
        checkEnabled: versions.gitEnabled && process.env.TESTS_UPDATE_CHECK !== 'off',
        repoWebUrl: repoWebUrl(options.gitSync),
        syncedCommit: commit?.hash ?? null,
        syncedCommitDate: commit?.date ?? null,
        publishedCommit: published.commit,
        publishedCommitDate: published.commitDate,
        checkedAt: published.checkedAt,
        // The library not being readable is the more serious error: every git
        // test is then "Unknown build". It wins over a failed published check.
        checkError: syncError ?? versions.syncedError() ?? published.error,
        updatesAvailable,
        rebuildsNeeded,
        newTests: published.newTests,
      },
      tests: rows,
    };
  }

  const versionServices = (): { versions: VersionsService; builds: BuildService } => {
    if (!options.testVersions || !options.buildService) {
      throw new AppError('Test versions are not available', 503);
    }
    return { versions: options.testVersions, builds: options.buildService };
  };

  /**
   * GET /api/browser/tests/versions
   * Published / synced / built version of every test. Never runs a remote check.
   */
  router.get('/tests/versions', asyncHandler(async (_req: Request, res: Response) => {
    const { versions, builds } = versionServices();
    res.json({ success: true, data: await buildVersionsResponse(versions, builds) });
  }));

  /**
   * POST /api/browser/tests/updates/check
   * Check the published versions now; same payload as the read route.
   */
  router.post('/tests/updates/check', requirePermission('tests:sync:execute'), asyncHandler(async (_req: Request, res: Response) => {
    const { versions, builds } = versionServices();
    try {
      await versions.check();
    } catch (err) {
      if (err instanceof CheckBusyError) throw new AppError(err.message, 409);
      throw err;
    }
    res.json({ success: true, data: await buildVersionsResponse(versions, builds) });
  }));

  // ============ TEST ENDPOINTS ============

  /**
   * GET /api/browser/tests
   * Get all tests with optional filtering
   */
  router.get('/tests', asyncHandler(async (req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const { search, technique, category, severity } = req.query;

    let tests = testIndexer.getAllTests();

    // Apply filters
    if (search && typeof search === 'string') {
      tests = testIndexer.searchTests(search);
    } else if (technique && typeof technique === 'string') {
      tests = testIndexer.filterByTechnique(technique);
    } else if (category && typeof category === 'string') {
      tests = testIndexer.filterByCategory(category);
    } else if (severity && typeof severity === 'string') {
      tests = testIndexer.filterBySeverity(severity);
    }

    // Return simplified test list (without full file details)
    const testList = tests.map(test => {
      const gitInfo = (test.source === 'own' ? ownGithubMetadataService : githubMetadataService)?.getCommitInfo(test.uuid);
      return {
        uuid: test.uuid,
        name: test.name,
        category: test.category,
        subcategory: test.subcategory,
        severity: test.severity,
        techniques: test.techniques,
        tactics: test.tactics,
        target: test.target,
        complexity: test.complexity,
        threatActor: test.threatActor,
        author: test.author,
        version: test.version,
        tags: test.tags,
        createdDate: test.createdDate,
        score: test.score,
        isMultiStage: test.isMultiStage,
        stageCount: test.stages.length,
        description: test.description,
        hasAttackFlow: test.hasAttackFlow,
        hasKillChain: test.hasKillChain,
        hasReadme: test.hasReadme,
        hasInfoCard: test.hasInfoCard,
        hasSafetyDoc: test.hasSafetyDoc,
        hasDetectionFiles: test.hasDetectionFiles,
        hasDefenseGuidance: test.hasDefenseGuidance,
        integrations: test.integrations,
        source: test.source,
        lastModifiedDate: gitInfo?.lastModifiedDate,
        lastCommitMessage: gitInfo?.lastCommitMessage,
      };
    });

    res.json({
      success: true,
      count: testList.length,
      tests: testList,
    });
  }));

  /**
   * GET /api/browser/tests/categories
   * Get all unique categories
   */
  router.get('/tests/categories', asyncHandler(async (_req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const categories = testIndexer.getCategories();

    res.json({
      success: true,
      categories,
    });
  }));

  /**
   * GET /api/browser/tests/:uuid
   * Get detailed information about a specific test
   */
  router.get('/tests/:uuid', asyncHandler(async (req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const { uuid } = req.params;

    // Validate UUID format to prevent path traversal
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uuid)) {
      throw new AppError('Invalid UUID format', 400);
    }

    const test = testIndexer.getTest(uuid);

    if (!test) {
      throw new AppError('Test not found', 404);
    }

    // Merge GitHub metadata if available
    const gitInfo = (test.source === 'own' ? ownGithubMetadataService : githubMetadataService)?.getCommitInfo(uuid);
    const enrichedTest = gitInfo
      ? { ...test, lastModifiedDate: gitInfo.lastModifiedDate, lastCommitMessage: gitInfo.lastCommitMessage }
      : test;

    const memoKey = `${uuid}|${enrichedTest.lastModifiedDate ?? ''}`;
    let overview = overviewMemo.get(memoKey);
    if (!overview) {
      const sourceRoots = testIndexer.getSourceRoots();
      overview = extractOverview(
        test.files,
        (f) => FileService.readFileContent(f.path, sourceRoots).content,
        uuid,
      );
      if (overviewMemo.size >= OVERVIEW_MEMO_MAX) {
        const oldest = overviewMemo.keys().next().value;
        if (oldest !== undefined) overviewMemo.delete(oldest);
      }
      overviewMemo.set(memoKey, overview);
    }

    res.json({
      success: true,
      test: { ...enrichedTest, overview },
    });
  }));

  /**
   * GET /api/browser/tests/:uuid/description
   * Get test description (standalone) or validator description (bundle control).
   * Query param ?validator=<name> for bundle control lookups.
   */
  router.get('/tests/:uuid/description', asyncHandler(async (req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const { uuid } = req.params;
    const validator = req.query.validator as string | undefined;

    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uuid)) {
      throw new AppError('Invalid UUID format', 400);
    }

    const test = testIndexer.getTest(uuid);
    if (!test) {
      res.json({ success: true, data: { description: null } });
      return;
    }

    let description: string | null = null;
    if (validator) {
      description = test.validatorDescriptions?.[validator] ?? null;
    } else {
      description = test.description ?? null;
    }

    res.json({ success: true, data: { description, hasInfoCard: test.hasInfoCard, hasReadme: test.hasReadme } });
  }));

  /**
   * GET /api/browser/tests/:uuid/files
   * Get list of files in a test directory
   */
  router.get('/tests/:uuid/files', asyncHandler(async (req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const { uuid } = req.params;

    // Validate UUID format to prevent path traversal
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uuid)) {
      throw new AppError('Invalid UUID format', 400);
    }

    const test = testIndexer.getTest(uuid);

    if (!test) {
      throw new AppError('Test not found', 404);
    }

    res.json({
      success: true,
      files: test.files,
    });
  }));

  /**
   * GET /api/browser/tests/:uuid/file/:filename
   * Get content of a specific file
   */
  router.get('/tests/:uuid/file/:filename', asyncHandler(async (req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const { uuid, filename } = req.params;

    // Validate UUID format to prevent path traversal
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uuid)) {
      throw new AppError('Invalid UUID format', 400);
    }

    const decodedFilename = decodeURIComponent(filename);

    // Prevent path traversal - filename must not contain path separators or parent directory references
    if (decodedFilename.includes('/') || decodedFilename.includes('\\') || decodedFilename.includes('..')) {
      throw new AppError('Invalid filename', 400);
    }

    const test = testIndexer.getTest(uuid);

    if (!test) {
      throw new AppError('Test not found', 404);
    }

    // Find the file in the test's file list
    const file = test.files.find(f => f.name === decodedFilename);

    if (!file) {
      throw new AppError('File not found', 404);
    }

    // Confine the read to the indexed test library roots before hitting fs.*
    // (CodeQL js/path-injection sanitiser barrier — see FileService.safeResolveWithinRoots).
    const safePath = FileService.safeResolveWithinRoots(file.path, testIndexer.getSourceRoots());
    if (!safePath) {
      throw new AppError('Invalid file path', 400);
    }

    const fileContent = FileService.readFileContent(safePath, testIndexer.getSourceRoots());

    res.json({
      success: true,
      file: {
        name: file.name,
        type: fileContent.type,
        content: fileContent.content,
        size: file.size,
      },
    });
  }));

  /**
   * GET /api/browser/tests/:uuid/attack-flow
   * Get attack flow diagram HTML
   */
  router.get('/tests/:uuid/attack-flow', asyncHandler(async (req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const { uuid } = req.params;

    // Validate UUID format to prevent path traversal
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uuid)) {
      throw new AppError('Invalid UUID format', 400);
    }

    const test = testIndexer.getTest(uuid);

    if (!test) {
      throw new AppError('Test not found', 404);
    }

    if (!test.hasAttackFlow || !test.attackFlowPath) {
      throw new AppError('Attack flow diagram not available for this test', 404);
    }

    // Confine the read to the indexed test library roots before hitting fs.*
    const safePath = FileService.safeResolveWithinRoots(test.attackFlowPath, testIndexer.getSourceRoots());
    if (!safePath) {
      throw new AppError('Invalid attack flow path', 400);
    }

    const fileContent = FileService.readFileContent(safePath, testIndexer.getSourceRoots());

    res.json({
      success: true,
      html: fileContent.content,
    });
  }));

  /**
   * GET /api/browser/tests/:uuid/kill-chain
   * Get kill chain diagram HTML
   */
  router.get('/tests/:uuid/kill-chain', asyncHandler(async (req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    const { uuid } = req.params;

    // Validate UUID format to prevent path traversal
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uuid)) {
      throw new AppError('Invalid UUID format', 400);
    }

    const test = testIndexer.getTest(uuid);

    if (!test) {
      throw new AppError('Test not found', 404);
    }

    if (!test.hasKillChain || !test.killChainPath) {
      throw new AppError('Kill chain diagram not available for this test', 404);
    }

    // Confine the read to the indexed test library roots before hitting fs.*
    const safePath = FileService.safeResolveWithinRoots(test.killChainPath, testIndexer.getSourceRoots());
    if (!safePath) {
      throw new AppError('Invalid kill chain path', 400);
    }

    const fileContent = FileService.readFileContent(safePath, testIndexer.getSourceRoots());

    res.json({
      success: true,
      html: fileContent.content,
    });
  }));

  /**
   * POST /api/browser/tests/refresh
   * Refresh test index (rescan tests_source directory)
   */
  router.post('/tests/refresh', requirePermission('tests:sync:execute'), asyncHandler(async (_req: Request, res: Response) => {
    if (!testIndexer) {
      throw new AppError('Test indexer not initialized', 503);
    }

    console.log('Refreshing test index...');
    const tests = testIndexer.refresh();
    overviewMemo.clear();
    versionsService()?.afterSync();

    res.json({
      success: true,
      message: 'Test index refreshed successfully',
      count: tests.length,
    });
  }));

  return router;
}

// Default export for backwards compatibility (creates router with env-based config)
const defaultTestsSourcePath = process.env.TESTS_SOURCE_PATH || path.resolve(__dirname, '../../../tests_source');
const defaultRouter = createBrowserRouter({
  testSources: [{ path: defaultTestsSourcePath, provenance: 'upstream' }],
  testsSourcePath: defaultTestsSourcePath,
});

export default defaultRouter;
