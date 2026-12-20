import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';
import type Database from 'better-sqlite3';

// The review queue: the real settings service against a temp HOME, the real
// store and view against an in-memory database. Only who is asking is replaced.
const tmpHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'readings-proposals-'));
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
}));
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, _res: any, next: any) => { req.auth = { ...who.auth, orgId: who.org }; next(); },
  getUserOrgId: (auth: any) => auth?.orgId,
  getUserId: (auth: any) => auth?.userId,
  validateRequestOrgId: () => undefined,
  requirePermission: (...perms: string[]) => (_req: any, res: any, next: any) => {
    if (perms.some((p) => who.denied.includes(p))) { res.status(403).json({ success: false, error: 'Insufficient permissions' }); return; }
    next();
  },
}));

const directory = vi.hoisted(() => ({ fail: false }));
vi.mock('../../services/identity/directory.js', () => ({
  getIdentityDirectory: () => ({
    getUser: async (id: string) => {
      if (directory.fail) throw new Error('directory down');
      return { id, name: 'Ana Ruiz', email: 'ana@example.test' };
    },
  }),
}));

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

// Loaded after the mocks: the database module reads the home folder as it loads.
const { createTestDatabase, insertTestAgent, insertTestTask } = await import('../../__tests__/helpers/db.js');
const { default: readingsRoutes } = await import('../readings.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { insertReading } = await import('../../services/readings/store.js');
type NewReading = import('../../services/readings/store.js').NewReading;

const app = express();
app.use(express.json());
app.use('/api/integrations/run-readings', readingsRoutes);
app.use(errorHandler);

const BASE = '/api/integrations/run-readings';
const P = `${BASE}/proposals`;
const KEY = 'sk-test-key-0123456789abcdef0123456789';
const ENV = ['RUN_READINGS_API_KEY', 'RUN_READINGS_ENABLED', 'RUN_READINGS_REVIEW', 'REQUIRE_ORG_ISOLATION'];

const PACK = {
  format: 1,
  run: { test: 'Encrypted tunnel C2', category: 'intel-driven', host: 'HOST-1', os: 'windows', status: 'completed', started_at: '2026-12-19T09:00:00.000Z', ended_at: '2026-12-19T09:04:00.000Z' },
  rule: { state: 'detected', reason: 'An alert named the run on HOST-1.' },
  stages: [
    { number: 1, control_id: 'S1', exit_code: 101, report: 'ran' },
    { number: 2, control_id: 'S2', exit_code: 999, report: 'did_not_complete' },
  ],
  exit_code: 101,
  items: [
    { id: 'E1', kind: 'test', title: 'The test', text: 'A tunnel test on HOST-1.' },
    { id: 'E2', kind: 'stage', title: 'Stage 2: Tunnel', text: 'exit 999', stage: 2 },
    { id: 'E3', kind: 'stdout', title: 'Output', text: 'connecting as USER-1 ... connection reset' },
    { id: 'E4', kind: 'alert', title: 'Defender alert on HOST-1: Connection to a custom network indicator', text: 'action: none', in_run_window: true },
    { id: 'E5', kind: 'alert', title: 'Defender alert on HOST-1: Older alert', text: 'action: blocked', in_run_window: false, own_mitigation: true },
  ],
  alerts_omitted: 0,
};
const NAMES = { 'HOST-1': 'WS-014', 'USER-1': 'ana.ruiz' };
const proposal = (over: Record<string, unknown> = {}) => ({
  what_happened: 'Stage 2 on HOST-1 lost its connection [E2, E3] and Defender raised an alert [E4].',
  stages: [{ stage: 1, finding: 'ran', evidence: ['E1'] }, { stage: 2, finding: 'stopped_by_control', evidence: ['E4'] }],
  cause_established: true,
  proposal: { kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', evidence: ['E4'], reason: 'The alert on HOST-1 is inside the run and names the stage.', ...over },
});
const ACCEPTED = JSON.stringify({ status: 'accepted', kind: 'stopped_by_control', stage: 2, from: 'detected', to: 'prevented', evidence: ['E4'] });
const WEAKER = JSON.stringify({ status: 'accepted', kind: 'weaker', stage: 0, from: 'detected', to: 'unprotected', evidence: ['E3'] });
const DROPPED = JSON.stringify({ status: 'dropped', reason: 'no_record_in_window' });
const NONE = JSON.stringify({ status: 'none' });

let clock = 0;
function store(over: Partial<NewReading> = {}): number {
  clock += 1;
  return insertReading({
    task_id: `task-${clock}`, org_id: 'org-001', identity: `v1:claude-opus-5-5:hash${clock}`, judge_version: 'v1', provider: 'anthropic',
    model: 'claude-opus-5-5', served_by: null, status: 'read', detail: null, rule_state: 'detected',
    answer: JSON.stringify(proposal()), checked: ACCEPTED,
    pack: JSON.stringify(PACK), names: JSON.stringify(NAMES),
    usage: { input: 3500, output: 480, cacheRead: 0, cacheWrite: 0 }, batch: false,
    created_at: new Date(Date.parse('2026-12-19T10:00:00Z') + clock * 60_000).toISOString(),
    ...over,
  });
}

/** Switch the review on, as the Settings card does. */
async function reviewOn(): Promise<void> {
  const saved = await request(app).post(BASE).send({ api_key: KEY, review: true });
  expect(saved.body.settings).toMatchObject({ review: true, enabled: false });
}

beforeEach(() => {
  process.env.ENCRYPTION_SECRET = 'test-encryption-secret-that-is-at-least-32-chars-long';
  for (const name of ENV) delete process.env[name];
  realFs.rmSync(realPath.join(tmpHome, '.projectachilles'), { recursive: true, force: true });
  testDb = createTestDatabase();
  clock = 0;
  who.org = 'org-001';
  who.denied = [];
  who.auth = { ...SESSION };
  directory.fail = false;
});
afterAll(() => {
  for (const name of ENV) delete process.env[name];
  realFs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('the review switch', () => {
  it('is off on a fresh install and after a key is saved without it', async () => {
    store();
    expect((await request(app).get(`${P}/summary`)).body).toEqual({ review: false, counts: null });
    await request(app).post(BASE).send({ api_key: KEY, enabled: true });
    expect((await request(app).get(BASE)).body.review).toBe(false);
    expect((await request(app).get(`${P}/summary`)).body).toEqual({ review: false, counts: null });
  });

  it('answers nothing of a proposal while off', async () => {
    const id = store();
    for (const res of [
      await request(app).get(P),
      await request(app).get(`${P}/${id}`),
      await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ success: false, error: 'Proposals are not shown on this install' });
    }
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM run_proposal_reviews').get()).toEqual({ n: 0 });
  });

  it('does not need readings to be on: stored proposals stay reviewable', async () => {
    store();
    await reviewOn();
    expect((await request(app).get(`${P}/summary`)).body.review).toBe(true);
  });

  it('comes from the environment on an install set up through it', async () => {
    process.env.RUN_READINGS_API_KEY = KEY;
    expect((await request(app).get(`${P}/summary`)).body.review).toBe(false);
    process.env.RUN_READINGS_REVIEW = 'true';
    expect((await request(app).get(`${P}/summary`)).body.review).toBe(true);
  });

  it('is off without a key, whatever the variable says', async () => {
    process.env.RUN_READINGS_REVIEW = 'true';
    expect((await request(app).get(`${P}/summary`)).body.review).toBe(false);
  });
});

describe('GET /proposals', () => {
  beforeEach(reviewOn);

  it('lists each run\'s latest reading that proposes a change, newest first, with real names', async () => {
    const first = store({ task_id: 'task-a' });
    const dropped = store({ task_id: 'task-b', checked: DROPPED });
    const res = await request(app).get(P);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, total: 2, limit: 25, offset: 0 });
    expect(res.body.data).toEqual([
      {
        reading_id: dropped, task_id: 'task-b', test: 'Encrypted tunnel C2', host: 'WS-014', read_at: '2026-12-19T10:02:00.000Z',
        model: 'claude-opus-5-5', rule_state: 'detected', kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable',
        check: { status: 'dropped', reason: 'no_record_in_window' }, toward_more_protection: false, review: null,
      },
      {
        reading_id: first, task_id: 'task-a', test: 'Encrypted tunnel C2', host: 'WS-014', read_at: '2026-12-19T10:01:00.000Z',
        model: 'claude-opus-5-5', rule_state: 'detected', kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable',
        check: { status: 'accepted', from: 'detected', to: 'prevented' }, toward_more_protection: true, review: null,
      },
    ]);
  });

  it('leaves out a reading that proposes nothing, a refusal, a failed request and an earlier reading of the same run', async () => {
    store({ task_id: 'task-a', answer: JSON.stringify(proposal({ kind: 'none', stage: 0, evidence: [], reason: '' })), checked: NONE });
    store({ task_id: 'task-b', status: 'refused', answer: null, checked: null });
    store({ task_id: 'task-c', status: 'failed', answer: null, checked: null });
    store({ task_id: 'task-d' });
    const later = store({ task_id: 'task-d', checked: DROPPED });
    // The run's later reading proposes nothing: the earlier proposal was made on older evidence.
    store({ task_id: 'task-e' });
    store({ task_id: 'task-e', answer: JSON.stringify(proposal({ kind: 'none', stage: 0, evidence: [], reason: '' })), checked: NONE });
    // A later failed request does not hide the reading before it.
    const kept = store({ task_id: 'task-f' });
    store({ task_id: 'task-f', status: 'failed', answer: null, checked: null });
    const res = await request(app).get(P);
    expect(res.body.data.map((p: { reading_id: number }) => p.reading_id)).toEqual([kept, later]);
    expect(res.body.total).toBe(2);
  });

  it("lists only the caller's organization", async () => {
    store({ task_id: 'task-a', org_id: 'org-002' });
    store({ task_id: 'task-b', org_id: null });
    const mine = store({ task_id: 'task-c' });
    const res = await request(app).get(P);
    expect(res.body.data.map((p: { reading_id: number }) => p.reading_id)).toEqual([mine]);
    who.org = undefined;
    expect((await request(app).get(P)).body.total).toBe(3);
  });

  it('filters by what the check made of it and by whether it was judged', async () => {
    const accepted = store({ task_id: 'task-a' });
    const dropped = store({ task_id: 'task-b', checked: DROPPED });
    await request(app).post(`${P}/${accepted}/review`).send({ judgment: 'right' });
    const ids = async (query: string) => (await request(app).get(`${P}?${query}`)).body.data.map((p: { reading_id: number }) => p.reading_id);
    expect(await ids('')).toEqual([dropped]);
    expect(await ids('state=reviewed')).toEqual([accepted]);
    expect(await ids('state=all')).toEqual([dropped, accepted]);
    expect(await ids('state=all&check=accepted')).toEqual([accepted]);
    expect(await ids('state=all&check=dropped')).toEqual([dropped]);
    expect(await ids('state=all&limit=1&offset=1')).toEqual([accepted]);
  });

  it('is not taken down by a stored row that is not JSON', async () => {
    store({ task_id: 'task-a', checked: 'not json' });
    store({ task_id: 'task-b', answer: 'not json' });
    const damagedPack = store({ task_id: 'task-c', pack: 'not json', names: 'not json' });
    const good = store({ task_id: 'task-d' });
    const res = await request(app).get(`${P}?state=all`);
    expect(res.status).toBe(200);
    // An unreadable check or answer is not listed; an unreadable pack is, with no test or host to name.
    expect(res.body.data.map((p: { reading_id: number }) => p.reading_id)).toEqual([good, damagedPack]);
    expect(res.body.data.find((p: { reading_id: number }) => p.reading_id === damagedPack)).toMatchObject({ test: '', host: '' });
    expect((await request(app).get(`${P}/summary`)).status).toBe(200);
  });

  it('refuses a query it does not know', async () => {
    expect((await request(app).get(`${P}?state=everything`)).status).toBe(400);
    expect((await request(app).get(`${P}?limit=1000`)).status).toBe(400);
  });

  it('carries no evidence text, no stand-in and no table of names', async () => {
    store();
    const text = JSON.stringify((await request(app).get(P)).body);
    expect(text).not.toContain('HOST-1');
    expect(text).not.toContain('ana.ruiz');
    expect(text).not.toContain('connection reset');
  });

  it('needs the permission, and an organization under REQUIRE_ORG_ISOLATION=true', async () => {
    who.denied = ['analytics:proposals:read'];
    expect((await request(app).get(P)).status).toBe(403);
    expect((await request(app).get(`${P}/summary`)).status).toBe(403);
    who.denied = [];
    who.org = undefined;
    process.env.REQUIRE_ORG_ISOLATION = 'true';
    expect((await request(app).get(P)).status).toBe(403);
    expect((await request(app).get(`${P}/summary`)).status).toBe(403);
  });
});

describe('GET /proposals/:id', () => {
  beforeEach(reviewOn);

  it('gives the proposal, the check, the stages and everything the model was sent, real names put back', async () => {
    const id = store();
    const res = await request(app).get(`${P}/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        reading_id: id, task_id: 'task-1', test: 'Encrypted tunnel C2', host: 'WS-014', read_at: '2026-12-19T10:01:00.000Z',
        model: 'claude-opus-5-5', rule_state: 'detected', kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable',
        check: { status: 'accepted', from: 'detected', to: 'prevented' }, toward_more_protection: true,
        latest: true,
        run: { status: 'completed', started_at: '2026-12-19T09:00:00.000Z', ended_at: '2026-12-19T09:04:00.000Z' },
        rule_reason: 'An alert named the run on WS-014.',
        stages: [{ number: 1, exit_code: 101, report: 'ran' }, { number: 2, exit_code: 999, report: 'did_not_complete' }],
        proposal: { kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', reason: 'The alert on WS-014 is inside the run and names the stage.', evidence: ['E4'] },
        explanation: 'Stage 2 on WS-014 lost its connection [E2, E3] and Defender raised an alert [E4].',
        cause_established: true,
        evidence: [
          { id: 'E1', kind: 'test', title: 'The test', text: 'A tunnel test on WS-014.', cited: false },
          { id: 'E2', kind: 'stage', title: 'Stage 2: Tunnel', text: 'exit 999', cited: false },
          { id: 'E3', kind: 'stdout', title: 'Output', text: 'connecting as ana.ruiz ... connection reset', cited: false },
          { id: 'E4', kind: 'alert', title: 'Defender alert on WS-014: Connection to a custom network indicator', text: 'action: none', cited: true, in_run: true },
          { id: 'E5', kind: 'alert', title: 'Defender alert on WS-014: Older alert', text: 'action: blocked', cited: false, in_run: false, own_mitigation: true },
        ],
        review: null,
      },
    });
  });

  it('never carries a stand-in or the table of names', async () => {
    const id = store();
    const text = JSON.stringify((await request(app).get(`${P}/${id}`)).body);
    expect(text).not.toContain('HOST-1');
    expect(text).not.toContain('USER-1');
    expect(text).not.toContain('"names"');
  });

  it('says when the run has a later reading', async () => {
    const id = store({ task_id: 'task-a' });
    store({ task_id: 'task-a', checked: DROPPED });
    expect((await request(app).get(`${P}/${id}`)).body.data.latest).toBe(false);
  });

  it("answers 404 for another organization's reading, one that proposes nothing, and an id that is none", async () => {
    const other = store({ org_id: 'org-002' });
    const none = store({ answer: JSON.stringify(proposal({ kind: 'none', stage: 0, evidence: [], reason: '' })), checked: NONE });
    const refused = store({ status: 'refused', answer: null, checked: null });
    for (const id of [other, none, refused, 9999, 'abc', '1e3', '0', '-1']) {
      const res = await request(app).get(`${P}/${id}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, error: 'Proposal not found' });
    }
  });

  it('reads a damaged stored row as far as it can, without throwing', async () => {
    const id = store({ pack: 'not json', names: '[1]', checked: '{"status":"accepted"}' });
    const res = await request(app).get(`${P}/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ test: '', host: '', evidence: [], stages: [], check: { status: 'unknown' }, toward_more_protection: false });
  });
});

describe('POST /proposals/:id/review', () => {
  beforeEach(reviewOn);

  it('records the judgment with who made it, and shows it on the proposal and in the list', async () => {
    const id = store();
    const res = await request(app).post(`${P}/${id}/review`).send({ judgment: 'wrong', note: '  The indicator only audits.  ' });
    expect(res.status).toBe(200);
    expect(res.body.data.review).toEqual({ judgment: 'wrong', note: 'The indicator only audits.', by: 'Ana Ruiz', at: expect.any(String) });
    expect(testDb.prepare('SELECT * FROM run_proposal_reviews').all()).toEqual([expect.objectContaining({
      reading_id: id, task_id: 'task-1', org_id: 'org-001', judgment: 'wrong', note: 'The indicator only audits.',
      proposal_kind: 'stopped_by_control', check_status: 'accepted', check_from: 'detected', check_to: 'prevented', toward_more: 1,
      reviewed_by: 'user_ana', reviewed_by_name: 'Ana Ruiz',
    })]);
    const listed = (await request(app).get(`${P}?state=reviewed`)).body.data;
    expect(listed[0].review).toEqual({ judgment: 'wrong', by: 'Ana Ruiz', at: expect.any(String) });
  });

  it('keeps one judgment per reading: a second replaces the first', async () => {
    const id = store();
    await request(app).post(`${P}/${id}/review`).send({ judgment: 'wrong', note: 'First thought' });
    const res = await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' });
    expect(res.body.data.review).toMatchObject({ judgment: 'right', note: null });
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM run_proposal_reviews').get()).toEqual({ n: 1 });
  });

  it('counts what waits and what was judged, and the proposals toward more protection apart', async () => {
    const a = store({ task_id: 'task-a' });
    const b = store({ task_id: 'task-b' });
    const weaker = store({ task_id: 'task-c', checked: WEAKER, answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', evidence: ['E3'] })) });
    const dropped = store({ task_id: 'task-d', checked: DROPPED });
    store({ task_id: 'task-e' });
    store({ task_id: 'task-f', org_id: 'org-002' });
    await request(app).post(`${P}/${a}/review`).send({ judgment: 'right' });
    await request(app).post(`${P}/${b}/review`).send({ judgment: 'wrong' });
    await request(app).post(`${P}/${weaker}/review`).send({ judgment: 'right' });
    await request(app).post(`${P}/${dropped}/review`).send({ judgment: 'wrong' });
    expect((await request(app).get(`${P}/summary`)).body).toEqual({
      review: true,
      counts: { waiting: { accepted: 1, dropped: 0 }, reviewed: { right: 2, wrong: 2 }, toward_more: { right: 1, wrong: 1 } },
    });
  });

  it('changes nothing but its own table', async () => {
    insertTestAgent(testDb, { id: 'agent-1' });
    insertTestTask(testDb, { id: 'task-1', agent_id: 'agent-1', org_id: 'org-001' });
    const id = store();
    const before = {
      task: testDb.prepare('SELECT * FROM tasks WHERE id = ?').get('task-1'),
      reading: testDb.prepare('SELECT * FROM run_readings WHERE id = ?').get(id),
    };
    await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' });
    expect(testDb.prepare('SELECT * FROM tasks WHERE id = ?').get('task-1')).toEqual(before.task);
    expect(testDb.prepare('SELECT * FROM run_readings WHERE id = ?').get(id)).toEqual(before.reading);
  });

  it('refuses a reading the run has a later one for', async () => {
    const id = store({ task_id: 'task-a' });
    store({ task_id: 'task-a', checked: DROPPED });
    const res = await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' });
    expect(res.status).toBe(409);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM run_proposal_reviews').get()).toEqual({ n: 0 });
  });

  it('refuses a proposal whose stored check cannot be read', async () => {
    const id = store({ checked: 'not json' });
    expect((await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' })).status).toBe(404);
  });

  it('takes a signed-in user only: never an API key, a CLI token or a break-glass session', async () => {
    const id = store();
    for (const auth of [{ userId: 'apikey:k1' }, { userId: 'user_ana' }, { userId: 'ou_cli' }, { userId: 'break-glass' }]) {
      who.auth = auth;
      const res = await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('This action requires a signed-in user session');
    }
    who.auth = { userId: 'ou_ana', session: true };
    expect((await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' })).status).toBe(200);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM run_proposal_reviews').get()).toEqual({ n: 1 });
  });

  it('needs the write permission; reading alone does not judge', async () => {
    const id = store();
    who.denied = ['analytics:proposals:write'];
    expect((await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' })).status).toBe(403);
    expect((await request(app).get(`${P}/${id}`)).status).toBe(200);
  });

  it('refuses a judgment that is neither right nor wrong, and a note that is too long', async () => {
    const id = store();
    expect((await request(app).post(`${P}/${id}/review`).send({ judgment: 'confirmed' })).status).toBe(400);
    expect((await request(app).post(`${P}/${id}/review`).send({})).status).toBe(400);
    expect((await request(app).post(`${P}/${id}/review`).send({ judgment: 'right', note: 'x'.repeat(1001) })).status).toBe(400);
  });

  it("refuses another organization's proposal", async () => {
    const id = store({ org_id: 'org-002' });
    expect((await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' })).status).toBe(404);
  });

  it('keeps the judgment when the name cannot be looked up', async () => {
    directory.fail = true;
    const id = store();
    const res = await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' });
    expect(res.status).toBe(200);
    // The user id is kept in the row and shown to nobody.
    expect(res.body.data.review.by).toBe('');
    expect(testDb.prepare('SELECT reviewed_by, reviewed_by_name FROM run_proposal_reviews').get()).toEqual({ reviewed_by: 'user_ana', reviewed_by_name: null });
    expect((await request(app).get(`${P}?state=reviewed`)).body.data[0].review.by).toBe('');
  });

  it('takes the write lock before it looks for a later reading', async () => {
    const id = store();
    const seen: string[] = [];
    const real = testDb.transaction.bind(testDb);
    const spy = vi.spyOn(testDb, 'transaction').mockImplementation(((fn: () => unknown) => {
      const tx = real(fn);
      return Object.assign(() => { seen.push('deferred'); return tx(); }, { immediate: () => { seen.push('immediate'); return tx.immediate(); } });
    }) as never);
    try {
      expect((await request(app).post(`${P}/${id}/review`).send({ judgment: 'right' })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual(['immediate']);
  });
});
