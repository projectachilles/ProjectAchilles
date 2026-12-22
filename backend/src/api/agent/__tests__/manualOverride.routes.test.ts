import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';
import type Database from 'better-sqlite3';

// Changing a run's verdict by hand: the real routes, rules, store and writer
// against an in-memory database and a results store in memory. Who is asking
// is replaced, and so are the two switches (both off in the real module).
const tmpHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'manual-overrides-'));
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const overrides = { homedir: () => tmpHome };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const SESSION = { userId: 'user_ana', tokenType: 'session_token' };
const who = vi.hoisted(() => ({
  org: undefined as string | undefined,
  denied: [] as string[],
  auth: { userId: 'user_ana', tokenType: 'session_token' } as Record<string, unknown>,
  cookie: false,
  cookieLive: true,
}));
vi.mock('../../../services/auth/sessions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/auth/sessions.js')>()),
  sessionRowIsLive: () => who.cookieLive,
}));
vi.mock('../../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, res: any, next: any) => {
    req.auth = { ...who.auth, orgId: who.org };
    if (who.cookie) res.locals.oidcSession = { cookieValue: 'cookie' };
    next();
  },
  getUserOrgId: (auth: any) => auth?.orgId,
  getUserId: (auth: any) => auth?.userId,
  validateRequestOrgId: () => undefined,
  hasRequestPermission: () => true,
  requirePermission: (...perms: string[]) => (_req: any, res: any, next: any) => {
    if (perms.some((p) => who.denied.includes(p))) { res.status(403).json({ success: false, error: 'Insufficient permissions' }); return; }
    next();
  },
}));

const gate = vi.hoisted(() => ({ manual: true, confirm: false }));
vi.mock('../../../services/readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/readings/config.js')>()),
  confirmationAvailable: () => gate.confirm,
  manualOverridesAvailable: () => gate.manual,
  overridesHonoured: () => gate.confirm || gate.manual,
}));

