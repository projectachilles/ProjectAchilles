import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, _res: any, next: any) => {
    req.auth = { userId: 'test-user-001' };
    next();
  },
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

const refreshSpy = vi.fn();
const allTests = [
  { uuid: 'a', source: 'custom' },
  { uuid: 'b', source: 'own' },
  { uuid: 'c', source: 'own' },
  { uuid: 'd', source: 'upstream' },
  { uuid: 'e', source: 'upstream' },
  { uuid: 'f', source: 'upstream' },
];
vi.mock('../../services/browser/testIndexer.js', () => ({
  TestIndexer: class {
    scanAllTests() { return []; }
    refresh() { refreshSpy(); return allTests; }
    getAllTests() { return allTests; }
    getTest() { return undefined; }
    getCategories() { return []; }
    getSourceRoots() { return ['/nonexistent']; }
  },
}));

const initCatalogSpy = vi.fn();
vi.mock('../../services/browser/missingTests.js', () => ({ logMissingReferences: vi.fn() }));
vi.mock('../../services/agent/test-catalog.service.js', () => ({ initCatalog: (...a: unknown[]) => initCatalogSpy(...a) }));

const { createBrowserRouter } = await import('../browser.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { LibraryVersions } = await import('../../services/browser/libraryVersions.js');

/**
 * `statusError` is what the status keeps (GitSyncService keeps only the fixed
 * 'Clone failed' / 'Pull failed'); by default the thrown text.
 */
function fakeSync(url: string, opts: { fail?: string; syncing?: boolean; statusError?: string } = {}) {
  let status: any = {
    lastSyncTime: '2026-12-01T00:00:00.000Z', commitHash: 'abc123', branch: 'main', status: 'synced',
  };
  return {
    sync: vi.fn(async () => {
      if (opts.fail) {
        status = { ...status, status: 'error', error: opts.statusError ?? opts.fail };
        throw new Error(opts.fail);
      }
    }),
    getStatus: () => ({ ...status }),
    isSyncing: () => !!opts.syncing,
    getRepoUrl: () => url,
  } as any;
}

/** A repository's versions service: recording sets checkedAt to now and clears the error. */
function fakeVersions(name: string) {
  const state: any = {
    checkedAt: '2026-11-01T00:00:00.000Z', commit: `${name}-old`, commitDate: null,
    error: 'Could not reach the test repository', errorAt: '2026-11-01T00:00:00.000Z', byTest: new Map(), newTests: 0,
  };
  return {
    state,
    gitEnabled: true,
    published: () => state,
    publishedBySource: () => [{ kind: name, state }],
    recordPublishedFromLocal: vi.fn(async () => {
      state.checkedAt = new Date().toISOString();
      state.error = null;
      state.errorAt = null;
    }),
    afterSync: vi.fn(), start: vi.fn(), stop: vi.fn(),
  } as any;
}

function makeApp(o: { gitSync?: any; ownSync?: any; folder?: boolean; testVersions?: any }) {
  const app = express();
  app.use(express.json());
  const testSources: any[] = [];
  if (o.folder) testSources.push({ path: '/f', provenance: 'custom' });
  testSources.push({ path: '/nonexistent', provenance: 'upstream' });
  app.use('/api/browser', createBrowserRouter({
    testSources,
    testsSourcePath: '/nonexistent',
    gitSync: o.gitSync,
    ownSync: o.ownSync,
    testVersions: o.testVersions,
  }));
  app.use(errorHandler);
  return app;
}

describe('browser sync: every source', () => {
  beforeEach(() => { refreshSpy.mockClear(); initCatalogSpy.mockClear(); });

  it('status lists sources in precedence order', async () => {
    const app = makeApp({
      folder: true,
      gitSync: fakeSync('https://github.com/o/main.git'),
      ownSync: fakeSync('https://git.example.com/o/own.git'),
    });
    const res = await request(app).get('/api/browser/tests/sync/status');
    expect(res.status).toBe(200);
    const s = res.body.sources;
    expect(s.map((x: any) => x.kind)).toEqual(['folder', 'own', 'main']);
    expect(s.map((x: any) => x.provenance)).toEqual(['custom', 'own', 'upstream']);
    expect(s.map((x: any) => x.testCount)).toEqual([1, 2, 3]);
    expect(s[0]).toMatchObject({ url: null, branch: null, commitHash: null, lastSyncTime: null, status: 'synced', error: null });
    expect(s[2].url).toBe('https://github.com/o/main.git');
    expect(s[2].commitHash).toBe('abc123');
  });

  it('one failing repository does not stop the other', async () => {
    const own = fakeSync('https://git.example.com/o/own.git', { fail: 'fatal: Authentication failed for https://u:tok@git.example.com' });
    const main = fakeSync('https://github.com/o/main.git');
    const res = await request(makeApp({ gitSync: main, ownSync: own })).post('/api/browser/tests/sync');
    expect(res.status).toBe(200);
    const [ownS, mainS] = res.body.sources;
    expect(mainS.kind).toBe('main');
    expect(mainS.status).toBe('synced');
    expect(ownS.kind).toBe('own');
    expect(ownS.status).toBe('error');
    expect(ownS.error).toBe('The test repository rejected the credentials');
    expect(JSON.stringify(res.body)).not.toContain('tok@');
    expect(main.sync).toHaveBeenCalledTimes(1);
    expect(own.sync).toHaveBeenCalledTimes(1);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(initCatalogSpy).toHaveBeenCalledTimes(1);
  });

  it('names the cause of a failed sync from the caught error, never from the fixed status text', async () => {
    const own = fakeSync('https://git.example.com/o/own.git', {
      fail: 'fatal: Authentication failed for https://x-access-token:SECRET@git.example.com/o/own.git/',
      statusError: 'Pull failed',
    });
    const main = fakeSync('https://github.com/o/main.git', {
      fail: "fatal: unable to access 'https://github.com/o/main.git/': Could not resolve host: github.com",
      statusError: 'Pull failed',
    });
    const ok = await request(makeApp({ gitSync: fakeSync('https://github.com/o/main.git'), ownSync: own }))
      .post('/api/browser/tests/sync');
    expect(ok.status).toBe(200);
    expect(ok.body.sources[0]).toMatchObject({ kind: 'own', status: 'error', error: 'The test repository rejected the credentials' });
    expect(JSON.stringify(ok.body)).not.toMatch(/SECRET|Authentication failed|fatal/);

    const other = await request(makeApp({ gitSync: main, ownSync: fakeSync('https://git.example.com/o/own.git') }))
      .post('/api/browser/tests/sync');
    expect(other.status).toBe(200);
    expect(other.body.sources[1]).toMatchObject({ kind: 'main', status: 'error', error: 'Could not reach the test repository' });
  });

  it('a missing repository reads as not found', async () => {
    const own = fakeSync('https://git.example.com/o/own.git', {
      fail: "remote: Repository not found.\nfatal: repository 'https://git.example.com/o/own.git/' not found",
      statusError: 'Clone failed',
    });
    const res = await request(makeApp({ gitSync: fakeSync('https://github.com/o/main.git'), ownSync: own }))
      .post('/api/browser/tests/sync');
    expect(res.body.sources[0]).toMatchObject({ kind: 'own', status: 'error', error: 'The test repository or branch was not found' });
  });

  it('an unrecognised sync failure reads as a failed sync, not a failed update check', async () => {
    const own = fakeSync('https://git.example.com/o/own.git', { fail: 'fatal: something odd', statusError: 'Pull failed' });
    const res = await request(makeApp({ gitSync: fakeSync('https://github.com/o/main.git'), ownSync: own }))
      .post('/api/browser/tests/sync');
    expect(res.body.sources[0]).toMatchObject({ kind: 'own', status: 'error', error: 'The sync failed' });
  });

  it('both failing answers 500', async () => {
    const res = await request(makeApp({
      gitSync: fakeSync('https://github.com/o/main.git', { fail: 'boom' }),
      ownSync: fakeSync('https://git.example.com/o/own.git', { fail: 'boom2' }),
    })).post('/api/browser/tests/sync');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/^Sync failed: /);
  });

  it('409 while either repository syncs', async () => {
    const a = await request(makeApp({
      gitSync: fakeSync('https://github.com/o/main.git'),
      ownSync: fakeSync('https://git.example.com/o/own.git', { syncing: true }),
    })).post('/api/browser/tests/sync');
    expect(a.status).toBe(409);
    const b = await request(makeApp({
      gitSync: fakeSync('https://github.com/o/main.git', { syncing: true }),
    })).post('/api/browser/tests/sync');
    expect(b.status).toBe(409);
  });

  it('503 only when neither repository is configured', async () => {
    expect((await request(makeApp({})).post('/api/browser/tests/sync')).status).toBe(503);
    const own = await request(makeApp({ ownSync: fakeSync('https://git.example.com/o/own.git') })).post('/api/browser/tests/sync');
    expect(own.status).toBe(200);
  });

  it('no URL in the answer carries userinfo', async () => {
    const app = makeApp({
      gitSync: fakeSync('https://user:secret@main.example/o/main.git?token=zzz'),
      ownSync: fakeSync('https://oauth2:glpat-1@git.example.com/o/own.git'),
    });
    for (const res of [
      await request(app).get('/api/browser/tests/sync/status'),
      await request(app).post('/api/browser/tests/sync'),
    ]) {
      const text = JSON.stringify(res.body);
      expect(text).not.toMatch(/secret|glpat|zzz|user:/);
      expect(res.body.sources.length).toBe(2);
    }
  });

  describe('published versions after a partial sync', () => {
    function setup(fail: { main?: string; own?: string }) {
      const mainV = fakeVersions('main');
      const ownV = fakeVersions('own');
      const lib = new LibraryVersions({ main: mainV, own: ownV, winner: () => undefined });
      const app = makeApp({
        gitSync: fakeSync('https://github.com/o/main.git', { fail: fail.main }),
        ownSync: fakeSync('https://git.example.com/o/own.git', { fail: fail.own }),
        testVersions: lib,
      });
      return { app, mainV, ownV };
    }

    it('main fails, own syncs: only own is recorded; main keeps its published state', async () => {
      const { app, mainV, ownV } = setup({ main: 'fatal: unable to access' });
      const res = await request(app).post('/api/browser/tests/sync');
      expect(res.status).toBe(200);
      expect(ownV.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
      expect(mainV.recordPublishedFromLocal).not.toHaveBeenCalled();
      expect(mainV.state.checkedAt).toBe('2026-11-01T00:00:00.000Z');
      expect(mainV.state.error).toBe('Could not reach the test repository');
      expect(ownV.state.error).toBeNull();
    });

    it('own fails, main syncs: only main is recorded; own keeps its published state', async () => {
      const { app, mainV, ownV } = setup({ own: 'fatal: Authentication failed' });
      const res = await request(app).post('/api/browser/tests/sync');
      expect(res.status).toBe(200);
      expect(mainV.recordPublishedFromLocal).toHaveBeenCalledTimes(1);
      expect(ownV.recordPublishedFromLocal).not.toHaveBeenCalled();
      expect(ownV.state.checkedAt).toBe('2026-11-01T00:00:00.000Z');
      expect(ownV.state.error).toBe('Could not reach the test repository');
    });

    it('both fail: 500 with sanitized text, no refresh and nothing recorded', async () => {
      const { app, mainV, ownV } = setup({
        main: 'fatal: Authentication failed for https://x-access-token:SECRET1@main.example/o/main.git',
        own: 'fatal: Authentication failed for https://x-access-token:SECRET2@git.example.com/o/own.git',
      });
      const res = await request(app).post('/api/browser/tests/sync');
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toMatch(/^Sync failed: /);
      expect(JSON.stringify(res.body)).not.toMatch(/SECRET/);
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(initCatalogSpy).not.toHaveBeenCalled();
      expect(mainV.recordPublishedFromLocal).not.toHaveBeenCalled();
      expect(ownV.recordPublishedFromLocal).not.toHaveBeenCalled();
    });
  });
});
