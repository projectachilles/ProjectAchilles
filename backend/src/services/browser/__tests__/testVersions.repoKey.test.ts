import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TestVersionsService } from '../testVersions.service.js';
import type { TestVersionsOptions } from '../testVersions.service.js';
import type { GitSyncService } from '../gitSyncService.js';
import { FINGERPRINT_RULE_VERSION } from '../versionIdentity.js';
import type { TreeEntry } from '../versionIdentity.js';
import { normalizeRepo } from '../repoCredentials.js';
import { DEFAULT_TESTS_REPO_URL } from '../librarySources.js';

const UUID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const COMMIT = { hash: 'c0ffee', date: '2026-11-01T10:00:00+00:00' };
const REMOTE = { hash: 'beef01', date: '2026-11-20T10:00:00+00:00' };

const DEFAULT_KEY = normalizeRepo(DEFAULT_TESTS_REPO_URL, 'main');
const OTHER_KEY = normalizeRepo('https://git.example.invalid/acme/tests.git', 'main');

function treeFor(uuid: string, hash: string): TreeEntry[] {
  const rel = `tests_source/intel-driven/${uuid}`;
  return [
    { type: 'tree', hash: `t-${hash}`, path: rel },
    { type: 'blob', hash, path: `${rel}/${uuid}.go` },
  ];
}

describe('TestVersionsService repository key', () => {
  let tmp: string;
  let repo: string;
  let stateFile: string;
  let fake: Record<string, unknown>;

  function make(extra: Partial<TestVersionsOptions> & { provenance?: 'upstream' | 'own' } = {}): TestVersionsService {
    const { provenance = 'upstream', ...rest } = extra;
    return new TestVersionsService({
      gitSync: fake as unknown as GitSyncService,
      sourceSubdir: 'tests_source',
      listTests: () => [
        { uuid: UUID, dir: path.join(repo, 'tests_source', 'intel-driven', UUID), provenance },
      ],
      stateFile,
      ...rest,
    });
  }

  function writeState(extra: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      checkedAt: '2026-11-22T10:00:00.000Z', commit: 'beef01', commitDate: REMOTE.date,
      error: null, errorAt: null, byTest: {}, newTests: 0,
      fingerprintRule: FINGERPRINT_RULE_VERSION,
      ...extra,
    }));
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-key-'));
    repo = path.join(tmp, 'repo');
    stateFile = path.join(tmp, 'state', 'published.json');
    fs.mkdirSync(path.join(repo, 'tests_source', 'intel-driven', UUID), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests_source', 'intel-driven', UUID, `${UUID}.go`), 'package main\n');
    fake = {
      fetchPublished: vi.fn().mockResolvedValue('origin/main'),
      listTree: vi.fn().mockImplementation(async (ref: string) =>
        treeFor(UUID, ref === 'HEAD' ? 'h1' : 'h2')),
      commitInfo: vi.fn().mockImplementation(async (ref: string) => (ref === 'HEAD' ? COMMIT : REMOTE)),
      modifiedTrackedPaths: vi.fn().mockResolvedValue([]),
      isSyncing: vi.fn().mockReturnValue(false),
      getRepoPath: vi.fn().mockReturnValue(repo),
      publishedRef: vi.fn().mockReturnValue('origin/main'),
    };
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('state recorded for another repository is ignored', () => {
    writeState({ repoKey: OTHER_KEY });
    expect(make({ repoKey: DEFAULT_KEY }).published().checkedAt).toBeNull();
  });

  it('state recorded for this repository is loaded', () => {
    writeState({ repoKey: OTHER_KEY });
    expect(make({ repoKey: OTHER_KEY }).published().checkedAt).toBe('2026-11-22T10:00:00.000Z');
  });

  it('legacy state file is kept for the default repository', () => {
    writeState({});
    expect(make({ repoKey: DEFAULT_KEY }).published().commit).toBe('beef01');
  });

  it('legacy state file is ignored for any other repository', () => {
    writeState({});
    expect(make({ repoKey: OTHER_KEY }).published().checkedAt).toBeNull();
  });

  it('without a repoKey option no key is checked', () => {
    writeState({ repoKey: OTHER_KEY });
    expect(make().published().commit).toBe('beef01');
  });

  it('persist writes repoKey', async () => {
    await make({ repoKey: OTHER_KEY }).check();
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).repoKey).toBe(OTHER_KEY);
  });

  it('gitProvenance own treats own tests as git tests', async () => {
    const asUpstream = await make({ provenance: 'own' }).synced();
    expect(asUpstream.get(UUID)?.commit).not.toBe(COMMIT.hash);
    const asOwn = await make({ provenance: 'own', gitProvenance: 'own' }).synced();
    expect(asOwn.get(UUID)?.commit).toBe(COMMIT.hash);
    const upstreamTest = await make({ gitProvenance: 'own' }).synced();
    expect(upstreamTest.get(UUID)?.commit).not.toBe(COMMIT.hash);
  });

  it('identities of an own repository carry provenance own, synced and published', async () => {
    const svc = make({ provenance: 'own', gitProvenance: 'own' });
    expect((await svc.synced()).get(UUID)?.provenance).toBe('own');
    const state = await svc.check();
    expect(state.byTest.get(UUID)?.provenance).toBe('own');
    expect((await svc.current(UUID))?.identity.provenance).toBe('own');
    const main = make();
    expect((await main.synced()).get(UUID)?.provenance).toBe('upstream');
  });
});
