import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';
import type Database from 'better-sqlite3';

// The real settings service against a temp HOME and the real store against an
// in-memory database; Clerk, the provider and the evidence stores are replaced.
const tmpHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'readings-routes-'));
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const overrides = { homedir: () => tmpHome };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const who = vi.hoisted(() => ({ org: undefined as string | undefined, denied: [] as string[] }));
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, _res: any, next: any) => { req.auth = { userId: 'user_test', orgId: who.org }; next(); },
  getUserOrgId: (auth: any) => auth?.orgId,
  validateRequestOrgId: () => undefined,
  requirePermission: (...perms: string[]) => (_req: any, res: any, next: any) => {
    if (perms.some((p) => who.denied.includes(p))) { res.status(403).json({ success: false, error: 'Insufficient permissions' }); return; }
    next();
  },
}));

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

const provider = vi.hoisted(() => ({ made: [] as Array<Record<string, unknown>>, check: vi.fn(), read: vi.fn() }));
vi.mock('../../services/readings/provider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/readings/provider.js')>()),
  providerFor: async (settings: Record<string, unknown>) => { provider.made.push(settings); return { check: provider.check, read: provider.read }; },
}));

const evidence = vi.hoisted(() => ({ docs: 'ok' as 'ok' | 'unavailable' }));
vi.mock('../../services/outcomes/edr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/outcomes/edr.js')>()),
  fetchEdrDocs: async () => ({ status: evidence.docs, docs: new Map() }),
}));
vi.mock('../../services/edr/edr-configured.js', () => ({ configuredVendorIndices: () => [] }));

