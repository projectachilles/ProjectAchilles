import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';

let perms = new Set<string>();
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, _res: any, next: any) => { req.auth = { userId: 'u1', orgId: 'o1' }; next(); },
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  hasRequestPermission: (_req: any, ...p: string[]) => p.every(x => perms.has(x)),
  getUserOrgId: (auth: any) => auth?.orgId,
}));
vi.mock('../../services/browser/testIndexer.js', () => ({
  TestIndexer: class {
    scanAllTests() { return []; }
    refresh() { return []; }
    getAllTests() { return [{ uuid: 'here', name: 'Here', source: 'upstream' }]; }
    getTest() { return undefined; }
    getCategories() { return []; }
    getSourceRoots() { return []; }
    getOverrides() { return []; }
    getFindings() { return { layout: [], tests: new Map() }; }
  },
}));
vi.mock('../../services/agent/test-catalog.service.js', () => ({ initCatalog: vi.fn() }));

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (orig) => ({
  ...(await orig<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { createTestDatabase } = await import('../../__tests__/helpers/db.js');
const { createBrowserRouter } = await import('../browser.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');

function makeApp() {
  const app = express();
  app.use('/api/browser', createBrowserRouter({
    testSources: [{ path: '/nonexistent', provenance: 'upstream' }],
    testsSourcePath: '/nonexistent',
    buildService: { listBuiltUuids: () => ['here', 'orphan'] } as any,
  }));
  app.use(errorHandler);
  return app;
}

beforeEach(() => {
  testDb = createTestDatabase();
  testDb.prepare(
    `INSERT INTO schedules (id, agent_ids, org_id, test_uuid, test_name, binary_name, schedule_type, schedule_config, status, created_by, created_at, updated_at)
     VALUES ('s1', '[]', 'o1', 'gone', 'Gone', 'b', 'daily', '{}', 'active', 'u', 'x', 'x')`,
  ).run();
  testDb.prepare(
    `INSERT INTO campaigns (id, org_id, name, test_uuids, agent_ids, created_by, created_at, updated_at)
     VALUES ('c1', 'o1', 'C', '["gone","here"]', '[]', 'u', 'x', 'x')`,
  ).run();
  perms = new Set();
});

describe('GET /api/browser/library/missing', () => {
  it('route hides schedules without endpoints:schedules:read', async () => {
    perms = new Set(['endpoints:tasks:read', 'tests:builds:read']);
    const res = await request(makeApp()).get('/api/browser/library/missing');
    expect(res.status).toBe(200);
    expect(res.body.data.schedules).toEqual([]);
    expect(res.body.data.campaigns).toEqual([{ id: 'c1', name: 'C', missingTestUuids: ['gone'] }]);
    expect(res.body.data.builds).toEqual(['orphan']);
  });

  it('shows schedules with the permission, and hides campaigns and builds without theirs', async () => {
    perms = new Set(['endpoints:schedules:read']);
    const res = await request(makeApp()).get('/api/browser/library/missing');
    expect(res.body.data.schedules).toHaveLength(1);
    expect(res.body.data.campaigns).toEqual([]);
    expect(res.body.data.builds).toEqual([]);
  });
});
