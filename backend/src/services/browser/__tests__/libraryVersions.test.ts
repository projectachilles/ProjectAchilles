import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LibraryVersions, winnerOf } from '../libraryVersions.js';
import type { VersionsService } from '../libraryVersions.js';
import { CheckBusyError, TestVersionsService } from '../testVersions.service.js';
import type { PublishedState } from '../testVersions.service.js';
import type { GitSyncService } from '../gitSyncService.js';
import type { TestVersionIdentity } from '../../../types/testVersion.js';
import type { TestSourceProvenance } from '../../../types/test.js';
import type { TreeEntry } from '../versionIdentity.js';

const SHARED = '11111111-0000-0000-0000-000000000001'; // in both repositories; the own one wins
const UP_ONLY = '11111111-0000-0000-0000-000000000002';
const OWN_ONLY = '11111111-0000-0000-0000-000000000003';
const NEW_UP = '11111111-0000-0000-0000-000000000004'; // published upstream, not listed locally

function ident(fp: string, provenance: TestSourceProvenance = 'upstream'): TestVersionIdentity {
  return {
    fingerprint: fp, source_hash: `s-${fp}`, shared_hash: 'sh', test_tree: `tree-${fp}`,
    commit: `commit-${fp}`, commit_date: '2026-01-01T00:00:00Z', provenance,
  };
}

function state(over: Partial<PublishedState> = {}): PublishedState {
  return {
    checkedAt: null, commit: null, commitDate: null, error: null, errorAt: null,
    byTest: new Map(), newTests: 0, ...over,
  };
}

type Fake = VersionsService & Record<string, ReturnType<typeof vi.fn> | unknown>;

function fake(name: string, published: PublishedState, over: Partial<Record<keyof VersionsService, unknown>> = {}): Fake {
  return {
    gitEnabled: true,
    synced: vi.fn(async () => new Map<string, TestVersionIdentity>()),
    syncedCommit: vi.fn(async () => ({ hash: `${name}-head`, date: '2026-11-01T00:00:00Z' })),
    syncedError: vi.fn((): string | null => null),
    published: vi.fn(() => published),
    publishedBySource: vi.fn(() => [{ kind: 'main' as const, state: published }]),
    publishedSourceOf: vi.fn((): 'main' | 'own' => 'main'),
    check: vi.fn(async () => published),
    recordPublishedFromLocal: vi.fn(async () => undefined),
    afterSync: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    current: vi.fn(async () => null),
    ...over,
  } as Fake;
}

const WINNERS: Record<string, TestSourceProvenance> = {
  [SHARED]: 'own', [UP_ONLY]: 'upstream', [OWN_ONLY]: 'own',
};
const winner = (uuid: string): TestSourceProvenance | undefined => WINNERS[uuid];