// Loaded after the mocks: the database module reads the home folder as it loads.
const { createTestDatabase, insertTestAgent, insertTestTask } = await import('../../__tests__/helpers/db.js');
const { default: readingsRoutes } = await import('../readings.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { insertReading, setMeta } = await import('../../services/readings/store.js');

const app = express();
app.use(express.json());
app.use('/api/integrations/run-readings', readingsRoutes);
app.use(errorHandler);

const BASE = '/api/integrations/run-readings';
const FILE = realPath.join(tmpHome, '.projectachilles', 'integrations.json');
const KEY = 'sk-test-key-0123456789abcdef0123456789';
const ENV = ['RUN_READINGS_API_KEY', 'RUN_READINGS_ENABLED', 'REQUIRE_ORG_ISOLATION'];

function finishedRun(id: string, org: string, minutesAgo: number, category = 'intel-driven'): void {
  insertTestTask(testDb, {
    id, org_id: org,
    payload: JSON.stringify({ test_uuid: 'uuid-1', test_name: `Test of ${org}`, execution_timeout: 300, metadata: { category, techniques: [], tactics: [] } }),
  });
  const end = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  testDb.prepare('UPDATE tasks SET status = ?, result = ?, assigned_at = ?, completed_at = ? WHERE id = ?').run(
    'completed',
    JSON.stringify({ task_id: id, exit_code: 101, stdout: 'ran on WS-014 as CORP\\alice', stderr: '', hostname: 'WS-014.corp.example', started_at: end, completed_at: end }),
    end.slice(0, 19).replace('T', ' '), end.slice(0, 19).replace('T', ' '), id,
  );
}

beforeEach(() => {
  process.env.ENCRYPTION_SECRET = 'test-encryption-secret-that-is-at-least-32-chars-long';
  for (const name of ENV) delete process.env[name];
  realFs.rmSync(realPath.join(tmpHome, '.projectachilles'), { recursive: true, force: true });
  testDb = createTestDatabase();
  insertTestAgent(testDb, { hostname: 'WS-014.corp.example' });
  who.org = undefined;
  who.denied = [];
  provider.made.length = 0;
  provider.check.mockReset().mockResolvedValue({ ok: true, model: 'claude-opus-5-5' });
  provider.read.mockReset();
  evidence.docs = 'ok';
});
afterAll(() => {
  for (const name of ENV) delete process.env[name];
  realFs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('run readings settings routes', () => {
  it('GET / answers off and unconfigured on a fresh install', async () => {
    const res = await request(app).get(BASE);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: false, enabled: false, api_key_set: false, model: 'claude-opus-5-5' });
  });

  it('POST / saves, and no answer ever carries the key', async () => {
    const saved = await request(app).post(BASE).send({ api_key: KEY, enabled: true, daily_limit: 25 });
    expect(saved.status).toBe(200);
    expect(saved.body.settings).toMatchObject({ configured: true, enabled: true, api_key_set: true, daily_limit: 25 });
    const got = await request(app).get(BASE);
    expect(JSON.stringify([saved.body, got.body])).not.toContain(KEY);
    expect(realFs.readFileSync(FILE, 'utf8')).not.toContain(KEY);
  });

  it('POST / refuses to switch readings on without a key', async () => {
    const res = await request(app).post(BASE).send({ enabled: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/API key is required/);
  });

  it.each([
    [{ model: 'gpt-4' }],
    [{ model: 'claude-opus-5-5\nX-Injected: 1' }],
    [{ api_key: 'short' }],
    [{ api_key: `${KEY} with spaces` }],
    [{ daily_limit: 0 }],
    [{ daily_limit: 5001 }],
    [{ enabled: 'yes' }],
  ])('POST / refuses %j', async (body) => {
    expect((await request(app).post(BASE).send(body)).status).toBe(400);
    expect(realFs.existsSync(FILE)).toBe(false);
  });

  it('POST / is refused while the environment supplies the key', async () => {
    process.env.RUN_READINGS_API_KEY = KEY;
    const post = await request(app).post(BASE).send({ enabled: true });
    expect(post.status).toBe(400);
    expect(post.body.error).toMatch(/environment variables/);
    expect(realFs.existsSync(FILE)).toBe(false);
    expect((await request(app).get(BASE)).body).toMatchObject({ env_configured: true, configured: true, enabled: false, saved_section: false });
  });

  it('the environment comes before a key saved earlier, and DELETE / then removes only the saved one', async () => {
    await request(app).post(BASE).send({ api_key: 'sk-saved-key-0123456789abcdef0123456789', enabled: true });
    Object.assign(process.env, { RUN_READINGS_API_KEY: KEY, RUN_READINGS_ENABLED: 'false' });
    // Off, whatever the card saved.
    expect((await request(app).get(BASE)).body).toMatchObject({ env_configured: true, enabled: false, saved_section: true });
    expect((await request(app).get(`${BASE}/status`)).body.enabled).toBe(false);
    expect((await request(app).delete(BASE)).status).toBe(200);
    expect((await request(app).get(BASE)).body).toMatchObject({ env_configured: true, configured: true, saved_section: false });
    expect(JSON.parse(realFs.readFileSync(FILE, 'utf8')).run_readings).toBeUndefined();
  });

  it('DELETE / removes the key and the switch', async () => {
    await request(app).post(BASE).send({ api_key: KEY, enabled: true });
    expect((await request(app).delete(BASE)).status).toBe(200);
    expect((await request(app).get(BASE)).body).toMatchObject({ configured: false, enabled: false, api_key_set: false });
  });

  it('every write needs integrations:write, every read integrations:read', async () => {
    who.denied = ['integrations:write'];
    expect((await request(app).post(BASE).send({ api_key: KEY })).status).toBe(403);
    expect((await request(app).delete(BASE)).status).toBe(403);
    expect((await request(app).post(`${BASE}/test`).send({ api_key: KEY })).status).toBe(403);
    expect((await request(app).get(BASE)).status).toBe(200);
    who.denied = ['integrations:read'];
    for (const path of ['', '/status', '/preview']) expect((await request(app).get(BASE + path)).status).toBe(403);
    expect(provider.made).toHaveLength(0);
  });

  it('is read-only from an organization account under REQUIRE_ORG_ISOLATION=true', async () => {
    process.env.REQUIRE_ORG_ISOLATION = 'true';
    who.org = 'org_a';
    for (const res of [
      await request(app).post(BASE).send({ api_key: KEY }),
      await request(app).delete(BASE),
      await request(app).post(`${BASE}/test`).send({ api_key: KEY }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/RUN_READINGS_\*/);
    }
    expect(realFs.existsSync(FILE)).toBe(false);
    expect(provider.made).toHaveLength(0);
    expect((await request(app).get(BASE)).status).toBe(200);
  });
});

describe('POST /test', () => {
  it('checks a typed key with the typed model and asks for no reading', async () => {
    const res = await request(app).post(`${BASE}/test`).send({ api_key: KEY, model: 'claude-sonnet-5-5' });
    expect(res.body).toEqual({ success: true, model: 'claude-opus-5-5' });
    expect(provider.made).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-5-5', api_key: KEY }]);
    expect(provider.read).not.toHaveBeenCalled();
    // A test saves nothing.
    expect(realFs.existsSync(FILE)).toBe(false);
  });

  it('checks the saved key when none is typed', async () => {
    await request(app).post(BASE).send({ api_key: KEY });
    await request(app).post(`${BASE}/test`).send({});
    expect(provider.made).toEqual([{ provider: 'anthropic', model: 'claude-opus-5-5', api_key: KEY }]);
  });

  it('answers the provider refusal as a failed test, not as an error of the console', async () => {
    provider.check.mockResolvedValue({ ok: false, error: 'The provider refused the API key' });
    const res = await request(app).post(`${BASE}/test`).send({ api_key: KEY });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: false, error: 'The provider refused the API key' });
  });

  it('asks for a key when there is none', async () => {
    const res = await request(app).post(`${BASE}/test`).send({});
    expect(res.body).toEqual({ success: false, error: 'Enter an API key to test' });
    expect(provider.made).toHaveLength(0);
  });
});

describe('GET /status', () => {
  const reading = (task: string, org: string, status: 'read' | 'refused' | 'failed') => insertReading({
    task_id: task, org_id: org, identity: `v1:m:${task}`, judge_version: 'v1', provider: 'anthropic', model: 'claude-opus-5-5',
    served_by: null, status, detail: null, rule_state: 'unprotected', answer: null, checked: null, pack: '{}', names: '{}',
    usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 1 }, batch: false, created_at: new Date().toISOString(),
  });

  it('counts the last 24 hours and reports the last pass', async () => {
    await request(app).post(BASE).send({ api_key: KEY, enabled: true });
    reading('t1', 'org_a', 'read');
    reading('t2', 'org_a', 'refused');
    reading('t3', 'org_b', 'failed');
    setMeta('last_pass', JSON.stringify({ at: '2026-12-19T12:00:00.000Z', error: 'The provider refused the API key' }));
    const res = await request(app).get(`${BASE}/status`);
    expect(res.body).toMatchObject({
      enabled: true, daily_limit: 300, last_pass_at: '2026-12-19T12:00:00.000Z', last_error: 'The provider refused the API key',
      last_24h: { read: 1, refused: 1, failed: 1, watched: 0, in_batches: 0, input_tokens: 300, output_tokens: 30, cache_read_tokens: 15, cache_write_tokens: 3 },
    });
  });

  it("counts only the caller's organization", async () => {
    reading('t1', 'org_a', 'read');
    reading('t3', 'org_b', 'failed');
    who.org = 'org_a';
    expect((await request(app).get(`${BASE}/status`)).body.last_24h).toMatchObject({ read: 1, failed: 0, input_tokens: 100 });
  });

  it('carries no reading, no pack and no name', async () => {
    reading('t1', 'org_a', 'read');
    const body = JSON.stringify((await request(app).get(`${BASE}/status`)).body);
    for (const word of ['answer', 'pack', 'names', 'checked']) expect(body).not.toContain(word);
  });

  it('refuses a caller with no organization under REQUIRE_ORG_ISOLATION=true', async () => {
    process.env.REQUIRE_ORG_ISOLATION = 'true';
    expect((await request(app).get(`${BASE}/status`)).status).toBe(403);
    expect((await request(app).get(`${BASE}/preview`)).status).toBe(403);
  });
});

