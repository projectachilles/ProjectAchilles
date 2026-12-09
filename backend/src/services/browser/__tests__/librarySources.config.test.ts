import { describe, it, expect } from 'vitest';
import path from 'path';
import { resolveLibraryConfig, librarySourceRoots, DEFAULT_TESTS_REPO_URL, type LibraryDefaults } from '../librarySources.js';
import { GitSyncService } from '../gitSyncService.js';

const defaults: LibraryDefaults = {
  mainClonePath: '/d/f0_library',
  ownClonePath: '/d/custom-library',
  testsSourcePath: '/d/tests_source',
  customFolderPath: '/d/custom-tests',
};
const run = (env: NodeJS.ProcessEnv) => resolveLibraryConfig(env, defaults);

describe('resolveLibraryConfig', () => {
  it('defaults to f0_library', () => {
    const c = run({});
    expect(c.main?.url).toBe(DEFAULT_TESTS_REPO_URL);
    expect(c.main?.branch).toBe('main');
    expect(c.main?.localPath).toBe(defaults.mainClonePath);
    expect(c.own).toBeNull();
    expect(c.localSourcePath).toBeNull();
    expect(c.customFolderPath).toBe(defaults.customFolderPath);
    expect(c.warnings).toEqual([]);
  });

  it('empty TESTS_REPO_URL turns Git off', () => {
    const c = run({ TESTS_REPO_URL: '' });
    expect(c.main).toBeNull();
    expect(c.localSourcePath).toBe(defaults.testsSourcePath);
    expect(run({ TESTS_REPO_URL: '', TESTS_SOURCE_PATH: '/x' }).localSourcePath).toBe('/x');
  });

  it('own token and username', () => {
    const c = run({
      TESTS_REPO_URL: 'https://gitlab.example.com/rt/lib.git',
      TESTS_REPO_TOKEN: 'tok_SECRET_main',
      TESTS_REPO_USERNAME: 'oauth2',
    });
    expect(c.main?.credential).toEqual({ token: 'tok_SECRET_main', username: 'oauth2' });
  });

  it('GITHUB_TOKEN only for github.com main', () => {
    expect(run({ GITHUB_TOKEN: 'ghp_SECRET' }).main?.credential).toEqual({ token: 'ghp_SECRET', username: 'x-access-token' });
    const evil = run({ TESTS_REPO_URL: 'https://github.com.evil.example/x', GITHUB_TOKEN: 'ghp_SECRET' });
    expect(evil.main?.credential).toBeUndefined();
    const http = run({ TESTS_REPO_URL: 'http://github.com/x', GITHUB_TOKEN: 'ghp_SECRET' });
    expect(http.main?.credential).toBeUndefined();
  });

  it('username defaults to x-access-token on any host', () => {
    const c = run({
      TESTS_REPO_URL: 'https://gitlab.example.com/rt/lib.git',
      TESTS_REPO_TOKEN: 'tok_SECRET_main',
      CUSTOM_TESTS_REPO_URL: 'https://gitlab.example.com/rt/own.git',
      CUSTOM_TESTS_REPO_TOKEN: 'tok_SECRET_own',
    });
    expect(c.main?.credential?.username).toBe('x-access-token');
    expect(c.own?.credential?.username).toBe('x-access-token');
  });

  it('TESTS_REPO_TOKEN wins over GITHUB_TOKEN', () => {
    const c = run({ TESTS_REPO_TOKEN: 'tok_SECRET_main', GITHUB_TOKEN: 'ghp_SECRET' });
    expect(c.main?.credential?.token).toBe('tok_SECRET_main');
  });

  it('warns when GITHUB_TOKEN would have gone to another host', () => {
    const c = run({ TESTS_REPO_URL: 'https://gitlab.example.com/rt/lib.git', GITHUB_TOKEN: 'ghp_SECRET' });
    expect(c.main?.credential).toBeUndefined();
    expect(c.warnings).toHaveLength(1);
    expect(c.warnings[0]).toContain('TESTS_REPO_TOKEN');
    expect(c.warnings[0]).not.toContain('ghp_SECRET');
  });

  it('never gives GITHUB_TOKEN to the own repository', () => {
    const c = run({ CUSTOM_TESTS_REPO_URL: 'https://github.com/rt/lib', GITHUB_TOKEN: 'ghp_SECRET' });
    expect(c.own).not.toBeNull();
    expect(c.own?.credential).toBeUndefined();
  });

  it('own token, username, branch and clone folder', () => {
    const c = run({
      CUSTOM_TESTS_REPO_URL: 'https://gitlab.example.com/rt/lib.git',
      CUSTOM_TESTS_REPO_TOKEN: 'tok_SECRET_own',
      CUSTOM_TESTS_REPO_USERNAME: 'bot',
      CUSTOM_TESTS_REPO_LOCAL_PATH: '/x/own',
    });
    expect(c.own?.credential).toEqual({ token: 'tok_SECRET_own', username: 'bot' });
    expect(c.own?.localPath).toBe('/x/own');
    expect(c.own?.branch).toBe('main');
    expect(run({ CUSTOM_TESTS_REPO_URL: 'https://h.example/l', CUSTOM_TESTS_REPO_BRANCH: 'dev' }).own?.branch).toBe('dev');
    expect(run({ CUSTOM_TESTS_REPO_URL: 'https://h.example/l' }).own?.localPath).toBe(defaults.ownClonePath);
  });

  it('refuses a token over http', () => {
    const c = run({ CUSTOM_TESTS_REPO_URL: 'http://git.lan/lib', CUSTOM_TESTS_REPO_TOKEN: 'tok_SECRET_own' });
    expect(c.own).toBeNull();
    expect(c.warnings.join('\n')).toContain('http://');
    expect(c.warnings.join('\n')).not.toContain('tok_SECRET_own');
  });

  it('drops a main token over http but keeps the repository', () => {
    const c = run({ TESTS_REPO_URL: 'http://git.lan/lib', TESTS_REPO_TOKEN: 'tok_SECRET_main' });
    expect(c.main).not.toBeNull();
    expect(c.main?.credential).toBeUndefined();
    expect(c.warnings).toHaveLength(1);
    expect(c.warnings[0]).toContain('TESTS_REPO_TOKEN');
    expect(c.warnings[0]).toContain('not used');
    expect(c.warnings[0]).not.toContain('tok_SECRET_main');
  });

  it('ignores an own repository equal to the main one', () => {
    const main = 'https://github.com/rt/lib.git';
    const same = run({ TESTS_REPO_URL: main, CUSTOM_TESTS_REPO_URL: 'HTTPS://GitHub.com/rt/lib/' });
    expect(same.own).toBeNull();
    expect(same.warnings).toHaveLength(1);
    const other = run({ TESTS_REPO_URL: main, CUSTOM_TESTS_REPO_URL: 'https://github.com/rt/lib', CUSTOM_TESTS_REPO_BRANCH: 'dev' });
    expect(other.own).not.toBeNull();
  });

  it('warnings never contain a token', () => {
    const cases: NodeJS.ProcessEnv[] = [
      { TESTS_REPO_URL: 'https://gitlab.example.com/x', GITHUB_TOKEN: 'ghp_SECRET' },
      { CUSTOM_TESTS_REPO_URL: 'http://git.lan/lib', CUSTOM_TESTS_REPO_TOKEN: 'tok_SECRET_own' },
      { TESTS_REPO_URL: 'http://git.lan/lib', TESTS_REPO_TOKEN: 'tok_SECRET_main' },
      { TESTS_REPO_URL: 'https://u:tok_SECRET_main@h.example/l', CUSTOM_TESTS_REPO_URL: 'https://h.example/l/' },
    ];
    for (const env of cases) {
      const text = run(env).warnings.join('\n');
      expect(text).not.toMatch(/tok_SECRET|ghp_SECRET/);
    }
  });
});

describe('librarySourceRoots', () => {
  it('lists custom, own and main in that order, and the local folder when git is off', () => {
    const own = run({ CUSTOM_TESTS_REPO_URL: 'https://example.com/own/lib.git' });
    expect(librarySourceRoots(own)).toEqual([
      defaults.customFolderPath,
      path.join(defaults.ownClonePath, 'tests_source'),
      path.join(defaults.mainClonePath, 'tests_source'),
    ]);
    expect(librarySourceRoots(run({ TESTS_REPO_URL: '' }))).toEqual([
      defaults.customFolderPath,
      defaults.testsSourcePath,
    ]);
  });

  it('agrees with the paths GitSyncService.getTestsSourcePath gives for the same config', () => {
    const c = run({ CUSTOM_TESTS_REPO_URL: 'https://example.com/own/lib.git' });
    const sync = (r: NonNullable<typeof c.main>) =>
      new GitSyncService({ repoUrl: r.url, branch: r.branch, localPath: r.localPath, credential: r.credential });
    expect(librarySourceRoots(c)).toEqual([
      c.customFolderPath,
      sync(c.own!).getTestsSourcePath(),
      sync(c.main!).getTestsSourcePath(),
    ]);
  });
});
