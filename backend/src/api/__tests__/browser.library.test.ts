import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let canBuild = false;
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, _res: any, next: any) => {
    req.auth = { userId: 'test-user-001' };
    next();
  },
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  hasRequestPermission: () => canBuild,
}));

const tests = [
  { uuid: 'u-b', name: 'Beta', source: 'own' },
  { uuid: 'u-a', name: 'Alpha', source: 'upstream' },
  { uuid: 'u-c', name: 'Clean', source: 'upstream' },
  { uuid: 'u-d', name: 'Alpha', source: 'own' },
];
const findings = {
  layout: [
    { code: 'near_category_name', path: 'Intel_Driven', provenance: 'own' },
    { code: 'source_root_refused', path: '', provenance: 'custom' },
  ],
  tests: new Map<string, string[]>([['u-b', ['no_overview', 'no_score']], ['u-a', ['no_main_go']]]),
};
const overrides = [
  { uuid: 'u-d', winner: 'own', hidden: 'upstream' },
  { uuid: 'u-b', winner: 'own', hidden: 'upstream' },
];
vi.mock('../../services/browser/testIndexer.js', () => ({
  TestIndexer: class {
    scanAllTests() { return []; }
    refresh() { return tests; }
    getAllTests() { return tests; }
    getTest() { return undefined; }
    getCategories() { return []; }
    getSourceRoots() { return ['/nonexistent']; }
    getOverrides() { return overrides; }
    getFindings() { return findings; }
  },
}));
vi.mock('../../services/agent/test-catalog.service.js', () => ({ initCatalog: vi.fn() }));

const failures: Record<string, { failedAt: string; message: string }> = {
  'u-c': { failedAt: '2026-12-01T10:00:00.000Z', message: 'go build: boom' },
  'u-b': { failedAt: '2026-12-02T10:00:00.000Z', message: 'link error' },
};
vi.mock('../../services/tests/lastBuildFailure.js', () => ({
  readBuildFailure: (uuid: string) => failures[uuid] ?? null,
}));

const { createBrowserRouter } = await import('../browser.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { normalizeRepo } = await import('../../services/browser/repoCredentials.js');
const { DEFAULT_TESTS_REPO_URL } = await import('../../services/browser/librarySources.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-report-'));
const ownDir = path.join(tmp, 'own');
const mainDir = path.join(tmp, 'main');
fs.mkdirSync(ownDir);
fs.mkdirSync(mainDir);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function fakeSync(url: string, dir: string) {
  return {
    sync: vi.fn(),
    getStatus: () => ({ lastSyncTime: null, commitHash: 'abc', branch: 'main', status: 'synced' }),
    isSyncing: () => false,
    getRepoUrl: () => url,
    getRepoPath: () => dir,
  } as any;
}

function makeApp(o: { mainUrl?: string; mainRepoKey?: string } = {}) {
  const app = express();
  app.use('/api/browser', createBrowserRouter({
    testSources: [
      { path: '/f', provenance: 'custom' },
      { path: '/nonexistent', provenance: 'upstream' },
    ],
    testsSourcePath: '/nonexistent',
    gitSync: fakeSync(o.mainUrl ?? 'https://github.com/o/main.git', mainDir),
    ownSync: fakeSync('https://user:secret@git.example.com/o/own.git', ownDir),
    mainRepoKey: o.mainRepoKey,
  }));
  app.use(errorHandler);
  return app;
}

