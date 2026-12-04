// Synced and published versions of the security tests, and the published
// check. The check fetches the remote branch and reads its tree: it never
// pulls, resets or cleans, so the working tree (and custom tests in it) stays
// as it is.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TestVersionIdentity } from '../../types/testVersion.js';
import type { TestSourceProvenance } from '../../types/test.js';
import type { VersionsService } from './libraryVersions.js';
import { sanitizeLibraryGitError, DEFAULT_TESTS_REPO_URL } from './librarySources.js';
import { normalizeRepo } from './repoCredentials.js';
import type { GitSyncService } from './gitSyncService.js';
import {
  FINGERPRINT_RULE_VERSION,
  identitiesFromTree,
  identityFromDisk,
  isBuildInput,
  sharedInputPrefixes,
  TreeTooLargeError,
} from './versionIdentity.js';
import type { TestLocation } from './versionIdentity.js';

export interface PublishedState {
  checkedAt: string | null;
  commit: string | null;
  commitDate: string | null;
  error: string | null;
  errorAt: string | null;
  byTest: Map<string, TestVersionIdentity>;
  newTests: number;
}

export interface TestVersionsOptions {
  gitSync?: GitSyncService;
  /** Folder of the test library inside the repository, e.g. 'tests_source' */
  sourceSubdir: string;
  listTests: () => Array<{ uuid: string; dir: string; provenance: TestSourceProvenance }>;
  /** Uploaded embed dependencies of a test (relative to its folder): not source. */
  embedDependencyFiles?: (uuid: string) => string[];
  /** Where the published state is shared between processes (default: the settings directory). */
  stateFile?: string;
  /** The first timed check runs at 2 min plus a random delay below this (spreads cluster workers). */
  startJitterMs?: number;
  /** Provenance of the tests inside this service's clone whose version comes from git (default 'upstream'). */
  gitProvenance?: TestSourceProvenance;
  /** Identity of the repository (`normalizeRepo(url, branch)`): a state file recorded for another one is ignored. */
  repoKey?: string;
  /**
   * Every test the console lists, from any source (default: the tests this
   * service lists). A published test is new only when it is in none of them:
   * with an own repository each service lists only its own tests.
   */
  listedUuids?: () => Iterable<string>;
}

export class CheckBusyError extends Error {
  constructor(message = 'A sync or a version check is already running') {
    super(message);
    this.name = 'CheckBusyError';
  }
}

const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FIRST_CHECK_MS = 2 * 60_000;
const DISK_CACHE_MS = 30_000;
/**
 * How long a read of the library HEAD commit is reused by synced() (a listing
 * reads it on every request). current(), the source of a build's version
 * stamp, is excluded: it always reads HEAD live, because a sync landing during
 * a build must change the identity and void the stamp.
 */
const HEAD_CACHE_MS = 5000;
const MIN_TIMED_GAP_MS = 10 * 60_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;

/** The timed and after-refresh checks are on unless TESTS_UPDATE_CHECK=off. */
function timedCheckEnabled(): boolean {
  return process.env.TESTS_UPDATE_CHECK !== 'off';
}

/**
 * What a failed check stores and shows: a short category, never git's own
 * text (it names the repository URL and local paths, and the versions route
 * is readable by every library reader).
 */
export function checkErrorCategory(message: string, fallback = 'The update check failed'): string {
  if (/\b40[13]\b|authentication|could not read (username|password)|invalid (username|credentials)|bad credentials|terminal prompts disabled|permission denied \(publickey/i.test(message)) {
    return 'The test repository rejected the credentials';
  }
  if (/could not resolve|name resolution|timed out|timeout|failed to connect|couldn't connect|connection (refused|reset|closed)|network is unreachable|no route to host|remote end hung up|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(message)) {
    return 'Could not reach the test repository';
  }
  if (/repository not found|repository '[^']*' not found|remote branch \S+ not found|couldn't find remote ref/i.test(message)) {
    return 'The test repository or branch was not found';
  }
  return fallback;
}

/** The fallback category of a failed clone or pull (a sync, not an update check). */
export const SYNC_FAILED_ERROR = 'The sync failed';

/** What a check stores when the published tree is over the size limits (TreeTooLargeError). */
export const TREE_TOO_LARGE_ERROR = 'The test repository is too large to check for updates';

function emptyState(): PublishedState {
  return {
    checkedAt: null, commit: null, commitDate: null,
    error: null, errorAt: null, byTest: new Map(), newTests: 0,
  };
}