describe('LibraryVersions', () => {
  it('winning source\'s published identity is used for an overridden uuid', () => {
    const main = fake('main', state({
      checkedAt: '2026-11-20T00:00:00Z',
      byTest: new Map([[SHARED, ident('up-shared')], [UP_ONLY, ident('up-only')], [NEW_UP, ident('new-up')]]),
    }));
    const own = fake('own', state({
      checkedAt: '2026-11-21T00:00:00Z',
      byTest: new Map([[SHARED, ident('own-shared', 'own')], [OWN_ONLY, ident('own-only', 'own')]]),
    }));
    const lib = new LibraryVersions({ main, own, winner });
    const merged = lib.published();
    expect(merged.byTest.get(SHARED)?.fingerprint).toBe('own-shared');
    expect(merged.byTest.get(UP_ONLY)?.fingerprint).toBe('up-only');
    expect(merged.byTest.get(OWN_ONLY)?.fingerprint).toBe('own-only');
    // Not listed locally: from any repository that publishes it.
    expect(merged.byTest.get(NEW_UP)?.fingerprint).toBe('new-up');
  });

  it('an own test the own repository has not published is never compared with the main one', () => {
    const main = fake('main', state({ checkedAt: '2026-11-20T00:00:00Z', byTest: new Map([[SHARED, ident('up-shared')]]) }));
    const own = fake('own', state());
    const lib = new LibraryVersions({ main, own, winner });
    expect(lib.published().byTest.has(SHARED)).toBe(false);
  });

  it('a custom test takes the main repository\'s published identity', () => {
    const main = fake('main', state({ checkedAt: '2026-11-20T00:00:00Z', byTest: new Map([[SHARED, ident('up-shared')]]) }));
    const own = fake('own', state({ checkedAt: '2026-11-20T00:00:00Z', byTest: new Map([[SHARED, ident('own-shared', 'own')]]) }));
    const lib = new LibraryVersions({ main, own, winner: () => 'custom' });
    expect(lib.published().byTest.get(SHARED)?.fingerprint).toBe('up-shared');
  });

  it('checkedAt is the earliest of the sources', () => {
    const main = fake('main', state({
      checkedAt: '2026-11-21T00:00:00Z', commit: 'main-pub', commitDate: '2026-11-19T00:00:00Z', newTests: 2,
    }));
    const own = fake('own', state({
      checkedAt: '2026-11-20T00:00:00Z', commit: 'own-pub', commitDate: '2026-11-18T00:00:00Z', newTests: 3,
      error: 'Could not reach the test repository', errorAt: '2026-11-22T00:00:00Z',
    }));
    const lib = new LibraryVersions({ main, own, winner });
    const merged = lib.published();
    expect(merged.checkedAt).toBe('2026-11-20T00:00:00Z');
    expect(merged.commit).toBe('main-pub');
    expect(merged.commitDate).toBe('2026-11-19T00:00:00Z');
    expect(merged.error).toBe('Could not reach the test repository');
    expect(merged.errorAt).toBe('2026-11-22T00:00:00Z');
    expect(merged.newTests).toBe(5);

    // A source never checked is skipped, not taken as the earliest.
    const unchecked = new LibraryVersions({ main, own: fake('own', state()), winner });
    expect(unchecked.published().checkedAt).toBe('2026-11-21T00:00:00Z');
  });

  it('publishedBySource lists each repository\'s own state', () => {
    const m = state({ checkedAt: '2026-11-21T00:00:00Z' });
    const o = state({ checkedAt: '2026-11-20T00:00:00Z' });
    const lib = new LibraryVersions({ main: fake('main', m), own: fake('own', o), winner });
    expect(lib.publishedBySource()).toEqual([{ kind: 'main', state: m }, { kind: 'own', state: o }]);
  });

  it('publishedSourceOf names the repository the console lists the test from', () => {
    const lib = new LibraryVersions({ main: fake('main', state()), own: fake('own', state()), winner });
    expect(lib.publishedSourceOf(OWN_ONLY)).toBe('own');
    expect(lib.publishedSourceOf(SHARED)).toBe('own');
    expect(lib.publishedSourceOf(UP_ONLY)).toBe('main');
    expect(lib.publishedSourceOf(NEW_UP)).toBe('main');
    expect(new LibraryVersions({ main: fake('main', state()), own: fake('own', state()), winner: () => 'custom' })
      .publishedSourceOf(SHARED)).toBe('main');
    // Without an own repository everything is the main one's.
    expect(new LibraryVersions({ main: fake('main', state()), winner }).publishedSourceOf(OWN_ONLY)).toBe('main');
  });

  it('current() asks the child that lists the test', async () => {
    const mainId = { identity: ident('up-only'), modified: false };
    const ownId = { identity: ident('own-only', 'own'), modified: true };
    const main = fake('main', state(), { current: vi.fn(async (u: string) => (u === UP_ONLY ? mainId : null)) });
    const own = fake('own', state(), { current: vi.fn(async (u: string) => (u === OWN_ONLY ? ownId : null)) });
    const lib = new LibraryVersions({ main, own, winner });
    await expect(lib.current(OWN_ONLY)).resolves.toBe(ownId);
    expect(main.current).not.toHaveBeenCalled();
    await expect(lib.current(UP_ONLY)).resolves.toBe(mainId);
    await expect(lib.current(NEW_UP)).resolves.toBeNull();
  });

  it('current() passes on a rejection of the child that lists the test', async () => {
    const own = fake('own', state(), { current: vi.fn(async () => { throw new Error('HEAD unreadable'); }) });
    const lib = new LibraryVersions({ main: fake('main', state()), own, winner });
    await expect(lib.current(OWN_ONLY)).rejects.toThrow('HEAD unreadable');
  });

  it('synced() merges both repositories; syncedCommit is the main one\'s; syncedError the first set', async () => {
    const main = fake('main', state(), {
      synced: vi.fn(async () => new Map([[UP_ONLY, ident('up-only')]])),
      syncedError: vi.fn(() => null),
    });
    const own = fake('own', state(), {
      synced: vi.fn(async () => new Map([[OWN_ONLY, ident('own-only', 'own')]])),
      syncedError: vi.fn(() => 'The test library could not be read'),
    });
    const lib = new LibraryVersions({ main, own, winner });
    const synced = await lib.synced();
    expect([...synced.keys()].sort()).toEqual([UP_ONLY, OWN_ONLY].sort());
    await expect(lib.syncedCommit()).resolves.toEqual({ hash: 'main-head', date: '2026-11-01T00:00:00Z' });
    expect(lib.syncedError()).toBe('The test library could not be read');
  });

  it('gitEnabled when either repository has git', () => {
    const lib = new LibraryVersions({ main: fake('main', state(), { gitEnabled: false }), own: fake('own', state()), winner });
    expect(lib.gitEnabled).toBe(true);
  });

  it('check() throws CheckBusyError only when every source is busy', async () => {
    const busy = () => fake('x', state(), { check: vi.fn(async () => { throw new CheckBusyError(); }) });
    const ok = () => fake('y', state({ checkedAt: '2026-11-20T00:00:00Z' }));

    await expect(new LibraryVersions({ main: busy(), own: busy(), winner }).check()).rejects.toBeInstanceOf(CheckBusyError);

    const oneBusy = new LibraryVersions({ main: busy(), own: ok(), winner });
    await expect(oneBusy.check()).resolves.toMatchObject({ checkedAt: '2026-11-20T00:00:00Z' });

    const main = ok();
    const own = busy();
    await expect(new LibraryVersions({ main, own, winner }).check()).resolves.toBeDefined();
    expect(main.check).toHaveBeenCalledTimes(1);
    expect(own.check).toHaveBeenCalledTimes(1);
  });

  it('recordPublishedFromLocal() records both, then passes on the first failure', async () => {
    const main = fake('main', state(), { recordPublishedFromLocal: vi.fn(async () => { throw new Error('main failed'); }) });
    const own = fake('own', state());
    const lib = new LibraryVersions({ main, own, winner });
    await expect(lib.recordPublishedFromLocal()).rejects.toThrow('main failed');
    expect(own.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
  });

  it('recordPublishedFromLocal(succeeded) records only the repositories that synced', async () => {
    const main = fake('main', state());
    const own = fake('own', state());
    const lib = new LibraryVersions({ main, own, winner });
    await lib.recordPublishedFromLocal(new Set<'main' | 'own'>(['own']));
    expect(own.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
    expect(main.recordPublishedFromLocal).not.toHaveBeenCalled();
    await lib.recordPublishedFromLocal(new Set<'main' | 'own'>(['main']));
    expect(main.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
    expect(own.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
    await lib.recordPublishedFromLocal(new Set<'main' | 'own'>());
    expect(main.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
    expect(own.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
  });

  it('without an own repository, recordPublishedFromLocal(succeeded) skips a main that did not sync', async () => {
    const main = fake('main', state());
    const lib = new LibraryVersions({ main, winner });
    await lib.recordPublishedFromLocal(new Set<'main' | 'own'>());
    expect(main.recordPublishedFromLocal).not.toHaveBeenCalled();
    await lib.recordPublishedFromLocal(new Set<'main' | 'own'>(['main']));
    expect(main.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
  });

  it('afterSync, start and stop reach both repositories', () => {
    const main = fake('main', state());
    const own = fake('own', state());
    const lib = new LibraryVersions({ main, own, winner });
    lib.afterSync(); lib.start(); lib.stop();
    for (const c of [main, own]) {
      expect(c.afterSync).toHaveBeenCalledTimes(1);
      expect(c.start).toHaveBeenCalledTimes(1);
      expect(c.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('without an own repository it behaves as the main service', async () => {
    const pub = state({ checkedAt: '2026-11-20T00:00:00Z', byTest: new Map([[SHARED, ident('up-shared')]]), newTests: 4 });
    const syncedMap = new Map([[UP_ONLY, ident('up-only')]]);
    const cur = { identity: ident('up-only'), modified: false };
    const busyErr = new CheckBusyError();
    const recordErr = new Error('git failed');
    const main = fake('main', pub, {
      gitEnabled: false,
      synced: vi.fn(async () => syncedMap),
      syncedError: vi.fn(() => 'The test library could not be read'),
      check: vi.fn(async () => { throw busyErr; }),
      recordPublishedFromLocal: vi.fn(async () => { throw recordErr; }),
      current: vi.fn(async () => cur),
    });
    const winnerSpy = vi.fn(winner);
    const lib = new LibraryVersions({ main, winner: winnerSpy });

    expect(lib.gitEnabled).toBe(false);
    expect(lib.published()).toBe(pub);
    expect(lib.publishedBySource()).toEqual([{ kind: 'main', state: pub }]);
    await expect(lib.synced()).resolves.toBe(syncedMap);
    await expect(lib.syncedCommit()).resolves.toEqual({ hash: 'main-head', date: '2026-11-01T00:00:00Z' });
    expect(lib.syncedError()).toBe('The test library could not be read');
    await expect(lib.check()).rejects.toBe(busyErr);
    await expect(lib.recordPublishedFromLocal()).rejects.toBe(recordErr);
    await expect(lib.current(UP_ONLY)).resolves.toBe(cur);
    lib.afterSync(); lib.start(); lib.stop();
    expect(main.afterSync).toHaveBeenCalledTimes(1);
    expect(main.start).toHaveBeenCalledTimes(1);
    expect(main.stop).toHaveBeenCalledTimes(1);
    expect(winnerSpy).not.toHaveBeenCalled();
  });
});

describe('winnerOf', () => {
  it('reads the listing once per interval and answers each uuid from it', () => {
    let now = 1_000;
    const list = vi.fn(() => [
      { uuid: SHARED, provenance: 'own' as const },
      { uuid: UP_ONLY, provenance: 'upstream' as const },
    ]);
    const w = winnerOf(list, 2_000, () => now);
    expect(w(SHARED)).toBe('own');
    expect(w(UP_ONLY)).toBe('upstream');
    expect(w(NEW_UP)).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(1);
    now += 2_000;
    w(SHARED);
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe('TestVersionsService.publishedBySource and listed tests', () => {
  function treeFor(uuids: string[], hash: string): TreeEntry[] {
    return uuids.flatMap((uuid) => {
      const rel = `tests_source/intel-driven/${uuid}`;
      return [
        { type: 'tree', hash: `t-${hash}-${uuid}`, path: rel },
        { type: 'blob', hash: `${hash}-${uuid}`, path: `${rel}/${uuid}.go` },
      ];
    });
  }

  it('newTests counts only uuids the console lists from no source at all', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-listed-'));
    try {
      const repo = path.join(tmp, 'repo');
      const git = {
        fetchPublished: vi.fn().mockResolvedValue('origin/main'),
        listTree: vi.fn(async () => treeFor([SHARED, UP_ONLY, NEW_UP], 'p')),
        commitInfo: vi.fn(async () => ({ hash: 'beef01', date: '2026-11-20T10:00:00+00:00' })),
        isSyncing: vi.fn().mockReturnValue(false),
        getRepoPath: vi.fn().mockReturnValue(repo),
        publishedRef: vi.fn().mockReturnValue('origin/main'),
      };
      const svc = new TestVersionsService({
        gitSync: git as unknown as GitSyncService,
        sourceSubdir: 'tests_source',
        // SHARED is listed from the own repository, so not by this service.
        listTests: () => [{ uuid: UP_ONLY, dir: path.join(repo, 'tests_source', 'intel-driven', UP_ONLY), provenance: 'upstream' }],
        listedUuids: () => [SHARED, UP_ONLY],
        stateFile: path.join(tmp, 'state.json'),
      });
      const result = await svc.check();
      expect(result.newTests).toBe(1);
      expect(svc.publishedBySource()).toEqual([{ kind: 'main', state: svc.published() }]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
