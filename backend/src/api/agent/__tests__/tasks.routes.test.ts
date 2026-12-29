import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent, insertTestTask } from '../../../__tests__/helpers/db.js';
import '../../../__tests__/helpers/clerk-mock.js';

let testDb: Database.Database;

vi.mock('../../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});

// Mock fs and os for createTasks dependency (reads build metadata from disk).
// vi.hoisted lifts the mock fns into hoist scope so the fs mock factory below
// can reference them safely. Without this, since the database mock now uses
// importOriginal() and triggers a real `import fs` chain at hoist time, these
// consts would be in TDZ when the fs mock factory runs.
const { mockExistsSync, mockReadFileSync, mockStatSync } = vi.hoisted(() => ({
  mockExistsSync: vi.fn().mockReturnValue(true),
  mockReadFileSync: vi.fn(),
  mockStatSync: vi.fn().mockReturnValue({ size: 1024 }),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  const overrides = {
    existsSync: mockExistsSync,
    readFileSync: mockReadFileSync,
    statSync: mockStatSync,
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const overrides = { homedir: () => '/mock-home' };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

vi.mock('../../../services/agent/test-catalog.service.js', () => ({
  getTestMetadata: () => null,
}));

// Mock results ingestion (sync attempt path in POST /tasks/:id/result)
vi.mock('../../../services/agent/results.service.js', () => ({
  ingestResult: vi.fn().mockResolvedValue(undefined),
}));

// Mock the ingestion retry worker so the admin endpoint test is hermetic.
vi.mock('../../../services/agent/ingestionWorker.service.js', () => ({
  retryPendingIngestions: vi.fn(),
}));


vi.mock('../../../services/notices/userLabel.js', () => ({
  resolveUserLabel: async (id: string) => (id === 'user_jane' ? 'Jane Doe (jane@example.com)' : id),
}));

const { agentTasksRouter, adminTasksRouter, TEST_RECENCY_MAX_PER_MINUTE, TASK_ACTIVITY_MAX_PER_MINUTE } = await import('../tasks.routes.js');
const { errorHandler } = await import('../../../middleware/error.middleware.js');

/**
 * Create Express app with both agent and admin routes.
 * Agent routes get a middleware that injects req.agent (simulating requireAgentAuth).
 */
function createApp() {
  const app = express();
  app.use(express.json());

  // Agent routes: inject req.agent to simulate requireAgentAuth middleware
  app.use('/agent', (req, _res, next) => {
    req.agent = {
      id: 'agent-001',
      org_id: 'org-001',
      hostname: 'test-host',
      os: 'linux',
      arch: 'amd64',
      status: 'active',
    } as any;
    next();
  }, agentTasksRouter);

  // Admin routes: Clerk auth is mocked by the clerk-mock helper import
  app.use('/admin', adminTasksRouter);
  app.use(errorHandler);
  return app;
}

function setupFsMocks() {
  mockExistsSync.mockReturnValue(true);
  mockReadFileSync.mockImplementation((p: string) => {
    if (typeof p === 'string' && p.endsWith('build-meta.json')) {
      return JSON.stringify({ binary_name: 'test-binary.exe', filename: 'test-binary.exe' });
    }
    return Buffer.from('fake-binary-content');
  });
  mockStatSync.mockReturnValue({ size: 2048 });
}

const SECRET_TASK_PAYLOAD = JSON.stringify({
  test_uuid: '5ec2e700-0000-4000-8000-000000000001',
  test_name: 'Credentialed Test',
  binary_name: 'secret-test.exe',
  binary_sha256: 'abc123',
  binary_size: 1024,
  execution_timeout: 300,
  arguments: [],
  metadata: {
    category: 'identity',
    subcategory: 'identity-tenant',
    techniques: [],
    tactics: [],
    threat_actor: '',
    target: [],
    complexity: '',
    tags: [],
    score: null,
    integrations: ['azure'],
  },
  env_vars: {
    AZURE_TENANT_ID: 'tenant-id',
    AZURE_CLIENT_ID: 'client-id',
    AZURE_CLIENT_SECRET: 'client-secret',
  },
});

function expectAdminPayloadRedacted(payload: Record<string, unknown>) {
  expect(payload).not.toHaveProperty('env_vars');
  expect(payload.test_name).toBe('Credentialed Test');
}

function expectAdminTaskRedacted(task: { payload: Record<string, unknown> }) {
  expectAdminPayloadRedacted(task.payload);
}

describe('tasks routes', () => {
  beforeEach(() => {
    testDb = createTestDatabase();
    insertTestAgent(testDb, { id: 'agent-001' });
    setupFsMocks();
  });

  // ==========================================================================
  // Admin Routes (Clerk auth)
  // ==========================================================================

  describe('POST /admin/tasks', () => {
    it('creates tasks and returns 201 with task_ids array', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/admin/tasks')
        .send({
          org_id: 'org-001',
          agent_ids: ['agent-001'],
          test_uuid: '11111111-1111-4111-8111-111111111111',
          test_name: 'Test',
          binary_name: 'test.exe',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.task_ids).toHaveLength(1);
    });

    it('returns 400 when org_id is missing', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/admin/tasks')
        .send({
          agent_ids: ['agent-001'],
          test_uuid: '22222222-2222-4222-8222-222222222222',
          test_name: 'name',
          binary_name: 'bin.exe',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('returns 400 when agent_ids is missing', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/admin/tasks')
        .send({
          org_id: 'org-001',
          test_uuid: '22222222-2222-4222-8222-222222222222',
          test_name: 'name',
          binary_name: 'bin.exe',
        });

      expect(res.status).toBe(400);
    });

    it('returns 400 when agent_ids is empty', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/admin/tasks')
        .send({
          org_id: 'org-001',
          agent_ids: [],
          test_uuid: '22222222-2222-4222-8222-222222222222',
          test_name: 'name',
          binary_name: 'bin.exe',
        });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /admin/tasks', () => {
    it('returns paginated task list', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1' });
      insertTestTask(testDb, { id: 't2' });

      const res = await request(app).get('/admin/tasks');

      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(2);
      expect(res.body.data.tasks).toHaveLength(2);
    });

    it('filters by status query param', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1', status: 'pending' });
      insertTestTask(testDb, { id: 't2', status: 'completed' });

      const res = await request(app)
        .get('/admin/tasks')
        .query({ status: 'pending' });

      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(1);
      expect(res.body.data.tasks[0].id).toBe('t1');
    });

    it('filters by agent_id query param', async () => {
      const app = createApp();
      insertTestAgent(testDb, { id: 'agent-002' });
      insertTestTask(testDb, { id: 't1', agent_id: 'agent-001' });
      insertTestTask(testDb, { id: 't2', agent_id: 'agent-002' });

      const res = await request(app)
        .get('/admin/tasks')
        .query({ agent_id: 'agent-001' });

      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(1);
    });
  });

  describe('GET /admin/tasks/:id', () => {
    it('returns task by ID', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 'task-001' });

      const res = await request(app).get('/admin/tasks/task-001');

      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe('task-001');
    });

    it('returns 404 for nonexistent task', async () => {
      const app = createApp();

      const res = await request(app).get('/admin/tasks/nonexistent');

      expect(res.status).toBe(404);
    });
  });

  describe('GET /admin/tasks/:id/verdict', () => {
    const finish = (id: string, exit_code: number) =>
      testDb.prepare("UPDATE tasks SET status = 'completed', result = ? WHERE id = ?")
        .run(JSON.stringify({ exit_code, stdout: '', stderr: '', execution_duration_ms: 1 }), id);

    it('gives the verdict of a finished test, from exit codes alone when Analytics is not connected', async () => {
      insertTestTask(testDb, { id: 'task-001' });
      finish('task-001', 101);

      const res = await request(createApp()).get('/admin/tasks/task-001/verdict');

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ state: 'unprotected', edr_status: 'not_configured', in_analytics: false, run_key: null });
    });

    it('answers null for a task with no verdict yet', async () => {
      insertTestTask(testDb, { id: 'task-001' });

      const res = await request(createApp()).get('/admin/tasks/task-001/verdict');

      expect(res.status).toBe(200);
      expect(res.body.data).toBeNull();
    });

    it('returns 404 for nonexistent task', async () => {
      expect((await request(createApp()).get('/admin/tasks/nonexistent/verdict')).status).toBe(404);
    });
  });

  describe('GET /admin/tasks/:id/reading', () => {
    const ANSWER = {
      what_happened: 'Stage 1 ran on HOST-1 [E1]. Defender raised an alert [E2].',
      stages: [{ stage: 1, finding: 'stopped_by_control', evidence: ['E2'] }],
      cause_established: true,
      proposal: { kind: 'stopped_by_control', stage: 1, weaker_to: 'not_applicable', evidence: ['E2'], reason: 'PROPOSAL-REASON' },
    };
    const PACK = {
      items: [
        { id: 'E1', kind: 'test', title: 'The test', text: 'PACK-TEXT' },
        { id: 'E2', kind: 'alert', title: 'Defender alert on HOST-1', text: 'PACK-TEXT', in_run_window: true },
      ],
    };
    const storeReading = (taskId: string, org: string) =>
      testDb.prepare(`
        INSERT INTO run_readings (task_id, org_id, identity, judge_version, provider, model, status, rule_state, answer, checked, pack, names, created_at)
        VALUES (?, ?, 'v1:m:h', 'v1', 'anthropic', 'claude-opus-5-5', 'read', 'unprotected', ?, ?, ?, ?, '2026-12-19T10:00:00.000Z')
      `).run(taskId, org, JSON.stringify(ANSWER), JSON.stringify({ status: 'accepted', kind: 'stopped_by_control', to: 'prevented' }), JSON.stringify(PACK), JSON.stringify({ 'HOST-1': 'WS-014' }));
    const appAs = (auth: Record<string, unknown>) => {
      const app = express();
      app.use((req, _res, next) => {
        (req as any).auth = { userId: 'viewer', ...auth };
        next();
      });
      app.use('/admin', adminTasksRouter);
      app.use(errorHandler);
      return app;
    };

    it('gives the explanation of the run, and nothing else the reading holds', async () => {
      insertTestTask(testDb, { id: 'task-001' });
      storeReading('task-001', 'org-001');

      const res = await request(createApp()).get('/admin/tasks/task-001/reading');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        data: {
          state: 'read',
          text: 'Stage 1 ran on WS-014 [E1]. Defender raised an alert [E2].',
          cause_established: true,
          unsupported: false,
          cited: [{ id: 'E1', kind: 'test', title: 'The test' }, { id: 'E2', kind: 'alert', title: 'Defender alert on WS-014', in_run: true }],
          model: 'claude-opus-5-5',
          read_at: '2026-12-19T10:00:00.000Z',
        },
        // No settings file in these tests: readings are off, and a stored reading is still shown.
        enabled: false,
      });
      for (const hidden of ['PROPOSAL-REASON', 'stopped_by_control', 'prevented', 'accepted', 'PACK-TEXT', 'HOST-1']) {
        expect(res.text).not.toContain(hidden);
      }
    });

    it('answers null for a run with no reading', async () => {
      insertTestTask(testDb, { id: 'task-001' });

      const res = await request(createApp()).get('/admin/tasks/task-001/reading');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: null, enabled: false });
    });

    it('does not say a reading is on its way while readings are off', async () => {
      insertTestTask(testDb, { id: 'task-001' });
      testDb.prepare("INSERT INTO run_reading_queue (task_id, org_id, finished_at, next_check_at) VALUES ('task-001', 'org-001', ?, ?)")
        .run(new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());

      expect((await request(createApp()).get('/admin/tasks/task-001/reading')).body).toEqual({ success: true, data: null, enabled: false });
    });

    it('returns 404 for a task that does not exist, even when a reading of that id is stored', async () => {
      storeReading('gone', 'org-001');
      expect((await request(createApp()).get('/admin/tasks/gone/reading')).status).toBe(404);
    });

    it('returns 404 for another organization\'s task', async () => {
      insertTestAgent(testDb, { id: 'agent-b', org_id: 'org-002' });
      insertTestTask(testDb, { id: 't-other', agent_id: 'agent-b', org_id: 'org-002' });
      storeReading('t-other', 'org-002');

      const other = await request(appAs({ orgId: 'org-001' })).get('/admin/tasks/t-other/reading');
      expect(other.status).toBe(404);
      expect(other.text).not.toContain('WS-014');
      expect((await request(appAs({ orgId: 'org-002' })).get('/admin/tasks/t-other/reading')).body.data.state).toBe('read');
    });

    it('asks for the task and the Analytics read permissions, as the verdict does', () => {
      const permissionsOf = (path: string) => {
        const layer = (adminTasksRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.get);
        return layer.route.stack.flatMap((h: any) => h.handle.permissions ?? []);
      };
      expect(permissionsOf('/tasks/:id/reading')).toEqual(['endpoints:tasks:read', 'analytics:dashboards:read']);
      expect(permissionsOf('/tasks/:id/verdict')).toEqual(['endpoints:tasks:read', 'analytics:dashboards:read']);
    });
  });

  describe('POST /admin/tasks/:id/cancel', () => {
    it('cancels a pending task', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1', status: 'pending' });

      const res = await request(app).post('/admin/tasks/t1/cancel');

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('expired');
    });

    it('returns 400 for completed task', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1', status: 'completed' });

      const res = await request(app).post('/admin/tasks/t1/cancel');

      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /admin/tasks/:id/notes', () => {
    it('updates notes with 200', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1' });

      const res = await request(app)
        .patch('/admin/tasks/t1/notes')
        .send({ content: 'Test note' });

      expect(res.status).toBe(200);
      expect(res.body.data.notes).toBe('Test note');
    });

    it('returns 400 for missing content', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1' });

      const res = await request(app)
        .patch('/admin/tasks/t1/notes')
        .send({});

      expect(res.status).toBe(400);
    });

    it('returns 400 for non-string content', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1' });

      const res = await request(app)
        .patch('/admin/tasks/t1/notes')
        .send({ content: 123 });

      expect(res.status).toBe(400);
    });
  });

  describe('admin task credential redaction', () => {
    it('redacts env_vars from every task response while preserving agent dispatch', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 'secret-detail', payload: SECRET_TASK_PAYLOAD });
      insertTestTask(testDb, { id: 'secret-group', batch_id: 'secret-batch', payload: SECRET_TASK_PAYLOAD });
      insertTestTask(testDb, { id: 'secret-cancel', payload: SECRET_TASK_PAYLOAD });
      insertTestTask(testDb, { id: 'secret-notes', payload: SECRET_TASK_PAYLOAD });
      insertTestTask(testDb, { id: 'secret-retry', status: 'failed', payload: SECRET_TASK_PAYLOAD });

      const list = await request(app).get('/admin/tasks');
      expect(list.status).toBe(200);
      for (const task of list.body.data.tasks) expectAdminTaskRedacted(task);

      const grouped = await request(app).get('/admin/tasks/grouped');
      expect(grouped.status).toBe(200);
      const group = grouped.body.data.groups.find((entry: { batch_id: string }) => entry.batch_id === 'secret-batch');
      expect(group).toBeDefined();
      expectAdminPayloadRedacted(group.payload);
      for (const task of group.tasks) expectAdminTaskRedacted(task);

      const detail = await request(app).get('/admin/tasks/secret-detail');
      expect(detail.status).toBe(200);
      expectAdminTaskRedacted(detail.body.data);

      const cancelled = await request(app).post('/admin/tasks/secret-cancel/cancel');
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.data.status).toBe('expired');
      expectAdminTaskRedacted(cancelled.body.data);

      const noted = await request(app)
        .patch('/admin/tasks/secret-notes/notes')
        .send({ content: 'Reviewed' });
      expect(noted.status).toBe(200);
      expect(noted.body.data.notes).toBe('Reviewed');
      expectAdminTaskRedacted(noted.body.data);

      const retried = await request(app).post('/admin/tasks/secret-retry/retry');
      expect(retried.status).toBe(201);
      expect(retried.body.data.status).toBe('pending');
      expectAdminTaskRedacted(retried.body.data);

      insertTestTask(testDb, {
        id: 'secret-agent-dispatch',
        priority: 100,
        payload: SECRET_TASK_PAYLOAD,
      });
      const dispatched = await request(app).get('/agent/tasks');
      expect(dispatched.status).toBe(200);
      expect(dispatched.body.data.id).toBe('secret-agent-dispatch');
      expect(dispatched.body.data.payload.env_vars).toEqual({
        AZURE_TENANT_ID: 'tenant-id',
        AZURE_CLIENT_ID: 'client-id',
        AZURE_CLIENT_SECRET: 'client-secret',
      });
    });
  });

  // ==========================================================================
  // Agent Routes (Agent key auth)
  // ==========================================================================

  describe('GET /agent/tasks', () => {
    it('returns 204 when no pending tasks', async () => {
      const app = createApp();

      const res = await request(app).get('/agent/tasks');

      expect(res.status).toBe(204);
    });

    it('returns 200 with task data when pending task exists', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 'task-001', agent_id: 'agent-001', status: 'pending' });

      const res = await request(app).get('/agent/tasks');

      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe('task-001');
      expect(res.body.data.status).toBe('assigned');
    });
  });

  describe('PATCH /agent/tasks/:id/status', () => {
    it('updates status with valid transition', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1', agent_id: 'agent-001', status: 'assigned' });

      const res = await request(app)
        .patch('/agent/tasks/t1/status')
        .send({ status: 'downloading' });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('downloading');
    });

    it('returns 400 when status field is missing', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1', agent_id: 'agent-001', status: 'assigned' });

      const res = await request(app)
        .patch('/agent/tasks/t1/status')
        .send({});

      expect(res.status).toBe(400);
    });
  });

  describe('POST /agent/tasks/:id/result', () => {
    it('ingests the stored result, whose host and end were checked, not the request', async () => {
      const { ingestResult } = await import('../../../services/agent/results.service.js');
      vi.mocked(ingestResult).mockClear();
      insertTestAgent(testDb, { id: 'agent-002', hostname: 'VICTIM' });
      insertTestTask(testDb, { id: 't-host', agent_id: 'agent-001', status: 'executing' });
      const res = await request(createApp()).post('/agent/tasks/t-host/result').send({
        task_id: 't-host', test_uuid: 'test-uuid-001', exit_code: 101, stdout: '', stderr: '',
        started_at: '2099-01-01T00:00:00Z', completed_at: '2099-01-01T00:01:00Z', execution_duration_ms: 1,
        binary_sha256: 'abc', hostname: 'VICTIM', os: 'linux', arch: 'amd64',
      });
      expect(res.status).toBe(200);
      const [, ingested] = vi.mocked(ingestResult).mock.calls[0];
      expect(ingested.hostname).toBe('test-host');
      expect(Date.parse(ingested.completed_at)).toBeLessThanOrEqual(Date.now());
    });

    it('submits result for executing task', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1', agent_id: 'agent-001', status: 'executing' });

      const res = await request(app)
        .post('/agent/tasks/t1/result')
        .send({
          task_id: 't1',
          test_uuid: '00000000-0000-0000-0000-000000000000',
          exit_code: 0,
          stdout: 'Success',
          stderr: '',
          started_at: new Date().toISOString(),
          completed_at: new Date().toISOString(),
          execution_duration_ms: 500,
          binary_sha256: 'abc123',
          hostname: 'test-host',
          os: 'linux',
          arch: 'amd64',
        });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('completed');
    });

    it('returns 400 when exit_code is missing', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't1', agent_id: 'agent-001', status: 'executing' });

      const res = await request(app)
        .post('/agent/tasks/t1/result')
        .send({ stdout: 'no exit code' });

      expect(res.status).toBe(400);
    });

    it('sets es_ingested=1 when synchronous ingestion succeeds', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't-ok', agent_id: 'agent-001', status: 'executing', type: 'execute_test' });

      const { ingestResult } = await import('../../../services/agent/results.service.js');
      vi.mocked(ingestResult).mockResolvedValueOnce(undefined);

      await request(app)
        .post('/agent/tasks/t-ok/result')
        .send({
          task_id: 't-ok', test_uuid: '00000000-0000-0000-0000-000000000000',
          exit_code: 0, stdout: '', stderr: '',
          started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
          execution_duration_ms: 1, binary_sha256: 'x', hostname: 'h', os: 'linux', arch: 'amd64',
        })
        .expect(200);

      const row = testDb.prepare('SELECT es_ingested, ingest_attempts FROM tasks WHERE id = ?').get('t-ok') as { es_ingested: number; ingest_attempts: number };
      expect(row.es_ingested).toBe(1);
      expect(row.ingest_attempts).toBe(1);
    });

    it('returns 200 and queues for retry when ingestion throws (durable in SQLite)', async () => {
      const app = createApp();
      insertTestTask(testDb, { id: 't-fail', agent_id: 'agent-001', status: 'executing', type: 'execute_test' });

      const { ingestResult } = await import('../../../services/agent/results.service.js');
      vi.mocked(ingestResult).mockRejectedValueOnce(new Error('ES bulk had 3 per-item errors: mapper_parsing_exception'));

      const res = await request(app)
        .post('/agent/tasks/t-fail/result')
        .send({
          task_id: 't-fail', test_uuid: '00000000-0000-0000-0000-000000000000',
          exit_code: 101, stdout: '', stderr: '',
          started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
          execution_duration_ms: 1, binary_sha256: 'x', hostname: 'h', os: 'linux', arch: 'amd64',
        });

      // Critical: agent sees 200 even when ES failed. Data is durable in
      // tasks.result; the retry worker will drain the backlog.
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('completed');

      const row = testDb.prepare('SELECT es_ingested, ingest_attempts, result FROM tasks WHERE id = ?').get('t-fail') as { es_ingested: number; ingest_attempts: number; result: string };
      expect(row.es_ingested).toBe(0);
      expect(row.ingest_attempts).toBe(1);
      // Result is preserved so the worker can replay it
      expect(JSON.parse(row.result).exit_code).toBe(101);
    });
  });

  describe('POST /admin/ingestion/retry', () => {
    it('runs retryPendingIngestions and returns the report', async () => {
      const app = createApp();

      const { retryPendingIngestions } = await import('../../../services/agent/ingestionWorker.service.js');
      vi.mocked(retryPendingIngestions).mockResolvedValueOnce({
        attempted: 5,
        succeeded: 4,
        failed: 1,
        permanentlyFailed: 0,
      });

      const res = await request(app).post('/admin/ingestion/retry').send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        data: { attempted: 5, succeeded: 4, failed: 1, permanentlyFailed: 0 },
      });
      expect(retryPendingIngestions).toHaveBeenCalledTimes(1);
    });

    it('reports zero-attempted when nothing is pending', async () => {
      const app = createApp();

      const { retryPendingIngestions } = await import('../../../services/agent/ingestionWorker.service.js');
      vi.mocked(retryPendingIngestions).mockResolvedValueOnce({
        attempted: 0,
        succeeded: 0,
        failed: 0,
        permanentlyFailed: 0,
      });

      const res = await request(app).post('/admin/ingestion/retry').send({});

      expect(res.status).toBe(200);
      expect(res.body.data.attempted).toBe(0);
    });
  });

  describe('GET /admin/tasks/grouped breakdown', () => {
    const seedExit = (id: string, exit: number) =>
      testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, batch_id, completed_at, result)
        VALUES (?, 'agent-001', 'org-001', 'execute_test', 'completed', '{}', 'u', 604800, ?, datetime('now', '-1 day'), ?)
      `).run(id, id, JSON.stringify({ exit_code: exit, stdout: '', stderr: '', execution_duration_ms: 1 }));

    it('passes breakdown=exit:260 through', async () => {
      seedExit('x1', 260);
      seedExit('x2', 126);
      const res = await request(createApp()).get('/admin/tasks/grouped?breakdown=exit:260');
      expect(res.status).toBe(200);
      expect(res.body.data.groups.map((g: { batch_id: string }) => g.batch_id)).toEqual(['x1']);
    });

    it('lists a cyber-hygiene bundle under its own key, apart from an attack test with the same exit code', async () => {
      seedExit('attack', 101);
      testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, batch_id, completed_at, result)
        VALUES ('hygiene', 'agent-001', 'org-001', 'execute_test', 'completed', '{}', 'u', 604800, 'hygiene', datetime('now', '-1 day'), ?)
      `).run(JSON.stringify({
        exit_code: 101, stdout: '', stderr: '', execution_duration_ms: 1,
        bundle_results: { bundle_category: 'cyber-hygiene', controls: [{ control_id: 'CH-1', exit_code: 101 }] },
      }));
      const listed = async (key: string) =>
        (await request(createApp()).get(`/admin/tasks/grouped?breakdown=${key}`)).body.data.groups.map((g: { batch_id: string }) => g.batch_id);

      expect(await listed('hygiene:101')).toEqual(['hygiene']);
      expect(await listed('exit:101')).toEqual(['attack']);
    });

    it.each(['exit:3221225477', 'exit:-1073741819'])('accepts %s', async (key) => {
      seedExit('x1', Number(key.slice(5)));
      const res = await request(createApp()).get(`/admin/tasks/grouped?breakdown=${key}`);
      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(1);
    });

    it.each(['drop table', 'exit:12345678901', 'stage:', 'failed:nope'])('rejects %s', async (key) => {
      const res = await request(createApp()).get(`/admin/tasks/grouped?breakdown=${encodeURIComponent(key)}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Invalid breakdown' });
    });
  });

  describe('GET /admin/tasks/grouped results', () => {
    const controls = Array.from({ length: 60 }, (_, i) => ({
      control_id: `CH-${i}`,
      control_name: `Control ${i}`,
      validator: 'v',
      exit_code: i % 2 ? 126 : 101,
      compliant: i % 2 === 1,
      severity: 'high',
      category: 'c',
      subcategory: 's',
      techniques: ['T1059'],
      tactics: ['execution'],
      expected: 'expected '.repeat(30),
      actual: 'actual '.repeat(30),
      details: 'details '.repeat(30),
      skipped: false,
      error_message: '',
    }));
    const stored = {
      task_id: 'task-done',
      test_uuid: 'test-uuid-001',
      exit_code: 101,
      stdout: 'line of output\n'.repeat(400),
      stderr: 'a warning\n',
      started_at: '2026-11-25T10:00:00.000Z',
      completed_at: '2026-11-25T10:00:09.000Z',
      execution_duration_ms: 9000,
      binary_sha256: 'abc',
      hostname: 'test-host',
      os: 'linux',
      arch: 'amd64',
      bundle_results: { schema_version: '1', bundle_id: 'test-uuid-001', bundle_name: 'Bundle', bundle_category: 'cyber-hygiene', total_controls: 60, controls },
    };

    beforeEach(() => {
      insertTestTask(testDb, { id: 'task-done', status: 'completed', batch_id: 'b-done' });
      testDb.prepare('UPDATE tasks SET result = ?, completed_at = ? WHERE id = ?').run(JSON.stringify(stored), '2026-11-25 10:00:09', 'task-done');
      insertTestTask(testDb, { id: 'task-waiting', batch_id: 'b-waiting' });
    });

    type Body = { data: { groups: { batch_id: string; tasks: { id: string; payload: Record<string, unknown>; result: Record<string, unknown> | null }[] }[] } };
    const taskIn = (body: Body, id: string) => body.data.groups.flatMap((g) => g.tasks).find((t) => t.id === id)!;

    it('returns whole tasks unless asked otherwise', async () => {
      const res = await request(createApp()).get('/admin/tasks/grouped');
      expect(res.status).toBe(200);
      expect(taskIn(res.body, 'task-done').result).toEqual(stored);
      expect(taskIn(res.body, 'task-done').payload).toHaveProperty('metadata');

      const explicit = await request(createApp()).get('/admin/tasks/grouped?detail=full');
      expect(explicit.body).toEqual(res.body);
    });

    it('returns light tasks with detail=summary', async () => {
      const res = await request(createApp()).get('/admin/tasks/grouped?detail=summary');
      expect(res.status).toBe(200);
      const task = taskIn(res.body, 'task-done');

      expect(task.result).toEqual({
        summary: true,
        exit_code: 101,
        execution_duration_ms: 9000,
        bundle_results: { bundle_category: 'cyber-hygiene', control_counts: { evaluated: 60, compliant: 30 } },
      });
      expect(task.payload).toEqual({ test_uuid: 'test-uuid-001', test_name: 'Test Name', binary_name: 'test.exe', execution_timeout: 300 });
      expect(taskIn(res.body, 'task-waiting').result).toBeNull();
    });

    it('changes nothing but the payload and result of each task', async () => {
      const whole = await request(createApp()).get('/admin/tasks/grouped');
      const light = await request(createApp()).get('/admin/tasks/grouped?detail=summary');
      const tasksWithout = (body: Body) =>
        body.data.groups.map((g) => ({ ...g, tasks: g.tasks.map(({ payload: _p, result: _r, ...rest }) => rest) }));
      expect(tasksWithout(light.body)).toEqual(tasksWithout(whole.body));
      expect({ ...light.body.data, groups: null }).toEqual({ ...whole.body.data, groups: null });
    });

    it('never sends environment variables, light or whole', async () => {
      const payload = JSON.stringify({ test_uuid: 'test-uuid-001', test_name: 'Test Name', binary_name: 'test.exe', execution_timeout: 300, env_vars: { SECRET: 'do-not-send' } });
      testDb.prepare('UPDATE tasks SET payload = ? WHERE id = ?').run(payload, 'task-waiting');
      for (const query of ['', '?detail=summary']) {
        const res = await request(createApp()).get(`/admin/tasks/grouped${query}`);
        expect(res.text).not.toContain('do-not-send');
      }
    });

    it('is a small fraction of the size for a run of bundle results', async () => {
      const whole = await request(createApp()).get('/admin/tasks/grouped');
      const light = await request(createApp()).get('/admin/tasks/grouped?detail=summary');
      expect(light.text.length).toBeLessThan(whole.text.length / 20);
    });

    it('rejects an unknown value', async () => {
      const res = await request(createApp()).get('/admin/tasks/grouped?detail=tiny');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid detail');
    });

    it('the single-task route still returns the whole result, which the detail panel fetches', async () => {
      const res = await request(createApp()).get('/admin/tasks/task-done');
      expect(res.status).toBe(200);
      expect(res.body.data.result).toEqual(stored);
    });
  });

  describe('GET /admin/tasks/grouped requester', () => {
    it('names who requested each task instead of returning the raw id', async () => {
      testDb.prepare(
        `INSERT INTO api_keys (id, name, token_hash, key_prefix, scope, created_by) VALUES ('k1', 'CI pipeline', 'h', 'ak_', 'read-write', 'u')`,
      ).run();
      insertTestTask(testDb, { id: 't-key', batch_id: 'b-key', created_by: 'apikey:k1' });
      insertTestTask(testDb, { id: 't-none', batch_id: 'b-none', created_by: 'scheduler-legacy' });

      const res = await request(createApp()).get('/admin/tasks/grouped');
      expect(res.status).toBe(200);
      const byId = Object.fromEntries(
        res.body.data.groups.flatMap((g: { tasks: Array<{ id: string; created_by_label: string | null }> }) => g.tasks).map((t: { id: string; created_by_label: string | null }) => [t.id, t.created_by_label]),
      );
      expect(byId['t-key']).toBe('API key · CI pipeline');
      // Not a Clerk user id and not an API key: shown as stored.
      expect(byId['t-none']).toBe('scheduler-legacy');
    });
  });

  describe('GET /admin/tasks/grouped requester privacy', () => {
    function appAs(auth: Record<string, unknown>) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).auth = { userId: 'viewer', ...auth };
        next();
      });
      app.use('/admin', adminTasksRouter);
      app.use(errorHandler);
      return app;
    }
    const labels = (res: request.Response) =>
      Object.fromEntries(
        res.body.data.groups
          .flatMap((g: { tasks: Array<{ id: string; created_by_label: string | null }> }) => g.tasks)
          .map((t: { id: string; created_by_label: string | null }) => [t.id, t.created_by_label]),
      );

    beforeEach(() => {
      insertTestAgent(testDb, { id: 'agent-b', org_id: 'org-002' });
      insertTestTask(testDb, { id: 't-own', batch_id: 'b-own', org_id: 'org-001', created_by: 'user_jane' });
      insertTestTask(testDb, { id: 't-other', batch_id: 'b-other', agent_id: 'agent-b', org_id: 'org-002', created_by: 'user_jane' });
    });

    it('shows user admins the name and email; another org\'s tasks are not listed', async () => {
      const res = await request(appAs({ orgId: 'org-001' })).get('/admin/tasks/grouped');
      expect(res.status).toBe(200);
      expect(labels(res)['t-own']).toBe('Jane Doe (jane@example.com)');
      expect(labels(res)).not.toHaveProperty('t-other');
    });

    it('shows the name without the email to callers who cannot manage users', async () => {
      const res = await request(appAs({ orgId: 'org-001', deny: ['settings:users:manage'] })).get('/admin/tasks/grouped');
      expect(labels(res)['t-own']).toBe('Jane Doe');
    });
  });

  describe('GET /admin/tasks/grouped type filter', () => {
    beforeEach(() => {
      insertTestTask(testDb, { id: 'g-test', batch_id: 'bt', type: 'execute_test' });
      insertTestTask(testDb, { id: 'g-cmd', batch_id: 'bc', type: 'execute_command' });
      insertTestTask(testDb, { id: 'g-up1', batch_id: 'bu', type: 'update_agent' });
      insertTestTask(testDb, { id: 'g-up2', batch_id: 'bu', type: 'update_agent' });
      insertTestTask(testDb, { id: 'g-un', batch_id: 'bn', type: 'uninstall' });
    });
    const ids = (res: request.Response) =>
      res.body.data.groups.flatMap((g: { tasks: Array<{ id: string }> }) => g.tasks.map((t) => t.id)).sort();

    it('filters by several task types at once (Maintenance = updates + uninstalls)', async () => {
      const res = await request(createApp()).get('/admin/tasks/grouped').query({ type: 'update_agent,uninstall' });
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual(['g-un', 'g-up1', 'g-up2']);
    });

    it('still filters by a single type', async () => {
      const res = await request(createApp()).get('/admin/tasks/grouped').query({ type: 'execute_test' });
      expect(ids(res)).toEqual(['g-test']);
    });

    it('returns task counts per type, ignoring the type filter so every pill has a count', async () => {
      const res = await request(createApp()).get('/admin/tasks/grouped').query({ type: 'execute_test' });
      expect(res.body.data.type_counts).toEqual({ execute_test: 1, execute_command: 1, update_agent: 2, uninstall: 1 });
    });

    it('rejects an unknown task type', async () => {
      const res = await request(createApp()).get('/admin/tasks/grouped').query({ type: 'execute_test,drop_tables' });
      expect(res.status).toBe(400);
    });
  });
});


describe('GET /admin/tasks/test-recency', () => {
  const TEST_UUID = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    testDb = createTestDatabase();
    insertTestAgent(testDb, { id: 'agent-001' });
  });

  it('returns the last run of the test per agent', async () => {
    insertTestTask(testDb, {
      id: 'done',
      status: 'completed',
      payload: JSON.stringify({ test_uuid: TEST_UUID, test_name: 'T', binary_name: 't.exe' }),
    });
    testDb.prepare("UPDATE tasks SET completed_at = '2026-10-20 09:30:00' WHERE id = 'done'").run();

    const res = await request(createApp()).get(`/admin/tasks/test-recency?test_uuids=${TEST_UUID}`);
    expect(res.status).toBe(200);
    expect(res.body.data.runs).toEqual([
      { agent_id: 'agent-001', test_uuid: TEST_UUID, last_run_at: '2026-10-20T09:30:00Z', queued: false },
    ]);
    expect(res.body.data.agents).toEqual([
      { agent_id: 'agent-001', last_run_at: '2026-10-20T09:30:00Z', queued: false },
    ]);
  });

  it('returns only the any-test history without test_uuids', async () => {
    insertTestTask(testDb, { id: 'waiting', status: 'pending' });
    const res = await request(createApp()).get('/admin/tasks/test-recency');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      runs: [],
      agents: [{ agent_id: 'agent-001', last_run_at: null, queued: true }],
    });
  });

  it('rejects malformed ids', async () => {
    const bad = await request(createApp()).get("/admin/tasks/test-recency?test_uuids=abc' OR 1=1");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Invalid test_uuids');
  });

  // Keep this test last in the block: the limiter lives in the route module,
  // so its per-user count is shared by every test of this file.
  it('limits one user to a few requests per minute', async () => {
    const app = createApp();
    const statuses: number[] = [];
    for (let i = 0; i < TEST_RECENCY_MAX_PER_MINUTE + 1; i++) {
      statuses.push((await request(app).get('/admin/tasks/test-recency')).status);
    }
    expect(statuses[0]).toBe(200);
    const limited = await request(app).get('/admin/tasks/test-recency');
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ success: false, error: 'Too many requests, please try again later' });
    expect(statuses.filter((code) => code === 200).length).toBeLessThanOrEqual(TEST_RECENCY_MAX_PER_MINUTE);
    // Other task routes are not affected.
    expect((await request(app).get('/admin/tasks')).status).toBe(200);
  });
});

describe('the Tasks activity strip', () => {
  const at = (iso: string) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ');
  const total = (b: Record<string, number>) => b.unprotected + b.failed + b.noVerdict + b.inProgress + b.protected + b.completed;

  beforeEach(() => {
    testDb = createTestDatabase();
    insertTestAgent(testDb, { id: 'agent-001', hostname: 'HOST-1' });
  });

  describe('GET /admin/tasks/activity', () => {
    it('counts the last 30 days by local day, in the time zone asked for', async () => {
      insertTestTask(testDb, { id: 'today', status: 'completed', created_at: at(new Date().toISOString()) });

      const res = await request(createApp()).get('/admin/tasks/activity?tz=America/Santo_Domingo');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.interval).toBe('day');
      expect(res.body.data.timeZone).toBe('America/Santo_Domingo');
      expect(res.body.data.buckets.length).toBeGreaterThanOrEqual(30);
      expect(res.body.data.buckets.length).toBeLessThanOrEqual(32);
      // Local midnight in Santo Domingo is 04:00 UTC.
      expect(res.body.data.buckets[0].from).toMatch(/T04:00:00\.000Z$/);
      expect(res.body.data.buckets.reduce((n: number, b: Record<string, number>) => n + total(b), 0)).toBe(1);
    });

    it('cuts the days in UTC when no time zone is given', async () => {
      const res = await request(createApp()).get('/admin/tasks/activity');
      expect(res.status).toBe(200);
      expect(res.body.data.timeZone).toBe('UTC');
      expect(res.body.data.buckets[0].from).toMatch(/T00:00:00\.000Z$/);
    });

    it('follows the type pills and the search box', async () => {
      insertTestTask(testDb, { id: 'test', status: 'completed', created_at: at(new Date().toISOString()) });
      insertTestTask(testDb, { id: 'cmd', type: 'execute_command', status: 'completed', created_at: at(new Date().toISOString()), payload: JSON.stringify({ command: 'whoami' }) });
      const counted = async (query: string) =>
        (await request(createApp()).get(`/admin/tasks/activity?tz=UTC${query}`)).body.data.buckets.reduce((n: number, b: Record<string, number>) => n + total(b), 0);

      expect(await counted('')).toBe(2);
      expect(await counted('&type=execute_command')).toBe(1);
      expect(await counted('&type=update_agent,uninstall')).toBe(0);
      expect(await counted('&search=whoami')).toBe(1);
    });

    it.each([
      ['a zone the runtime does not know', '?tz=Mars/Olympus', 'Invalid tz'],
      ['an empty zone', '?tz=', 'Invalid tz'],
      ['a zone given twice', '?tz=UTC&tz=UTC', 'Invalid tz'],
      ['a task type the list does not have', '?type=execute_rm', 'Invalid task type'],
    ])('refuses %s', async (_name, query, error) => {
      const res = await request(createApp()).get(`/admin/tasks/activity${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error });
    });

    // Keep this test last in the block: the limiter lives in the route module,
    // so its per-user count is shared by every test of this file (the tests
    // above have used part of it).
    it('limits one user to a few requests per minute', async () => {
      expect(TASK_ACTIVITY_MAX_PER_MINUTE).toBe(20);
      const app = createApp();
      const statuses: number[] = [];
      for (let i = 0; i < TASK_ACTIVITY_MAX_PER_MINUTE + 1; i++) {
        statuses.push((await request(app).get('/admin/tasks/activity?tz=UTC')).status);
      }
      expect(statuses).toContain(429);
      expect(statuses.filter((code) => code === 200).length).toBeLessThan(TASK_ACTIVITY_MAX_PER_MINUTE);
      const limited = await request(app).get('/admin/tasks/activity?tz=UTC');
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ success: false, error: 'Too many requests, please try again later' });
      // The task list itself is not affected.
      expect((await request(app).get('/admin/tasks')).status).toBe(200);
    });
  });

  describe('GET /admin/tasks/grouped with a day', () => {
    const DAY = 'from=2026-11-26T04:00:00.000Z&to=2026-11-27T03:59:59.999Z';
    const ids = (body: { data: { groups: { tasks: { id: string }[] }[] } }) => body.data.groups.flatMap((g) => g.tasks.map((t) => t.id)).sort();

    it('lists the tasks created in it, both ends included', async () => {
      insertTestTask(testDb, { id: 'before', batch_id: 'b1', created_at: '2026-11-26 03:59:59' });
      insertTestTask(testDb, { id: 'first', batch_id: 'b2', created_at: '2026-11-26 04:00:00' });
      insertTestTask(testDb, { id: 'last', batch_id: 'b3', created_at: '2026-11-27 03:59:59' });
      insertTestTask(testDb, { id: 'after', batch_id: 'b4', created_at: '2026-11-27 04:00:00' });

      const res = await request(createApp()).get(`/admin/tasks/grouped?${DAY}`);

      expect(res.status).toBe(200);
      expect(ids(res.body)).toEqual(['first', 'last']);
      expect(res.body.data.total).toBe(2);
    });

    it.each([
      ['a start that is no date', 'from=yesterday'],
      ['an end that is no date', 'to=2026-13-45T00:00:00Z'],
      ['an end before its start', 'from=2026-11-27T00:00:00.000Z&to=2026-11-26T00:00:00.000Z'],
      ['a start given twice', 'from=2026-11-26T00:00:00.000Z&from=2026-11-27T00:00:00.000Z'],
      ['a date in a local form, read in the server\'s zone', 'from=11/26/2026'],
      ['a date without a time, read in the server\'s zone', 'from=2026-11-26'],
      ['a year past 9999', 'from=%2B010000-01-01T00:00:00.000Z'],
    ])('refuses %s', async (_name, query) => {
      const res = await request(createApp()).get(`/admin/tasks/grouped?${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Invalid date range' });
    });
  });
});