function matchesPrefix(p: string, prefix: string): boolean {
  return prefix.endsWith('/') ? p.startsWith(prefix) : p === prefix;
}

/**
 * The shared state file. `fingerprintRule` is the FINGERPRINT_RULE_VERSION the
 * stored fingerprints were made under: a state without it, or with another
 * number, is no published result (its fingerprints would all differ from the
 * synced ones and read as updates).
 */
type StoredState = Omit<PublishedState, 'byTest'> & {
  byTest: Record<string, TestVersionIdentity>;
  fingerprintRule: number;
  /** The repository the state was recorded for; absent in files written before repositories were keyed. */
  repoKey?: string;
};

interface SyncedSnapshot {
  identities: Map<string, TestVersionIdentity>;
  commit: { hash: string; date: string } | null;
}

export class TestVersionsService implements VersionsService {
  readonly gitEnabled: boolean;
  private readonly gitSync?: GitSyncService;
  private readonly sourceSubdir: string;
  private readonly listTests: TestVersionsOptions['listTests'];
  private readonly embedDependencyFiles: (uuid: string) => string[];

  private headCache: { at: number; commit: { hash: string; date: string } } | null = null;
  private gitCache: { commit: { hash: string; date: string }; ids: Map<string, TestVersionIdentity> } | null = null;
  /** The last read of the git tests at HEAD failed (syncedError); its sanitized detail, logged once. */
  private syncedFailure: string | null = null;
  private diskCache: { at: number; ids: Map<string, TestVersionIdentity> } | null = null;
  /** Folder tests whose identity could not be read (uuid -> error class), so each failure is logged once. */
  private readonly diskFailures = new Map<string, string>();
  private readonly stateFile: string;
  private loadedMtimeMs = -1;
  private readonly startJitterMs: number;
  private readonly gitProvenance: TestSourceProvenance;
  private readonly repoKey?: string;
  private readonly listedUuids: () => Iterable<string>;
  private rerunWanted = false;
  /** recordPublishedFromLocal() ran during a check: read the local ref again once it ends. */
  private localRecordWanted = false;
  private state: PublishedState = emptyState();
  private checking = false;
  private firstTimer: NodeJS.Timeout | undefined;
  private interval: NodeJS.Timeout | undefined;

  constructor(opts: TestVersionsOptions) {
    this.gitSync = opts.gitSync;
    this.gitEnabled = opts.gitSync !== undefined;
    this.sourceSubdir = opts.sourceSubdir;
    this.listTests = opts.listTests;
    this.embedDependencyFiles = opts.embedDependencyFiles ?? (() => []);
    this.startJitterMs = opts.startJitterMs ?? 0;
    this.gitProvenance = opts.gitProvenance ?? 'upstream';
    this.repoKey = opts.repoKey;
    this.listedUuids = opts.listedUuids ?? (() => this.listTests().map(t => t.uuid));
    this.stateFile = opts.stateFile
      ?? path.join(os.homedir(), '.projectachilles', 'test-versions-published.json');
  }

  /** Repo-relative path ('/' separators) of a test folder, or null when it is not in the repository's library. */
  private repoRelPath(dir: string): string | null {
    if (!this.gitSync) return null;
    const rel = path.relative(this.gitSync.getRepoPath(), dir);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const posix = rel.split(path.sep).join('/');
    return posix.startsWith(`${this.sourceSubdir}/`) ? posix : null;
  }

  private diskIdentity(uuid: string, dir: string, provenance: TestSourceProvenance): TestVersionIdentity {
    return { ...identityFromDisk(dir, uuid, this.embedDependencyFiles(uuid)), provenance };
  }

  /** Where a test is in the repository when its version comes from git; null when it comes from its folder. */
  private gitRelPath(t: { dir: string; provenance: TestSourceProvenance }): string | null {
    return t.provenance === this.gitProvenance ? this.repoRelPath(t.dir) : null;
  }