vi.mock('../../../services/identity/directory.js', () => ({
  getIdentityDirectory: () => ({ getUser: async (id: string) => ({ id, name: 'Ana Ruiz', email: 'ana@example.test' }) }),
}));
vi.mock('../../../services/agent/test-catalog.service.js', () => ({ getTestMetadata: () => null }));
vi.mock('../../../services/agent/results.service.js', () => ({ ingestResult: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../services/agent/ingestionWorker.service.js', () => ({ retryPendingIngestions: vi.fn() }));

const { createFakeResultsStore } = await import('../../../services/readings/__tests__/helpers/fakeResultsStore.js');
const es = createFakeResultsStore();
vi.mock('../../../services/analytics/settings.js', () => ({
  SettingsService: class {
    isConfigured() { return es.state.configured; }
    getSettings() { return es.settings; }
  },
}));
vi.mock('../../../services/analytics/sharedClient.js', () => ({ getSharedEsClient: () => es.client }));

let testDb: Database.Database;
vi.mock('../../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { createTestDatabase, insertTestAgent, insertTestTask } = await import('../../../__tests__/helpers/db.js');
const { adminTasksRouter } = await import('../tasks.routes.js');
const { default: readingsRoutes } = await import('../../readings.routes.js');
const { errorHandler } = await import('../../../middleware/error.middleware.js');
const { requireClerkAuth } = await import('../../../middleware/clerk.middleware.js');
const { insertOverride, MANUAL_OFF } = await import('../../../services/readings/store.js');

const app = express();
app.use(express.json());
// The server signs the caller in before the admin routes; the readings router does it itself.
app.use('/admin', requireClerkAuth(), adminTasksRouter);
app.use('/api/integrations/run-readings', readingsRoutes);
app.use(errorHandler);

const REASON = 'The indicator blocks the tunnel; Defender showed it in the timeline.';
// The dispatched test's own bundle (`test-uuid-001` is the helper's task), so it is filed as one document per stage.
const STAGED = { exit_code: 101, bundle_results: { bundle_id: 'test-uuid-001', controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999 }] } };
const ALERTED = { is_bundle_control: true, category: 'intel-driven', defender_detected: true };

let seq = 0;
/** A finished run with its result documents, as ingestion files them. */
function seed(result: any, fields: Record<string, unknown>, over: { org?: string; category?: string; status?: string } = {}): string {
  seq += 1;
  const task = `task-${seq}`;
  const org = over.org ?? 'org-001';
  if (!testDb.prepare('SELECT 1 FROM agents WHERE id = ?').get(`agent-${org}`)) insertTestAgent(testDb, { id: `agent-${org}`, org_id: org, hostname: 'WS-014' });
  insertTestTask(testDb, { id: task, agent_id: `agent-${org}`, org_id: org, type: 'execute_test', status: over.status ?? 'completed' });
  testDb.prepare('UPDATE tasks SET result = ? WHERE id = ?').run(JSON.stringify(result), task);
  if (over.category) testDb.prepare("UPDATE tasks SET payload = json_set(payload, '$.metadata.category', ?) WHERE id = ?").run(over.category, task);
  const controls = result?.bundle_results?.bundle_id === 'test-uuid-001' ? result.bundle_results.controls as Array<{ control_id: string; exit_code: number }> : null;
  if (controls) for (const c of controls) es.put(`${task}::${c.control_id}`, c.exit_code, fields);
  else if (result) es.put(task, result.exit_code, { ...fields, is_bundle_control: undefined });
  return task;
}
/** A multi-stage run the rules read as Detected: stage 1 ran, stage 2 did not complete, Defender named the run. */
const detectedRun = (over = {}) => seed(STAGED, ALERTED, over);
/** A single-binary run that ran to the end with nothing naming it: Unprotected. */
const ranRun = () => seed({ exit_code: 101 }, { category: 'intel-driven' });

const options = (task: string) => request(app).get(`/admin/tasks/${task}/override-options`);
const change = (task: string, body: Record<string, unknown>) => request(app).post(`/admin/tasks/${task}/override`).send(body);
/** Make the change the options offer, with what they showed. */
async function make(task: string, to: string, stage = 0, reason = REASON) {
  const shown = (await options(task)).body.data;
  return change(task, { from: shown.from, to, stage, evidence: shown.evidence, reason });
}
const rows = () => testDb.prepare('SELECT * FROM run_verdict_overrides ORDER BY id').all() as Array<Record<string, unknown>>;

beforeEach(() => {
  process.env.ENCRYPTION_SECRET = 'test-encryption-secret-that-is-at-least-32-chars-long';
  realFs.rmSync(realPath.join(tmpHome, '.projectachilles'), { recursive: true, force: true });
  testDb = createTestDatabase();
  who.org = 'org-001';
  who.denied = [];
  who.auth = { ...SESSION };
  who.cookie = false;
  who.cookieLive = true;
  gate.manual = true;
  gate.confirm = false;
  es.docs.clear();
  Object.assign(es.state, { configured: true, failSearch: false, failBulk: false, beforeBulk: null });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => realFs.rmSync(tmpHome, { recursive: true, force: true }));

describe('the switch', () => {
  it('refuses the options and the change while the install has it off, stores nothing, and still answers the run\'s override', async () => {
    gate.manual = false;
    const task = detectedRun();
    expect((await options(task)).body).toEqual({ success: false, error: MANUAL_OFF });
    const res = await change(task, { from: 'detected', to: 'prevented', stage: 2, evidence: {}, reason: REASON });
    expect([res.status, res.body.error]).toEqual([409, MANUAL_OFF]);
    expect(rows()).toEqual([]);
    expect((await request(app).get(`/admin/tasks/${task}/override`)).body).toEqual({ success: true, data: null, counted: false });
    gate.confirm = true;
    expect((await request(app).get(`/admin/tasks/${task}/override`)).body.counted).toBe(true);
    gate.confirm = false;
  });

  it('writes a row of one source only while that source is switched on', () => {
    const row = {
      task_id: 't', org_id: null, kind: 'weaker', stage: 0, control_id: null, from_state: 'detected' as const, to_state: 'unprotected' as const,
      reason: REASON, test: '', host: '', snapshot: '{}', confirmed_by: 'u', confirmed_by_name: null, confirmed_at: '2026-12-21T10:00:00.000Z', projection_docs: null,
    };
    // Manual on, confirming off: a reading's row is refused.
    expect(() => insertOverride({ ...row, source: 'reading', reading_id: 1 })).toThrow('Confirming proposals is not switched on for this install');
    // A manual row has no reading, and a reading's row has one.
    expect(() => insertOverride({ ...row, source: 'manual', reading_id: 7 })).toThrow(/no reading/);
    gate.manual = false;
    gate.confirm = true;
    expect(() => insertOverride({ ...row, source: 'manual', reading_id: 0 })).toThrow(MANUAL_OFF);
  });
});

describe('what a person is offered', () => {
  it('offers on a Detected multi-stage run: a stop on the stage that did not complete, and Unprotected', async () => {
    const task = detectedRun();
    const res = await options(task);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      from: 'detected',
      stages: [
        { number: 1, control_id: 'S1', exit_code: 101, report: 'ran' },
        { number: 2, control_id: 'S2', exit_code: 999, report: 'did_not_complete' },
      ],
      // No stop on stage 1 (it ran to the end), never Protected, and no verdict is not what the exit codes give.
      targets: [{ to: 'prevented', kind: 'stopped_by_control', stage: 2 }, { to: 'unprotected', kind: 'weaker', stage: 0 }],
      evidence: { [`${task}::S1`]: ['defender_detected'], [`${task}::S2`]: ['defender_detected'] },
    });
    expect(res.body.data.why).toBeUndefined();
  });

  it('offers Detected on an Unprotected run, and no lowering: there is no credit to take away', async () => {
    const task = ranRun();
    expect((await options(task)).body.data).toMatchObject({ from: 'unprotected', targets: [{ to: 'detected', kind: 'alert_detected', stage: 0 }] });
  });

  it('says why when nothing can be changed: a run blocked by its own exit code', async () => {
    const task = seed({ exit_code: 126 }, { category: 'intel-driven' });
    const data = (await options(task)).body.data;
    expect(data).toMatchObject({ from: 'protected', targets: [], why: 'No change the rules allow is possible for this run' });
  });

  it('refuses a cyber-hygiene result, a run still going, a run with no result document, and another organization\'s run', async () => {
    expect((await options(seed(STAGED, ALERTED, { category: 'cyber-hygiene' }))).body.error).toBe('A cyber-hygiene result has no verdict to change');
    expect((await options(seed(STAGED, ALERTED, { status: 'executing' }))).body.error).toBe('Only a finished run has a verdict to change');
    expect((await options(seed(null, {}, { status: 'failed' }))).body.error)
      .toBe('The run has no result in the analytics store, so there is nothing for a confirmation to change');
    const other = detectedRun({ org: 'org-002' });
    expect((await options(other)).status).toBe(404);
  });

  it('needs the permission', async () => {
    who.denied = ['analytics:verdicts:override'];
    expect((await options(detectedRun())).status).toBe(403);
  });
});

describe('making the change', () => {
  it('records who, when, why and what the person was shown, and writes it on the run\'s documents', async () => {
    const task = detectedRun();
    const res = await make(task, 'prevented', 2);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      source: 'manual', task_id: task, test: 'Test Name', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
      from: 'detected', to: 'prevented', reason: REASON, confirmed: { by: 'Ana Ruiz' }, revoked: null, effect: 'in_effect',
      snapshot: {
        source: 'manual',
        stages: [{ number: 1, control_id: 'S1', exit_code: 101, report: 'ran' }, { number: 2, control_id: 'S2', exit_code: 999, report: 'did_not_complete' }],
        evidence: { [`${task}::S1`]: ['defender_detected'], [`${task}::S2`]: ['defender_detected'] },
      },
    });
    expect(rows()).toMatchObject([{ source: 'manual', reading_id: 0, task_id: task, control_id: 'S2', confirmed_by: 'user_ana' }]);
    // The stage's document carries the stop; its sibling only the override's id.
    expect(es.fields(`${task}::S2`)).toMatchObject({ confirmed_stage_prevented: true, confirmed_override_id: 1 });
    expect(es.fields(`${task}::S1`).confirmed_stage_prevented).not.toBe(true);
    // The run's override, for its detail line.
    expect((await request(app).get(`/admin/tasks/${task}/override`)).body.data).toMatchObject({ source: 'manual', to: 'prevented', confirmed: { by: 'Ana Ruiz' } });
    // A second change waits for a revocation.
    expect((await options(task)).body.error).toBe('This run already has an override in effect. Revoke it first.');
  });

  it('lowers a Detected run to Unprotected by setting the EDR\'s evidence aside', async () => {
    const task = detectedRun();
    const res = await make(task, 'unprotected');
    expect([res.status, res.body.data?.kind]).toEqual([201, 'weaker']);
    expect(es.fields(`${task}::S2`)).toMatchObject({ confirmed_not_prevented: true, confirmed_not_detected: true });
    // Defender's own flag stays as Defender wrote it.
    expect(es.fields(`${task}::S2`).defender_detected).toBe(true);
  });

  it('refuses a change when the run reads otherwise than the person was shown', async () => {
    const task = detectedRun();
    const shown = (await options(task)).body.data;
    const res = await change(task, { from: 'unprotected', to: 'prevented', stage: 2, evidence: shown.evidence, reason: REASON });
    expect([res.status, res.body.error]).toEqual([409, 'The run reads differently now than when you opened it. Open it again.']);
    expect(rows()).toEqual([]);
  });

  it('refuses a change when an EDR reported something new while the form was open', async () => {
    const task = detectedRun();
    const shown = (await options(task)).body.data;
    es.put(`${task}::S2`, 999, { ...ALERTED, defender_stage_detected: true });
    const res = await change(task, { from: shown.from, to: 'unprotected', stage: 0, evidence: shown.evidence, reason: REASON });
    expect([res.status, res.body.error]).toEqual([409, 'The EDRs reported something new on this run since you opened it. Open it again to see it.']);
    expect(rows()).toEqual([]);
  });

  it('refuses what the rules do not allow: a stop on a stage that ran, Protected, and no verdict here', async () => {
    const task = detectedRun();
    const shown = (await options(task)).body.data;
    for (const [to, stage] of [['prevented', 1], ['protected', 0], ['none', 0], ['detected', 0]] as const) {
      const res = await change(task, { from: shown.from, to, stage, evidence: shown.evidence, reason: REASON });
      expect([to, res.status, res.body.error]).toEqual([to, 409, 'This change is not one the rules allow for this run']);
    }
    expect(rows()).toEqual([]);
  });

  it('takes a signed-in session only, with a reason of at least 10 characters', async () => {
    const task = detectedRun();
    const shown = (await options(task)).body.data;
    const body = { from: shown.from, to: 'prevented', stage: 2, evidence: shown.evidence };
    expect((await change(task, { ...body, reason: '  short  ' })).status).toBe(400);
    who.auth = { userId: 'apikey_1', tokenType: 'api_key' };
    expect((await change(task, { ...body, reason: REASON })).status).toBe(403);
    who.auth = { ...SESSION };
    who.cookie = true;
    who.cookieLive = false;
    expect((await change(task, { ...body, reason: REASON })).status).toBe(401);
    expect(rows()).toEqual([]);
  });

  it('is revoked like a confirmed override, also with every switch off, and the run can then be changed again', async () => {
    const task = detectedRun();
    const id = (await make(task, 'prevented', 2)).body.data.id as number;
    gate.manual = false;
    const revoked = await request(app).post(`/api/integrations/run-readings/overrides/${id}/revoke`).send({ reason: 'Wrong stage: the block was on stage 1.' });
    expect(revoked.status).toBe(200);
    expect(revoked.body.data).toMatchObject({ source: 'manual', revoked: { by: 'Ana Ruiz' } });
    expect(es.fields(`${task}::S2`).confirmed_stage_prevented).not.toBe(true);
    gate.manual = true;
    expect((await make(task, 'unprotected')).status).toBe(201);
  });
});
