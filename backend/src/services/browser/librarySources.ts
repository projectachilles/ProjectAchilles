// The test library settings, read from the environment once.
// Pure: reads only `env` and `defaults`. Must not import testVersions.service.ts.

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
const DEFAULT_USERNAME = 'x-access-token';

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
        credential = { token: env.GITHUB_TOKEN, username: 'x-access-token' };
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
