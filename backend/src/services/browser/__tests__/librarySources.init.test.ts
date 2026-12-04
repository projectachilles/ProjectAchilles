import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { gitChildEnv } from '../gitSyncService.js';
import { checkRepositoryRoot, clearRepositoryRoots } from '../repositoryRoot.js';
import {
  initLibrarySources,
  sanitizeLibraryGitError,
  type GitRepoConfig,
  type LibraryConfig,
} from '../librarySources.js';
import { normalizeRepo } from '../repoCredentials.js';

// Real git against local bare repositories (file:// URLs). Every GIT_* variable
// of the surrounding process is dropped: the pre-commit hook sets GIT_DIR.
const gitEnv = (): Record<string, string> => ({
  ...gitChildEnv(),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
});
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });

describe('initLibrarySources', () => {
  let root: string;
  let mainBare: string;
  let ownBare: string;

  function makeBare(name: string, uuid: string): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(path.join(work, 'tests_source', 'intel-driven', uuid), { recursive: true });
    fs.writeFileSync(path.join(work, 'tests_source', 'intel-driven', uuid, 'README.md'), name);
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    const bare = path.join(root, `${name}.git`);
    git(root, 'clone', '-q', '--bare', work, bare);
    return bare;
  }

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'libsrc-'));
    mainBare = makeBare('main', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    ownBare = makeBare('own', 'b1b2c3d4-e5f6-7890-abcd-ef1234567891');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  afterEach(() => {
    clearRepositoryRoots();
    vi.restoreAllMocks();
  });

  function repo(name: string, url: string, token?: string): GitRepoConfig {
    return {
      url,
      branch: 'main',
      localPath: path.join(root, `${name}-clone-${Math.random().toString(36).slice(2)}`),
      ...(token ? { credential: { token, username: 'x-access-token' } } : {}),
      key: normalizeRepo(url, 'main'),
    };
  }

  function config(main: GitRepoConfig | null, own: GitRepoConfig | null): LibraryConfig {
    return {
      main,
      own,
      localSourcePath: main ? null : path.join(root, 'local'),
      customFolderPath: path.join(root, 'custom'),
      warnings: [],
    };
  }

  it('orders sources custom, own, upstream', async () => {
    const main = repo('main', `file://${mainBare}`);
    const own = repo('own', `file://${ownBare}`);
    const result = await initLibrarySources(config(main, own));

    expect(result.testSources).toEqual([
      { path: path.join(root, 'custom'), provenance: 'custom' },
      { path: path.join(own.localPath, 'tests_source'), provenance: 'own' },
      { path: path.join(main.localPath, 'tests_source'), provenance: 'upstream' },
    ]);
    expect(result.testsSourcePath).toBe(path.join(main.localPath, 'tests_source'));
    expect(result.mainSync).toBeDefined();
    expect(result.ownSync).toBeDefined();
    expect(fs.existsSync(path.join(own.localPath, 'tests_source', 'intel-driven'))).toBe(true);
  });

  it("registers both clones' tests_source as repository roots", async () => {
    const main = repo('main', `file://${mainBare}`);
    const own = repo('own', `file://${ownBare}`);
    await initLibrarySources(config(main, own));

    expect(checkRepositoryRoot(path.join(main.localPath, 'tests_source')).guarded).toBe(true);
    expect(checkRepositoryRoot(path.join(own.localPath, 'tests_source')).guarded).toBe(true);
  });

  it('a failed own clone still returns the main source', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const main = repo('main', `file://${mainBare}`);
    const own = repo('own', `file://${path.join(root, 'nowhere.git')}`, 'sekret-own-token');
    const result = await initLibrarySources(config(main, own));

    expect(result.ownSync).toBeDefined();
    expect(result.mainSync).toBeDefined();
    expect(result.testSources.map(s => s.provenance)).toEqual(['custom', 'own', 'upstream']);
    expect(result.testSources[1].path).toBe(path.join(own.localPath, 'tests_source'));
    expect(fs.existsSync(path.join(main.localPath, 'tests_source'))).toBe(true);
    const logged = warn.mock.calls.flat().join('\n');
    expect(logged).toContain('own');
    expect(logged).not.toContain('sekret-own-token');
  });

  it('uses the local folder when Git is off', async () => {
    const result = await initLibrarySources(config(null, null));
    expect(result.mainSync).toBeUndefined();
    expect(result.testsSourcePath).toBe(path.join(root, 'local'));
    expect(result.testSources.map(s => s.provenance)).toEqual(['custom', 'upstream']);
  });

  it('sanitizeLibraryGitError redacts the own token', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const own = repo('own', `file://${ownBare}`, 'sekret-own-token');
    await initLibrarySources(config(null, own));

    const out = sanitizeLibraryGitError('fatal: https://x-access-token:sekret-own-token@host/r failed sekret-own-token');
    expect(out).not.toContain('sekret-own-token');
  });

  it('sanitizeLibraryGitError redacts GITHUB_TOKEN', () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_envtoken123');
    expect(sanitizeLibraryGitError('bad ghp_envtoken123 here')).not.toContain('ghp_envtoken123');
    vi.unstubAllEnvs();
  });
});
