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

function fakeSync(url: string, opts: { fail?: string; syncing?: boolean } = {}) {
  let status: any = {
    lastSyncTime: '2026-12-01T00:00:00.000Z', commitHash: 'abc123', branch: 'main', status: 'synced',
  };
  return {
    sync: vi.fn(async () => {
      if (opts.fail) {
        status = { ...status, status: 'error', error: opts.fail };
        throw new Error(opts.fail);
      }
    }),
    getStatus: () => ({ ...status }),
    isSyncing: () => !!opts.syncing,
    getRepoUrl: () => url,
  } as any;
}

function makeApp(o: { gitSync?: any; ownSync?: any; folder?: boolean }) {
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
      gitSync: fakeSync('https://user:secret@github.com/o/main.git?token=zzz'),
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
});