  /**
   * Git tests at HEAD, cached by the HEAD hash so another process's sync is
   * noticed. `error` is set when HEAD can't be read: those tests then have no
   * identity at all (never one from their folder, which would compare as a
   * different version).
   */
  private async gitIdentities(
    tests: ReturnType<TestVersionsOptions['listTests']>,
    fresh = false,
  ): Promise<{ ids: Map<string, TestVersionIdentity>; commit: { hash: string; date: string } | null; error?: unknown }> {
    const none = { ids: new Map<string, TestVersionIdentity>(), commit: null };
    if (!this.gitSync) return none;
    const gitTests: TestLocation[] = [];
    for (const t of tests) {
      const relPath = this.gitRelPath(t);
      if (relPath) gitTests.push({ uuid: t.uuid, relPath });
    }
    if (gitTests.length === 0) {
      this.syncedFailure = null;
      return none;
    }
    try {
      const commit = await this.headCommit(this.gitSync, fresh);
      if (!(this.gitCache && this.gitCache.commit.hash === commit.hash)) {
        const entries = await this.gitSync.listTree('HEAD');
        this.gitCache = { commit, ids: identitiesFromTree(entries, gitTests, commit, { provenance: this.gitProvenance }) };
      }
      this.syncedFailure = null;
      return this.gitCache;
    } catch (error) {
      const detail = sanitizeLibraryGitError(error instanceof Error ? error.message : String(error));
      // Every request reads this: log a failure once, not on every request.
      if (detail !== this.syncedFailure) {
        console.warn('Could not read the synced test library at HEAD: %s', detail);
      }
      this.syncedFailure = detail;
      return { ...none, error };
    }
  }

  /**
   * HEAD's commit, reused for HEAD_CACHE_MS; a failed read is never cached.
   * `fresh` reads live and never uses the cache, but refreshes it.
   */
  private async headCommit(git: GitSyncService, fresh: boolean): Promise<{ hash: string; date: string }> {
    const now = Date.now();
    if (!fresh && this.headCache && now - this.headCache.at < HEAD_CACHE_MS) return this.headCache.commit;
    const commit = await git.commitInfo('HEAD');
    this.headCache = { at: now, commit };
    return commit;
  }

  /**
   * Why the last read of the synced library failed, for the page:
   * 'The test library could not be read' while git can't read the HEAD tree
   * or commit of the git tests (they then have no identity and show "Unknown
   * build"); null once a read succeeds, and always without git.
   */
  syncedError(): string | null {
    return this.syncedFailure === null ? null : 'The test library could not be read';
  }

  private async loadSynced(): Promise<SyncedSnapshot> {
    const tests = this.listTests();
    const { ids: gitIds, commit } = await this.gitIdentities(tests);
    const now = Date.now();
    if (!this.diskCache || now - this.diskCache.at >= DISK_CACHE_MS) {
      this.diskCache = { at: now, ids: new Map() };
    }
    const identities = new Map<string, TestVersionIdentity>();
    for (const t of tests) {
      if (this.gitRelPath(t) !== null) {
        // A git test: its tree identity or none (status: unknown build).
        const fromGit = gitIds.get(t.uuid);
        if (fromGit) identities.set(t.uuid, fromGit);
        continue;
      }
      let id = this.diskCache.ids.get(t.uuid);
      if (!id) {
        try {
          id = this.diskIdentity(t.uuid, t.dir, t.provenance);
        } catch (err) {
          // Left out (its results read "version unknown"); the other tests are still returned.
          const reason = err instanceof Error ? err.name : 'error';
          if (this.diskFailures.get(t.uuid) !== reason) {
            console.warn('Could not read the version of test %s (%s)', t.uuid, reason);
            this.diskFailures.set(t.uuid, reason);
          }
          continue;
        }
        this.diskFailures.delete(t.uuid);
        this.diskCache.ids.set(t.uuid, id);
      }
      identities.set(t.uuid, id);
    }
    return { identities, commit };
  }

  /**
   * Version of every test as it is synced: git tests at HEAD (none when HEAD
   * can't be read), the others from their folders (a folder that can't be
   * read is left out, logged once).
   */
  async synced(): Promise<Map<string, TestVersionIdentity>> {
    return (await this.loadSynced()).identities;
  }

  /** The commit the working copy is at, or null without git. */
  async syncedCommit(): Promise<{ hash: string; date: string } | null> {
    if (!this.gitSync) return null;
    const { commit } = await this.loadSynced();
    if (commit) return commit;
    try {
      return await this.gitSync.commitInfo('HEAD');
    } catch {
      return null;
    }
  }