describe('GET /preview', () => {
  it('shows what a reading of the newest finished run would send, names replaced, and sends nothing', async () => {
    finishedRun('task-old', 'org_a', 90);
    finishedRun('task-new', 'org_a', 10);
    const res = await request(app).get(`${BASE}/preview`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, judge: 'v1', model: 'claude-opus-5-5', run: { task_id: 'task-new', test_name: 'Test of org_a' } });
    expect(res.body.instructions).toContain('evidence');
    expect(res.body.evidence).toContain('HOST-1');
    expect(res.body.evidence).not.toContain('WS-014');
    expect(res.body.evidence).not.toContain('alice');
    expect(res.body.names_replaced).toBeGreaterThan(0);
    // The table of real names is not part of the answer.
    expect(JSON.stringify(res.body)).not.toContain('WS-014');
    expect(provider.made).toHaveLength(0);
  });

  it("shows only the caller's organization's run", async () => {
    finishedRun('task-a', 'org_a', 60);
    finishedRun('task-b', 'org_b', 5);
    who.org = 'org_a';
    expect((await request(app).get(`${BASE}/preview`)).body.run.task_id).toBe('task-a');
    who.org = 'org_c';
    expect((await request(app).get(`${BASE}/preview`)).body).toEqual({ available: false, reason: 'no_run' });
  });

  it('never previews a cyber-hygiene bundle', async () => {
    finishedRun('task-h', 'org_a', 5, 'cyber-hygiene');
    expect((await request(app).get(`${BASE}/preview`)).body).toEqual({ available: false, reason: 'no_run' });
  });

  it('says so when the evidence cannot be read', async () => {
    finishedRun('task-a', 'org_a', 5);
    evidence.docs = 'unavailable';
    expect((await request(app).get(`${BASE}/preview`)).body).toEqual({ available: false, reason: 'evidence_unavailable' });
  });
});