describe('GET /api/browser/library', () => {
  beforeEach(() => {
    canBuild = false;
    fs.rmSync(path.join(ownDir, 'KIT_VERSION'), { force: true });
    fs.rmSync(path.join(mainDir, 'KIT_VERSION'), { force: true });
  });

  it('report lists sources, overrides and problems', async () => {
    fs.writeFileSync(path.join(mainDir, 'KIT_VERSION'), '3\n');
    const res = await request(makeApp()).get('/api/browser/library');
    expect(res.status).toBe(200);
    const r = res.body.data;
    expect(r.minKitVersion).toBe(1);
    expect(r.sources.map((s: any) => s.kind)).toEqual(['folder', 'own', 'main']);
    expect(r.sources[0]).toMatchObject({ kitVersion: null, kitOutdated: false, layout: [{ code: 'source_root_refused', path: '' }] });
    expect(r.sources[1].layout).toEqual([{ code: 'near_category_name', path: 'Intel_Driven' }]);
    expect(r.sources[2]).toMatchObject({ kitVersion: 3, kitOutdated: false, layout: [] });
    expect(r.overrides).toEqual([
      { uuid: 'u-d', name: 'Alpha', winner: 'own', hidden: 'upstream' },
      { uuid: 'u-b', name: 'Beta', winner: 'own', hidden: 'upstream' },
    ]);
    expect(r.problems.map((p: any) => p.uuid)).toEqual(['u-a', 'u-b', 'u-c']);
    expect(r.problems[1]).toMatchObject({
      name: 'Beta', source: 'own', warnings: ['no_overview', 'no_score'],
      buildFailure: { failedAt: '2026-12-02T10:00:00.000Z' },
    });
  });

  it('failure message only with tests:builds:create', async () => {
    let res = await request(makeApp()).get('/api/browser/library');
    const without = res.body.data.problems.find((p: any) => p.uuid === 'u-c').buildFailure;
    expect(without).toEqual({ failedAt: '2026-12-01T10:00:00.000Z' });
    expect('message' in without).toBe(false);
    canBuild = true;
    res = await request(makeApp()).get('/api/browser/library');
    expect(res.body.data.problems.find((p: any) => p.uuid === 'u-c').buildFailure)
      .toEqual({ failedAt: '2026-12-01T10:00:00.000Z', message: 'go build: boom' });
  });

  it('no source url carries userinfo', async () => {
    const res = await request(makeApp()).get('/api/browser/library');
    expect(JSON.stringify(res.body.data)).not.toContain('secret');
    expect(res.body.data.sources[1].url).toBe('https://git.example.com/o/own.git');
  });

  it('kitOutdated for an own repository without KIT_VERSION', async () => {
    const res = await request(makeApp()).get('/api/browser/library');
    expect(res.body.data.sources[1]).toMatchObject({ kitVersion: null, kitOutdated: true });
    expect(res.body.data.sources[2]).toMatchObject({ kitVersion: null, kitOutdated: true });
  });

  it('the default f0_library is checked like any other library', async () => {
    const key = normalizeRepo(DEFAULT_TESTS_REPO_URL, 'main');
    let res = await request(makeApp({ mainRepoKey: key })).get('/api/browser/library');
    expect(res.body.data.sources[2]).toMatchObject({ kitVersion: null, kitOutdated: true });
    fs.writeFileSync(path.join(mainDir, 'KIT_VERSION'), '1\n');
    res = await request(makeApp({ mainRepoKey: key })).get('/api/browser/library');
    expect(res.body.data.sources[2]).toMatchObject({ kitVersion: 1, kitOutdated: false });
  });

  it('the local folder has no kit version to check', async () => {
    const res = await request(makeApp()).get('/api/browser/library');
    expect(res.body.data.sources[0]).toMatchObject({ kind: 'folder', kitVersion: null, kitOutdated: false });
  });

  it('mainIsOwn: true only for a main repository other than f0_library', async () => {
    const defaultKey = normalizeRepo(DEFAULT_TESTS_REPO_URL, 'main');
    const ownKey = normalizeRepo('https://git.example.com/example-org/achilles-tests.git', 'main');
    expect((await request(makeApp({ mainRepoKey: ownKey })).get('/api/browser/library')).body.data.mainIsOwn).toBe(true);
    expect((await request(makeApp({ mainRepoKey: defaultKey })).get('/api/browser/library')).body.data.mainIsOwn).toBe(false);
    // Git off (no main repository): the local copy is not called the organization's.
    expect((await request(makeApp()).get('/api/browser/library')).body.data.mainIsOwn).toBe(false);
  });

  it('problems only lists tests with a warning or a failure', async () => {
    const res = await request(makeApp()).get('/api/browser/library');
    const ids = res.body.data.problems.map((p: any) => p.uuid);
    expect(ids).not.toContain('u-d');
    expect(res.body.data.problems.find((p: any) => p.uuid === 'u-c')).toMatchObject({ warnings: [] });
  });
});