  /** The last check's result; reloaded from the shared file when another process wrote a newer one. */
  published(): PublishedState {
    if (!this.gitEnabled) return this.state;
    try {
      const mtime = fs.statSync(this.stateFile).mtimeMs;
      if (mtime !== this.loadedMtimeMs) {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<StoredState>;
        // Made under another fingerprint rule (or before rules were numbered):
        // no published result until the next check.
        this.state = raw.fingerprintRule !== FINGERPRINT_RULE_VERSION || !this.storedForThisRepo(raw.repoKey) ? emptyState() : {
          checkedAt: raw.checkedAt ?? null,
          commit: raw.commit ?? null,
          commitDate: raw.commitDate ?? null,
          error: raw.error ?? null,
          errorAt: raw.errorAt ?? null,
          byTest: new Map(Object.entries(raw.byTest ?? {})),
          newTests: raw.newTests ?? 0,
        };
        this.loadedMtimeMs = mtime;
      }
    } catch {
      // Missing or unparseable: keep what is in memory.
    }
    return this.state;
  }

  /** This service's one repository, as the main one. */
  publishedBySource(): Array<{ kind: 'main' | 'own'; state: PublishedState }> {
    return [{ kind: 'main', state: this.published() }];
  }

  publishedSourceOf(_uuid: string): 'main' | 'own' {
    return 'main';
  }

  /**
   * A state recorded for another repository is no published result. Without a
   * key (no repoKey option) nothing is checked; a file with no key predates
   * keyed states and belongs to the default library only.
   */
  private storedForThisRepo(stored: string | undefined): boolean {
    if (this.repoKey === undefined) return true;
    if (stored === undefined) return this.repoKey === normalizeRepo(DEFAULT_TESTS_REPO_URL, 'main');
    return stored === this.repoKey;
  }

  private persist(): void {
    try {
      const stored: StoredState = {
        ...this.state,
        byTest: Object.fromEntries(this.state.byTest),
        fingerprintRule: FINGERPRINT_RULE_VERSION,
        ...(this.repoKey !== undefined ? { repoKey: this.repoKey } : {}),
      };
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
      this.loadedMtimeMs = fs.statSync(this.stateFile).mtimeMs;
    } catch {
      // Not persisted: this process still has the result.
    }
  }

  /**
   * The version a build of `uuid` starts from. A folder test: its folder now
   * (that test only). A git test: its tree identity at HEAD (cached) and
   * whether its build inputs differ from HEAD; null when the test is not in
   * the HEAD tree, and a rejection when HEAD can't be read.
   */
  async current(uuid: string): Promise<{ identity: TestVersionIdentity; modified: boolean } | null> {
    const tests = this.listTests();
    const test = tests.find(t => t.uuid === uuid);
    if (!test) return null;
    const relPath = this.gitRelPath(test);
    if (!relPath || !this.gitSync) {
      // From the folder: the identity already is the current state.
      return { identity: this.diskIdentity(uuid, test.dir, test.provenance), modified: false };
    }
    const { ids, error } = await this.gitIdentities(tests, true);
    if (error !== undefined) throw error;
    const identity = ids.get(uuid);
    if (!identity) return null;
    const shared = sharedInputPrefixes(relPath);
    const changed = await this.gitSync.modifiedTrackedPaths([relPath, ...shared]);
    const dirPrefix = `${relPath}/`;
    const modified = changed.some(p =>
      p.startsWith(dirPrefix) ? isBuildInput(p.slice(dirPrefix.length)) : shared.some(s => matchesPrefix(p, s)),
    );
    return { identity, modified };
  }

  /** Test folders in a published tree: <sourceSubdir>/<uuid> or <sourceSubdir>/<category>/<uuid>. */
  private publishedLocations(entries: Array<{ type: string; path: string }>): TestLocation[] {
    const prefix = `${this.sourceSubdir}/`;
    const out: TestLocation[] = [];
    for (const e of entries) {
      if (e.type !== 'tree' || !e.path.startsWith(prefix)) continue;
      const parts = e.path.slice(prefix.length).split('/');
      const last = parts[parts.length - 1];
      if ((parts.length === 1 || parts.length === 2) && UUID_PATTERN.test(last)) {
        out.push({ uuid: last, relPath: e.path });
      }
    }
    return out;
  }

  /** Read the published version from the fetched ref `ref`; the state as a successful check leaves it. */
  private async readPublished(gitSync: GitSyncService, ref: string): Promise<void> {
    const [entries, commit] = await Promise.all([
      gitSync.listTree(ref),
      gitSync.commitInfo(ref),
    ]);
    const byTest = identitiesFromTree(entries, this.publishedLocations(entries), commit, { provenance: this.gitProvenance });
    const local = new Set(this.listedUuids());
    let newTests = 0;
    for (const uuid of byTest.keys()) if (!local.has(uuid)) newTests++;
    this.state = {
      checkedAt: new Date().toISOString(),
      commit: commit.hash,
      commitDate: commit.date,
      error: null,
      errorAt: null,
      byTest,
      newTests,
    };
  }

