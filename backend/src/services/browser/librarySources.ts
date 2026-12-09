// The test library settings, read from the environment once.
// `resolveLibraryConfig` is pure: it reads only `env` and `defaults`.
// `initLibrarySources` clones. Must not import testVersions.service.ts.

import * as fs from 'fs';
import * as path from 'path';
import { GitSyncService, sanitizeGitError } from './gitSyncService.js';
import { registerRepositoryRoot } from './repositoryRoot.js';
import type { TestSource } from '../../types/test.js';
import { normalizeRepo, repoHost, redactRepoUrl, type RepoCredential } from './repoCredentials.js';

export const DEFAULT_TESTS_REPO_URL = 'https://github.com/ubercylon8/f0_library.git';

export interface GitRepoConfig {
  url: string;
  branch: string;
  localPath: string;
  credential?: RepoCredential;
  /** `normalizeRepo(url, branch)` */
  key: string;
}

export interface LibraryConfig {
  /** null: Git off, tests come from `localSourcePath`. */
  main: GitRepoConfig | null;
  own: GitRepoConfig | null;
  /** TESTS_SOURCE_PATH (or the default) when `main` is null. */
  localSourcePath: string | null;
  customFolderPath: string;
  warnings: string[];
}

export interface LibraryDefaults {
  mainClonePath: string;
  ownClonePath: string;
  testsSourcePath: string;
  customFolderPath: string;
}

function protocolOf(url: string): string | null {
  try {
    return new URL(url).protocol;
  } catch {
    return null;
  }
}

/** Operators set `*_USERNAME` for hosts that want another name (GitLab `oauth2`, Bitbucket `x-token-auth`). */
export const DEFAULT_USERNAME = 'x-access-token';

export function resolveLibraryConfig(env: NodeJS.ProcessEnv, defaults: LibraryDefaults): LibraryConfig {
  const warnings: string[] = [];

  // ---- main library ----
  const mainUrl = env.TESTS_REPO_URL ?? DEFAULT_TESTS_REPO_URL;
  let main: GitRepoConfig | null = null;
  if (mainUrl) {
    const branch = env.TESTS_REPO_BRANCH || 'main';
    let credential: RepoCredential | undefined;
    const explicit = env.TESTS_REPO_TOKEN;
    const label = redactRepoUrl(mainUrl);
    if (explicit) {
      credential = { token: explicit, username: env.TESTS_REPO_USERNAME || DEFAULT_USERNAME };
    } else if (env.GITHUB_TOKEN) {
      if (protocolOf(mainUrl) === 'https:' && repoHost(mainUrl) === 'github.com') {
        credential = { token: env.GITHUB_TOKEN, username: DEFAULT_USERNAME };
      } else {
        warnings.push(
          `GITHUB_TOKEN is set but TESTS_REPO_URL (${label}) is not on github.com over https, so the token is not sent. Set TESTS_REPO_TOKEN to authenticate to that repository.`,
        );
      }
    }
    if (credential && protocolOf(mainUrl) !== 'https:') {
      warnings.push(
        `TESTS_REPO_TOKEN is set but TESTS_REPO_URL (${label}) is not an https:// URL (a token is never sent over http://), so it is not used.`,
      );
      credential = undefined;
    }
    main = {
      url: mainUrl,
      branch,
      localPath: env.TESTS_LOCAL_PATH || defaults.mainClonePath,
      ...(credential ? { credential } : {}),
      key: normalizeRepo(mainUrl, branch),
    };
  }

  // ---- own library ----
  let own: GitRepoConfig | null = null;
  const ownUrl = env.CUSTOM_TESTS_REPO_URL;
  if (ownUrl) {
    const branch = env.CUSTOM_TESTS_REPO_BRANCH || 'main';
    const label = redactRepoUrl(ownUrl);
    const token = env.CUSTOM_TESTS_REPO_TOKEN;
    const key = normalizeRepo(ownUrl, branch);
    if (token && protocolOf(ownUrl) !== 'https:') {
      warnings.push(
        `CUSTOM_TESTS_REPO_URL (${label}) is not an https:// URL and a token is set: a token is never sent over http://, so the own library is not used.`,
      );
    } else if (main && main.key === key) {
      warnings.push(
        `CUSTOM_TESTS_REPO_URL (${label}) is the same repository and branch as TESTS_REPO_URL, so it is ignored.`,
      );
    } else {
      own = {
        url: ownUrl,
        branch,
        localPath: env.CUSTOM_TESTS_REPO_LOCAL_PATH || defaults.ownClonePath,
        ...(token
          ? { credential: { token, username: env.CUSTOM_TESTS_REPO_USERNAME || DEFAULT_USERNAME } }
          : {}),
        key,
      };
    }
  }

  return {
    main,
    own,
    localSourcePath: main ? null : env.TESTS_SOURCE_PATH || defaults.testsSourcePath,
    customFolderPath: env.CUSTOM_TESTS_PATH || defaults.customFolderPath,
    warnings,
  };
}