  /**
   * Fetch the published branch and compare. Resolves with the (possibly
   * unchanged) state; a git failure is recorded in `error`, not thrown.
   */
  async check(): Promise<PublishedState> {
    if (!this.gitSync) return this.state;
    if (this.checking || this.gitSync.isSyncing()) throw new CheckBusyError();
    this.checking = true;
    const startedAt = Date.now();
    this.published(); // start from the latest shared result
    let keepShared = false;
    try {
      const ref = await this.gitSync.fetchPublished();
      await this.readPublished(this.gitSync, ref);
    } catch (err) {
      const detail = sanitizeLibraryGitError(err instanceof Error ? err.message : String(err));
      console.warn('Published test version check failed: %s', detail);
      // Another process (or a Sync here) may have recorded a good result
      // since this check started: a late failure must not overwrite it.
      const latest = this.published();
      if (latest.checkedAt !== null && Date.parse(latest.checkedAt) > startedAt) {
        keepShared = true;
      } else {
        this.state = {
          ...latest,
          error: err instanceof TreeTooLargeError ? TREE_TOO_LARGE_ERROR : checkErrorCategory(detail),
          errorAt: new Date().toISOString(),
        };
      }
    } finally {
      this.checking = false;
    }
    if (!keepShared) this.persist();
    if (this.localRecordWanted) {
      this.localRecordWanted = false;
      await this.recordPublishedFromLocal().catch((err: unknown) => {
        console.warn('Could not record the synced published version: %s',
          sanitizeLibraryGitError(err instanceof Error ? err.message : String(err)));
      });
    }
    if (this.rerunWanted) {
      this.rerunWanted = false;
      this.check().catch(() => { /* busy: the next timer tick checks again */ });
    }
    return this.state;
  }

  private dropSyncedCaches(): void {
    this.headCache = null;
    this.gitCache = null;
    this.diskCache = null;
  }

  /**
   * After a Sync: record what the sync's own fetch brought (the remote-tracking
   * ref pull() reset to) as the published version, with no network call, so
   * the page never shows the synced commit as older than the published one.
   * Also drops the synced caches. Rejects on a git error.
   */
  async recordPublishedFromLocal(): Promise<void> {
    this.dropSyncedCaches();
    if (!this.gitSync) return;
    // A running check may have fetched before the sync: read again after it.
    if (this.checking) this.localRecordWanted = true;
    await this.readPublished(this.gitSync, this.gitSync.publishedRef());
    this.persist();
  }

  /**
   * After an index refresh: the synced versions are stale, and the published
   * check may have changed. Starts a check unless TESTS_UPDATE_CHECK=off.
   */
  afterSync(): void {
    this.dropSyncedCaches();
    if (!this.gitEnabled || !timedCheckEnabled()) return;
    if (this.checking) {
      // The running check may have fetched before the sync: run once more after it.
      this.rerunWanted = true;
      return;
    }
    this.check().catch(() => { /* busy: the next timer tick checks again */ });
  }

  /** A timer tick: skipped when another process finished a check (ok or failed) in the last 10 minutes. */
  private async timedCheck(): Promise<void> {
    const { checkedAt, errorAt } = this.published();
    const last = Math.max(
      checkedAt ? Date.parse(checkedAt) : 0,
      errorAt ? Date.parse(errorAt) : 0,
    );
    if (Date.now() - last < MIN_TIMED_GAP_MS) return;
    try {
      await this.check();
    } catch {
      // busy: the next tick checks again
    }
  }

  start(): void {
    if (!this.gitEnabled || !timedCheckEnabled()) return;
    this.stop();
    const run = (): void => { void this.timedCheck(); };
    const delay = FIRST_CHECK_MS + (this.startJitterMs > 0 ? Math.floor(Math.random() * this.startJitterMs) : 0);
    this.firstTimer = setTimeout(() => {
      run();
      this.interval = setInterval(run, CHECK_INTERVAL_MS);
      this.interval.unref();
    }, delay);
    this.firstTimer.unref();
  }

  stop(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.interval) clearInterval(this.interval);
    this.firstTimer = undefined;
    this.interval = undefined;
  }
}

let instance: VersionsService | undefined;

export function setTestVersionsService(s: VersionsService | undefined): void {
  instance = s;
}

export function getTestVersionsService(): VersionsService | undefined {
  return instance;
}