export interface LibrarySources {
  config: LibraryConfig;
  mainSync?: GitSyncService;
  ownSync?: GitSyncService;
  /** custom first (wins UUID collisions), then own, then upstream */
  testSources: TestSource[];
  /** The main library's source folder (or the local folder when Git is off). */
  testsSourcePath: string;
}

// Credentials of the libraries initLibrarySources set up, for sanitizeLibraryGitError.
let libraryCredentials: RepoCredential[] = [];

/** Redacts every library credential and GITHUB_TOKEN from a Git error message. */
export function sanitizeLibraryGitError(message: string): string {
  return sanitizeGitError(message, ...libraryCredentials, process.env.GITHUB_TOKEN);
}

async function cloneLibrary(repo: GitRepoConfig, label: string): Promise<GitSyncService> {
  const sync = new GitSyncService({
    repoUrl: repo.url,
    branch: repo.branch,
    localPath: repo.localPath,
    credential: repo.credential,
  });
  // `<clone>/tests_source` is repository content, not an operator path: it
  // must stay a real folder inside the clone (checked on every use).
  registerRepositoryRoot(sync.getTestsSourcePath(), sync.getRepoPath());
  console.log(`📦 Initializing ${label} test repository sync (${redactRepoUrl(repo.url)})...`);
  try {
    await sync.ensureRepo();
    console.log(`✓ ${label} test repository ready at: ${sync.getTestsSourcePath()}`);
  } catch (error) {
    const message = sanitizeGitError(error instanceof Error ? error.message : String(error), repo.credential);
    console.warn(`⚠ Failed to sync the ${label} test repository: ${message}`);
    console.warn('  Its tests will be missing until a sync succeeds.');
  }
  return sync;
}

/**
 * The folders tests are read from, in precedence order (custom, own, main or
 * local). Pure: clones nothing. Same paths `initLibrarySources` puts in
 * `testSources` (`GitSyncService.getTestsSourcePath`: the resolved clone
 * folder plus `tests_source`).
 */
export function librarySourceRoots(config: LibraryConfig): string[] {
  const clonedRoot = (repo: GitRepoConfig) => path.join(path.resolve(repo.localPath), 'tests_source');
  const roots = [config.customFolderPath];
  if (config.own) roots.push(clonedRoot(config.own));
  roots.push(config.main ? clonedRoot(config.main) : (config.localSourcePath as string));
  return roots;
}

/**
 * Register each configured repository's `tests_source` as clone content, as
 * `cloneLibrary` does, without cloning or touching the file system. For the
 * cluster primary, which never runs `initLibrarySources` but reads the
 * library folders by path: without it a `tests_source` that is a link out of
 * the clone would count as an operator path.
 */
export function registerLibraryRepositoryRoots(config: LibraryConfig): void {
  for (const repo of [config.own, config.main]) {
    if (!repo) continue;
    const sync = new GitSyncService({ repoUrl: repo.url, branch: repo.branch, localPath: repo.localPath });
    registerRepositoryRoot(sync.getTestsSourcePath(), sync.getRepoPath());
  }
}

/** Clone (or reuse) the configured repositories and list the folders tests are read from. */
export async function initLibrarySources(config: LibraryConfig): Promise<LibrarySources> {
  libraryCredentials = [config.main?.credential, config.own?.credential].filter(
    (c): c is RepoCredential => !!c,
  );

  let mainSync: GitSyncService | undefined;
  let ownSync: GitSyncService | undefined;
  let testsSourcePath: string;

  if (config.main) {
    console.log('');
    mainSync = await cloneLibrary(config.main, 'main');
    testsSourcePath = mainSync.getTestsSourcePath();
  } else {
    testsSourcePath = config.localSourcePath as string;
    console.log(`📁 Using local tests source: ${testsSourcePath}`);
  }

  if (config.own) {
    ownSync = await cloneLibrary(config.own, 'own');
  }

  // Create the custom tests folder on first run (follows the ~/.projectachilles pattern)
  if (!fs.existsSync(config.customFolderPath)) {
    fs.mkdirSync(config.customFolderPath, { recursive: true });
  }

  const testSources: TestSource[] = [{ path: config.customFolderPath, provenance: 'custom' }];
  if (ownSync) testSources.push({ path: ownSync.getTestsSourcePath(), provenance: 'own' });
  testSources.push({ path: testsSourcePath, provenance: 'upstream' });

  return { config, mainSync, ownSync, testSources, testsSourcePath };
}
