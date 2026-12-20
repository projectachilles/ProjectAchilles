import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';
import type Database from 'better-sqlite3';

// Confirmed overrides: the real settings service against a temp HOME, the real
// store, check and view against an in-memory database. Who is asking is
// replaced, and so is the release's switch, which is off in the real module.
const tmpHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'readings-overrides-'));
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
  /** An OIDC cookie session, as the session middleware leaves it; false for a Clerk session. */
  cookie: false,
  cookieLive: true,
}));
vi.mock('../../services/auth/sessions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auth/sessions.js')>()),
  sessionRowIsLive: () => who.cookieLive,
}));
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: any, res: any, next: any) => {
    req.auth = { ...who.auth, orgId: who.org };
    if (who.cookie) res.locals.oidcSession = { cookieValue: 'cookie' };
    next();
  },
  getUserOrgId: (auth: any) => auth?.orgId,
  getUserId: (auth: any) => auth?.userId,
  validateRequestOrgId: () => undefined,
  requirePermission: (...perms: string[]) => (_req: any, res: any, next: any) => {
    if (perms.some((p) => who.denied.includes(p))) { res.status(403).json({ success: false, error: 'Insufficient permissions' }); return; }
    next();
  },
}));

const gate = vi.hoisted(() => ({ on: true }));
vi.mock('../../services/readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/readings/config.js')>()),
  confirmationAvailable: () => gate.on,
}));

const directory = vi.hoisted(() => ({ fail: false, during: null as null | (() => void) }));
vi.mock('../../services/identity/directory.js', () => ({
  getIdentityDirectory: () => ({
    getUser: async (id: string) => {
      // What another request does while this one waits for the name.
      directory.during?.();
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
const { insertReading, insertOverride } = await import('../../services/readings/store.js');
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
const O = `${BASE}/overrides`;
const REASON = 'The indicator is set to block and the alert names the stage.';
const MOVED_ON = 'This run was looked at again on newer evidence after this reading. Look at its latest reading.';
const CHANGED = 'The run\'s result no longer matches what the reading was given';
const UNREADABLE = 'The stored reading cannot be read back, so its proposal cannot be confirmed';
const NOT_AS_STORED = 'The console\'s check no longer passes this proposal as it was stored';
const RESULT = { exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999 }] } };

let clock = 0;
let logged: ReturnType<typeof vi.spyOn>;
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
  directory.during = null;
  who.cookie = false;
  who.cookieLive = true;
  gate.on = true;
  logged = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => {
  for (const name of ENV) delete process.env[name];
  realFs.rmSync(tmpHome, { recursive: true, force: true });
});

/** A finished run with a reading that proposes a change: the task and the reading, as the pass leaves them. */
function run(over: Partial<NewReading> = {}, result: unknown = RESULT): { reading: number; task: string } {
  const task = over.task_id ?? `task-${clock + 1}`;
  const org = over.org_id ?? 'org-001';
  if (!testDb.prepare('SELECT 1 FROM agents WHERE id = ?').get(`agent-${org}`)) insertTestAgent(testDb, { id: `agent-${org}`, org_id: org, hostname: 'WS-014' });
  if (!testDb.prepare('SELECT 1 FROM tasks WHERE id = ?').get(task)) {
    insertTestTask(testDb, { id: task, agent_id: `agent-${org}`, org_id: org, type: 'execute_test', status: 'completed' });
    testDb.prepare('UPDATE tasks SET result = ? WHERE id = ?').run(JSON.stringify(result), task);
  }
  return { reading: store({ ...over, task_id: task }), task };
}
const confirm = (reading: number, reason: unknown = REASON) => request(app).post(`${P}/${reading}/confirm`).send({ reason });
const overrides = () => testDb.prepare('SELECT * FROM run_verdict_overrides ORDER BY id').all() as Array<Record<string, unknown>>;

describe('the release', () => {
  it('does not let anyone confirm a proposal: the switch is off in the code', async () => {
    const real = await vi.importActual<typeof import('../../services/readings/config.js')>('../../services/readings/config.js');
    // Switching this on changes what runs read as. It needs the maintainer's word.
    expect(real.CONFIRMATION_RELEASED).toBe(false);
    expect(real.confirmationAvailable()).toBe(false);
  });

  it('refuses a confirmation while it is off, and stores nothing', async () => {
    await reviewOn();
    const { reading } = run();
    gate.on = false;
    const res = await confirm(reading);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Confirming a proposal is not available in this release');
    expect(overrides()).toEqual([]);
    // The list answers, with nothing in it.
    expect((await request(app).get(O)).body).toMatchObject({ success: true, data: [], total: 0 });
  });
});

describe('confirming a proposal', () => {
  it('records who, when, why, what changes and what the person was shown', async () => {
    await reviewOn();
    const { reading, task } = run();
    const res = await confirm(reading, `  ${REASON}  `);
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({
      id: 1, task_id: task, test: 'Encrypted tunnel C2', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
      from: 'detected', to: 'prevented', reason: REASON,
      confirmed: { by: 'Ana Ruiz', at: expect.any(String) },
      revoked: null,
      snapshot: {
        read_at: '2026-12-19T10:01:00.000Z', model: 'claude-opus-5-5', rule_reason: 'An alert named the run on WS-014.',
        stages: [{ number: 1, exit_code: 101, report: 'ran' }, { number: 2, exit_code: 999, report: 'did_not_complete' }],
        proposal: { kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', reason: 'The alert on WS-014 is inside the run and names the stage.' },
        explanation: 'Stage 2 on WS-014 lost its connection [E2, E3] and Defender raised an alert [E4].',
        // The cited item only, as sent, with the real names put back.
        evidence: [{ id: 'E4', kind: 'alert', title: 'Defender alert on WS-014: Connection to a custom network indicator', text: 'action: none', in_run: true }],
      },
    });
    expect(overrides()).toEqual([expect.objectContaining({
      task_id: task, org_id: 'org-001', reading_id: reading, kind: 'stopped_by_control', stage: 2, control_id: 'S2',
      from_state: 'detected', to_state: 'prevented', reason: REASON, confirmed_by: 'user_ana', confirmed_by_name: 'Ana Ruiz',
      revoked_at: null, revoked_by: null, revoke_reason: null,
    })]);
    // The names table is not in the record, and no stand-in is left in it.
    expect(String(overrides()[0].snapshot)).not.toMatch(/HOST-1|USER-1/);
  });

  it('changes nothing but its own table', async () => {
    await reviewOn();
    const { reading, task } = run();
    const before = {
      task: testDb.prepare('SELECT * FROM tasks WHERE id = ?').get(task),
      reading: testDb.prepare('SELECT * FROM run_readings WHERE id = ?').get(reading),
    };
    expect((await confirm(reading)).status).toBe(201);
    expect(testDb.prepare('SELECT * FROM tasks WHERE id = ?').get(task)).toEqual(before.task);
    expect(testDb.prepare('SELECT * FROM run_readings WHERE id = ?').get(reading)).toEqual(before.reading);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM run_proposal_reviews').get()).toEqual({ n: 0 });
  });

  it('records a proposal about the run as a whole with no stage', async () => {
    await reviewOn();
    const { reading } = run({ checked: WEAKER, answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', evidence: ['E3'] })) });
    const res = await confirm(reading);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ kind: 'weaker', stage: 0, from: 'detected', to: 'unprotected' });
    expect(overrides()[0]).toMatchObject({ control_id: null, stage: 0 });
  });

  it('needs a written reason', async () => {
    await reviewOn();
    const { reading } = run();
    // Ten characters nobody can read are no reason: zero-width and control characters are not counted.
    for (const reason of [null, 12345678901, '', 'too short', '   spaces    ', 'x'.repeat(1001), '\u200b'.repeat(10), `short${'\u200b'.repeat(8)}`, 'nine char\u0007']) {
      expect((await confirm(reading, reason)).status).toBe(400);
    }
    expect(overrides()).toEqual([]);
    // Exactly ten, and exactly a thousand, are accepted (each on a run of its own).
    expect((await confirm(reading, '  ten chars!  ')).status).toBe(201);
    expect((await confirm(run().reading, 'x'.repeat(1000))).status).toBe(201);
    expect(overrides().map((o) => String(o.reason).length)).toEqual([10, 1000]);
    testDb.exec('DELETE FROM run_verdict_overrides');
    expect((await request(app).post(`${P}/${reading}/confirm`).send({})).status).toBe(400);
    expect(overrides()).toEqual([]);
  });

  it('refuses a proposal the check did not pass, when it was stored or today', async () => {
    await reviewOn();
    const cases: Array<[Partial<NewReading>, string]> = [
      [{ checked: DROPPED }, 'Only a proposal that passed the console\'s check can be confirmed'],
      // Stored as passed, but the stage ran to the end: today's check drops it.
      [{ pack: JSON.stringify({ ...PACK, stages: [PACK.stages[0], { ...PACK.stages[1], exit_code: 101, report: 'ran' }] }) }, 'The console\'s check no longer passes this proposal as it was stored'],
      // Stored with another outcome than the check gives: not trusted.
      [{ checked: ACCEPTED.replace('"prevented"', '"protected"') }, 'The console\'s check no longer passes this proposal as it was stored'],
      [{ checked: ACCEPTED.replace('"stage":2', '"stage":1') }, 'The console\'s check no longer passes this proposal as it was stored'],
      // The cited alert is no longer inside the run in the stored pack.
      [{ pack: JSON.stringify({ ...PACK, items: PACK.items.map((i) => (i.id === 'E4' ? { ...i, in_run_window: false } : i)) }) }, 'The console\'s check no longer passes this proposal as it was stored'],
      [{ pack: 'not json' }, 'The stored reading cannot be read back, so its proposal cannot be confirmed'],
      [{ pack: JSON.stringify({ ...PACK, format: 2 }) }, 'The stored reading cannot be read back, so its proposal cannot be confirmed'],
    ];
    for (const [over, why] of cases) {
      const { reading } = run(over);
      const res = await confirm(reading);
      expect([res.status, res.body.error]).toEqual([409, why]);
    }
    expect(overrides()).toEqual([]);
  });

  it('refuses a reading the run has a later one for, a run already overridden, and a run that is gone or no longer matches', async () => {
    await reviewOn();
    const older = run({ task_id: 'task-a' });
    run({ task_id: 'task-a', checked: NONE, answer: JSON.stringify(proposal({ kind: 'none', stage: 0, evidence: [] })) });
    expect((await confirm(older.reading)).body.error).toBe(MOVED_ON);

    const twice = run({ task_id: 'task-b' });
    expect((await confirm(twice.reading)).status).toBe(201);
    const again = await confirm(twice.reading);
    expect([again.status, again.body.error]).toEqual([409, 'This run already has a confirmed override. Revoke it first.']);

    const gone = store({ task_id: 'task-gone' });
    expect((await confirm(gone)).body.error).toBe('The run this proposal is about no longer exists');

    const changed = run({ task_id: 'task-c' }, { exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 126 }] } });
    expect((await confirm(changed.reading)).body.error).toBe('The run\'s result no longer matches what the reading was given');
    const fewer = run({ task_id: 'task-d' }, { exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }] } });
    expect((await confirm(fewer.reading)).status).toBe(409);
    expect(overrides()).toHaveLength(1);
  });

  it('is refused while proposals are not shown, for another organization, and for a reading that proposes nothing', async () => {
    const { reading } = run();
    expect((await confirm(reading)).body.error).toBe('Proposals are not shown on this install');
    await reviewOn();
    const other = run({ org_id: 'org-002' });
    expect((await confirm(other.reading)).status).toBe(404);
    const nothing = run({ checked: NONE, answer: JSON.stringify(proposal({ kind: 'none', stage: 0, evidence: [] })) });
    expect((await confirm(nothing.reading)).status).toBe(404);
    expect((await confirm(9999)).status).toBe(404);
    expect(overrides()).toEqual([]);
  });

  it('takes a signed-in user only, with the permission', async () => {
    await reviewOn();
    const { reading } = run();
    for (const auth of [{ userId: 'key_1', tokenType: 'api_key' }, { userId: 'user_ana', tokenType: 'cli_token' }, { userId: 'break-glass' }]) {
      who.auth = auth;
      const res = await confirm(reading);
      expect([res.status, res.body.error]).toEqual([403, 'This action requires a signed-in user session']);
    }
    who.auth = { ...SESSION };
    who.denied = ['analytics:proposals:confirm'];
    expect((await confirm(reading)).status).toBe(403);
    expect(overrides()).toEqual([]);
  });

  it('keeps the confirmation when the name cannot be looked up, and shows no user id', async () => {
    await reviewOn();
    directory.fail = true;
    const { reading } = run();
    const res = await confirm(reading);
    expect(res.status).toBe(201);
    expect(res.body.data.confirmed.by).toBe('');
    expect(overrides()[0]).toMatchObject({ confirmed_by: 'user_ana', confirmed_by_name: null });
  });

  it('cannot hold two overrides in effect for one run, whatever writes them', async () => {
    await reviewOn();
    const { reading, task } = run();
    expect((await confirm(reading)).status).toBe(201);
    const row = overrides()[0] as never as Parameters<typeof insertOverride>[0];
    expect(() => insertOverride({ ...row, task_id: task })).toThrow(/UNIQUE/);
  });
});

describe('revoking an override', () => {
  const revoke = (id: number, reason: unknown = 'The alert was about another process on the host.') =>
    request(app).post(`${O}/${id}/revoke`).send({ reason });

  it('takes it out of effect with a reason, keeps the row, and lets the run be confirmed again', async () => {
    await reviewOn();
    const { reading } = run();
    const id = (await confirm(reading)).body.data.id as number;
    const res = await revoke(id);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id, reason: REASON, confirmed: { by: 'Ana Ruiz' },
      revoked: { by: 'Ana Ruiz', at: expect.any(String), reason: 'The alert was about another process on the host.' },
    });
    const second = await revoke(id);
    expect([second.status, second.body.error]).toEqual([409, 'This override was already revoked']);
    // The first revocation stands.
    expect(overrides()[0]).toMatchObject({ revoked_by: 'user_ana', revoke_reason: 'The alert was about another process on the host.' });

    expect((await confirm(reading)).status).toBe(201);
    expect(overrides().map((o) => [o.id, o.revoked_at === null])).toEqual([[1, false], [2, true]]);
  });

  it('works when confirming is switched off and proposals are no longer shown', async () => {
    await reviewOn();
    const { reading } = run();
    const id = (await confirm(reading)).body.data.id as number;
    gate.on = false;
    await request(app).post(BASE).send({ review: false });
    expect((await request(app).get(`${P}/summary`)).body.review).toBe(false);
    expect((await request(app).get(O)).body.total).toBe(1);
    expect((await request(app).get(`${O}/${id}`)).status).toBe(200);
    expect((await revoke(id)).status).toBe(200);
  });

  it('needs a written reason, a signed-in user, the permission and the caller\'s own organization', async () => {
    await reviewOn();
    const { reading } = run();
    const id = (await confirm(reading)).body.data.id as number;
    expect((await revoke(id, 'short')).status).toBe(400);
    who.auth = { userId: 'key_1', tokenType: 'api_key' };
    expect((await revoke(id)).body.error).toBe('This action requires a signed-in user session');
    who.auth = { ...SESSION };
    who.denied = ['analytics:proposals:confirm'];
    expect((await revoke(id)).status).toBe(403);
    who.denied = [];
    who.org = 'org-002';
    expect((await revoke(id)).status).toBe(404);
    expect((await request(app).get(`${O}/${id}`)).status).toBe(404);
    expect((await revoke(9999)).status).toBe(404);
    expect(overrides()[0].revoked_at).toBeNull();
  });
});

describe('the list of overrides', () => {
  it('lists the caller organization\'s overrides, those in effect by default, without what the person was shown', async () => {
    await reviewOn();
    const first = (await confirm(run().reading)).body.data.id as number;
    const second = (await confirm(run().reading)).body.data.id as number;
    await request(app).post(`${O}/${first}/revoke`).send({ reason: 'Confirmed on the wrong run.' });
    who.org = 'org-002';
    const theirs = (await confirm(run({ org_id: 'org-002' }).reading)).body.data.id as number;
    who.org = 'org-001';

    const active = await request(app).get(O);
    expect(active.body).toMatchObject({ success: true, total: 1, limit: 25, offset: 0 });
    expect(active.body.data).toEqual([{
      id: second, task_id: 'task-2', test: 'Encrypted tunnel C2', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
      from: 'detected', to: 'prevented', reason: REASON, confirmed: { by: 'Ana Ruiz', at: expect.any(String) }, revoked: null,
    }]);
    expect((await request(app).get(`${O}?state=revoked`)).body.data.map((o: { id: number }) => o.id)).toEqual([first]);
    expect((await request(app).get(`${O}?state=all`)).body.data.map((o: { id: number }) => o.id)).toEqual([second, first]);
    expect((await request(app).get(`${O}?state=all&limit=1&offset=1`)).body.data.map((o: { id: number }) => o.id)).toEqual([first]);
    expect((await request(app).get(`${O}?state=nonsense`)).status).toBe(400);

    // A caller with no organization sees the install's; under isolation such a caller is refused.
    who.org = undefined;
    expect((await request(app).get(`${O}?state=all`)).body.total).toBe(3);
    expect((await request(app).get(`${O}/${theirs}`)).status).toBe(200);
    process.env.REQUIRE_ORG_ISOLATION = 'true';
    expect((await request(app).get(O)).status).toBe(403);
  });

  it('needs the permission to read proposals', async () => {
    who.denied = ['analytics:proposals:read'];
    expect((await request(app).get(O)).status).toBe(403);
    expect((await request(app).get(`${O}/1`)).status).toBe(403);
  });

  it('shows an override whose stored copy cannot be read, without it', async () => {
    await reviewOn();
    const id = (await confirm(run().reading)).body.data.id as number;
    testDb.prepare('UPDATE run_verdict_overrides SET snapshot = ? WHERE id = ?').run('not json', id);
    const res = await request(app).get(`${O}/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id, reason: REASON, snapshot: null });
  });
});

describe('a run that changed after its reading', () => {
  // A watchdog-failed run, read with no result: nothing ran that the console knows of.
  const NO_RESULT_PACK = { ...PACK, run: { ...PACK.run, status: 'failed' }, rule: { state: 'none', reason: 'No result.' }, stages: [], exit_code: null };
  const wholeRun = {
    pack: JSON.stringify(NO_RESULT_PACK), rule_state: 'none' as const,
    answer: JSON.stringify(proposal({ stage: 0 })),
    checked: JSON.stringify({ status: 'accepted', kind: 'stopped_by_control', stage: 0, from: 'none', to: 'prevented', evidence: ['E4'] }),
  };
  const failedRun = (task: string) => {
    const made = run({ ...wholeRun, task_id: task }, null);
    testDb.prepare("UPDATE tasks SET status = 'failed', result = NULL WHERE id = ?").run(task);
    return made;
  };

  it('confirms a whole-run proposal only while the run is as the reading was given it', async () => {
    await reviewOn();
    const still = failedRun('task-still');
    const ok = await confirm(still.reading);
    expect(ok.status).toBe(201);
    expect(ok.body.data).toMatchObject({ kind: 'stopped_by_control', stage: 0, from: 'none', to: 'prevented' });

    // The agent's late result says the attack ran to the end: nothing stopped it.
    const late = failedRun('task-late');
    testDb.prepare("UPDATE tasks SET status = 'completed', result = ? WHERE id = ?").run(JSON.stringify({ exit_code: 101 }), 'task-late');
    expect([(await confirm(late.reading)).status, (await confirm(late.reading)).body.error]).toEqual([409, CHANGED]);

    // A late result with stages, a late exit code, and a status that moved on its own.
    const staged = failedRun('task-staged');
    testDb.prepare("UPDATE tasks SET status = 'completed', result = ? WHERE id = ?").run(JSON.stringify(RESULT), 'task-staged');
    expect((await confirm(staged.reading)).body.error).toBe(CHANGED);
    const coded = failedRun('task-coded');
    testDb.prepare('UPDATE tasks SET result = ? WHERE id = ?').run(JSON.stringify({ exit_code: 999 }), 'task-coded');
    expect((await confirm(coded.reading)).body.error).toBe(CHANGED);
    expect(overrides()).toHaveLength(1);
  });

  it('holds a proposal toward less protection to the same comparison', async () => {
    await reviewOn();
    const weaker = { checked: WEAKER, answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', evidence: ['E3'] })) };
    const changes: unknown[] = [
      { exit_code: 126, bundle_results: RESULT.bundle_results },
      { exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 126 }] } },
      { exit_code: 101, bundle_results: { controls: [...RESULT.bundle_results.controls, { control_id: 'S3', exit_code: 101 }] } },
      // The same exit code, now reported as skipped.
      { exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999, skipped: true }] } },
      { exit_code: 101 },
    ];
    for (const [i, result] of changes.entries()) {
      const made = run({ ...weaker, task_id: `task-w${i}` }, result);
      expect((await confirm(made.reading)).body.error).toBe(CHANGED);
    }
    expect(overrides()).toEqual([]);
  });

  it('refuses a run that is not a finished attack test of the reading\'s organization', async () => {
    await reviewOn();
    const running = run({ task_id: 'task-running' });
    testDb.prepare("UPDATE tasks SET status = 'executing' WHERE id = ?").run('task-running');
    expect((await confirm(running.reading)).body.error).toBe(CHANGED);

    const hygiene = run({ task_id: 'task-hygiene' });
    testDb.prepare("UPDATE tasks SET payload = json_set(payload, '$.metadata.category', 'cyber-hygiene') WHERE id = ?").run('task-hygiene');
    expect((await confirm(hygiene.reading)).body.error).toBe('A cyber-hygiene result has no verdict to change');

    const command = run({ task_id: 'task-command' });
    testDb.prepare("UPDATE tasks SET type = 'execute_command' WHERE id = ?").run('task-command');
    expect((await confirm(command.reading)).body.error).toBe('The run this proposal is about no longer exists');

    // A reading filed under one organization for a task of another.
    const moved = run({ task_id: 'task-moved' });
    testDb.prepare("UPDATE tasks SET org_id = 'org-002' WHERE id = ?").run('task-moved');
    expect((await confirm(moved.reading)).body.error).toBe('The run this proposal is about no longer exists');
    expect(overrides()).toEqual([]);
  });

  it('refuses a reading once anything was asked about the run on other evidence', async () => {
    await reviewOn();
    // A later request the model refused, or that failed, on newer evidence: no reading replaced this one.
    for (const status of ['refused', 'failed'] as const) {
      const made = run({ task_id: `task-${status}` });
      store({ task_id: `task-${status}`, status, answer: null, checked: null });
      expect([(await confirm(made.reading)).status, (await confirm(made.reading)).body.error]).toEqual([409, MOVED_ON]);
    }
    // A request on newer evidence that waits in a batch.
    const waiting = run({ task_id: 'task-waiting' });
    testDb.prepare("INSERT INTO run_reading_queue (task_id, org_id, finished_at, next_check_at, batch_id, pending_identity) VALUES (?, 'org-001', ?, ?, 'batch-1', 'v1:claude-opus-5-5:newer')")
      .run('task-waiting', '2026-12-19 09:04:00', '2026-12-19T12:00:00.000Z');
    expect((await confirm(waiting.reading)).body.error).toBe(MOVED_ON);
    expect(overrides()).toEqual([]);

    // The same evidence asked about again (a failed request on the reading's own identity) changes nothing.
    const same = run({ task_id: 'task-same', identity: 'v1:claude-opus-5-5:same' });
    store({ task_id: 'task-same', identity: 'v1:claude-opus-5-5:same', status: 'failed', answer: null, checked: null });
    expect((await confirm(same.reading)).status).toBe(201);
  });

  it('decides under the write lock: what changes while the name is looked up is seen', async () => {
    await reviewOn();
    const cases: Array<[string, (task: string) => void, number, string]> = [
      ['deleted', (task) => { testDb.prepare('DELETE FROM tasks WHERE id = ?').run(task); }, 409, 'The run this proposal is about no longer exists'],
      ['ran', (task) => { testDb.prepare('UPDATE tasks SET result = ? WHERE id = ?').run(JSON.stringify({ exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 101 }] } }), task); }, 409, CHANGED],
      ['reread', (task) => { store({ task_id: task }); }, 409, MOVED_ON],
      ['pruned', (task) => { testDb.prepare('DELETE FROM run_readings WHERE task_id = ?').run(task); }, 404, 'Proposal not found'],
      ['taken', (task) => {
        insertOverride({ task_id: task, org_id: 'org-001', reading_id: 1, kind: 'weaker', stage: 0, control_id: null, from_state: 'detected', to_state: 'none',
          reason: 'Confirmed by someone else first.', test: '', host: '', snapshot: '{}', confirmed_by: 'user_bo', confirmed_by_name: 'Bo', confirmed_at: '2026-12-19T11:00:00.000Z' });
      }, 409, 'This run already has a confirmed override. Revoke it first.'],
    ];
    for (const [name, change, status, error] of cases) {
      const task = `task-${name}`;
      const made = run({ task_id: task });
      directory.during = () => change(task);
      const res = await confirm(made.reading);
      directory.during = null;
      expect([name, res.status, res.body.error]).toEqual([name, status, error]);
      expect(overrides().filter((o) => o.task_id === task && o.confirmed_by === 'user_ana')).toEqual([]);
    }
  });

  it('writes nothing for a session that was ended while the name was looked up', async () => {
    await reviewOn();
    who.cookie = true;
    const { reading } = run();
    directory.during = () => { who.cookieLive = false; };
    const res = await confirm(reading);
    expect([res.status, res.body.error]).toEqual([401, 'Not signed in']);
    expect(overrides()).toEqual([]);

    // A live cookie session confirms; ended during the lookup of a revocation, it revokes nothing.
    who.cookieLive = true;
    directory.during = null;
    const id = (await confirm(reading)).body.data.id as number;
    directory.during = () => { who.cookieLive = false; };
    expect((await request(app).post(`${O}/${id}/revoke`).send({ reason: 'No longer holds after a second look.' })).status).toBe(401);
    expect(overrides()[0].revoked_at).toBeNull();
  });
});

describe('a stored reading that cannot be trusted', () => {
  it('refuses a pack whose stages do not say what their exit codes say', async () => {
    await reviewOn();
    const stage2 = (over: Record<string, unknown>) => JSON.stringify({ ...PACK, stages: [PACK.stages[0], { ...PACK.stages[1], ...over }] });
    const packs = [
      // Stored as "did not complete" with the exit code of a stage that ran: the run's own result agrees on 101.
      stage2({ exit_code: 101 }),
      stage2({ report: 'blocked' }),
      stage2({ report: 'interrupted' }),
      stage2({ report: undefined }),
      stage2({ exit_code: '999' }),
      stage2({ number: 3 }),
      JSON.stringify({ ...PACK, stages: [PACK.stages[1], PACK.stages[0]] }),
      JSON.stringify({ ...PACK, stages: [null, PACK.stages[1]] }),
      JSON.stringify({ ...PACK, exit_code: '101' }),
      JSON.stringify({ ...PACK, run: { ...PACK.run, status: 7 } }),
      JSON.stringify({ ...PACK, rule: { state: 'safe' } }),
      JSON.stringify({ ...PACK, items: PACK.items.map((i) => (i.id === 'E4' ? { ...i, kind: undefined } : i)) }),
      JSON.stringify({ ...PACK, items: [...PACK.items, 'E9'] }),
    ];
    for (const [i, pack] of packs.entries()) {
      const task = `task-p${i}`;
      const made = run({ task_id: task, pack }, { exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: i === 0 ? 101 : 999 }] } });
      const res = await confirm(made.reading);
      expect([i, res.status, res.body.error]).toEqual([i, 409, UNREADABLE]);
    }
    expect(overrides()).toEqual([]);
  });

  it('refuses a stored check result that names other evidence than the check gives today', async () => {
    await reviewOn();
    for (const checked of [ACCEPTED.replace('["E4"]', '["E5"]'), ACCEPTED.replace('["E4"]', '["E4","E3"]'), ACCEPTED.replace('["E4"]', '"E4"')]) {
      const res = await confirm(run({ checked }).reading);
      expect([res.status, res.body.error]).toEqual([409, NOT_AS_STORED]);
    }
  });

  it('is not found when the reading is not one that proposes, whatever its stored check says', async () => {
    await reviewOn();
    const rows: Array<Partial<NewReading>> = [
      { status: 'refused', answer: null },
      { status: 'failed', answer: null },
      { answer: 'not json' },
    ];
    for (const over of rows) expect((await confirm(run(over).reading)).status).toBe(404);
    // A proposal whose stored check result is missing or unreadable did not pass it.
    for (const checked of ['not json', null]) {
      const res = await confirm(run({ checked }).reading);
      expect([res.status, res.body.error]).toEqual([409, 'Only a proposal that passed the console\'s check can be confirmed']);
    }
    for (const id of ['0', '-1', '1.5', 'abc', '99999999999999999999']) {
      expect((await request(app).post(`${P}/${id}/confirm`).send({ reason: REASON })).status).toBe(404);
      expect((await request(app).get(`${O}/${id}`)).status).toBe(404);
    }
    expect(overrides()).toEqual([]);
  });

  it('keeps the check\'s own stage and cited items in the copy, and bounds what it keeps', async () => {
    await reviewOn();
    // The model numbers a stage on a proposal about the whole run; the check, and so the record, says 0.
    const long = 'x'.repeat(200_000);
    const pack = JSON.stringify({ ...PACK, items: PACK.items.map((i) => (i.id === 'E3' ? { ...i, text: long } : i)) });
    const made = run({ pack, checked: WEAKER, answer: JSON.stringify({ ...proposal({ kind: 'weaker', stage: 3, weaker_to: 'unprotected', evidence: ['E3'], reason: long }), what_happened: long }) });
    const res = await confirm(made.reading);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ stage: 0, snapshot: { proposal: { kind: 'weaker', stage: 0, weaker_to: 'unprotected' } } });
    expect(res.body.data.snapshot.evidence.map((e: { id: string }) => e.id)).toEqual(['E3']);
    expect(String(overrides()[0].snapshot).length).toBeLessThan(25_000);
  });
});

describe('who may do what', () => {
  const revoke = (id: number) => request(app).post(`${O}/${id}/revoke`).send({ reason: 'The alert was about another process.' });

  it('lets nothing but a signed-in user revoke', async () => {
    await reviewOn();
    const id = (await confirm(run().reading)).body.data.id as number;
    for (const auth of [{ userId: 'key_1', tokenType: 'api_key' }, { userId: 'user_ana', tokenType: 'cli_token' }, { userId: 'break-glass' }]) {
      who.auth = auth;
      const res = await revoke(id);
      expect([res.status, res.body.error]).toEqual([403, 'This action requires a signed-in user session']);
    }
    expect(overrides()[0].revoked_at).toBeNull();
  });

  it('keeps every route to the caller\'s organization, and refuses a caller with none under isolation', async () => {
    await reviewOn();
    const mine = (await confirm(run().reading)).body.data.id as number;
    // A reading with no organization is not an organization's to confirm; a caller with none may.
    const unowned = { reading: store({ org_id: null as never, task_id: 'task-unowned' }) };
    expect((await confirm(unowned.reading)).status).toBe(404);
    who.org = undefined;
    process.env.REQUIRE_ORG_ISOLATION = 'true';
    for (const res of [await confirm(unowned.reading), await request(app).get(`${O}/${mine}`), await revoke(mine)]) {
      expect(res.status).toBe(403);
    }
    expect(overrides()).toHaveLength(1);
    expect(overrides()[0].revoked_at).toBeNull();
  });

  it('trims a revocation\'s reason and holds it to the same length', async () => {
    await reviewOn();
    const id = (await confirm(run().reading)).body.data.id as number;
    for (const reason of ['short', '\u200b'.repeat(12), 'x'.repeat(1001)]) {
      expect((await request(app).post(`${O}/${id}/revoke`).send({ reason })).status).toBe(400);
    }
    const res = await request(app).post(`${O}/${id}/revoke`).send({ reason: '  Confirmed on the wrong run.  ' });
    expect(res.body.data.revoked.reason).toBe('Confirmed on the wrong run.');
  });

  it('logs who and which run, never the reason, a name or the evidence', async () => {
    await reviewOn();
    const { reading, task } = run();
    const id = (await confirm(reading)).body.data.id as number;
    await revoke(id);
    const lines = logged.mock.calls.map((c: unknown[]) => c.join(' ')).filter((l: string) => l.startsWith('[Run readings]'));
    expect(lines).toEqual([
      `[Run readings] Proposal confirmed for task ${task}: detected to prevented (override ${id}, by user_ana)`,
      `[Run readings] Override ${id} revoked for task ${task} (by user_ana)`,
    ]);
  });
});

describe('the off switch, below the route', () => {
  it('refuses the write itself while confirming is off', () => {
    gate.on = false;
    expect(() => insertOverride({ task_id: 't', org_id: null, reading_id: 1, kind: 'weaker', stage: 0, control_id: null, from_state: 'detected', to_state: 'none',
      reason: 'A reason of some length.', test: '', host: '', snapshot: '{}', confirmed_by: 'u', confirmed_by_name: null, confirmed_at: '2026-12-19T11:00:00.000Z' }))
      .toThrow('Confirming a proposal is not available in this release');
    expect(overrides()).toEqual([]);
  });

  it('has one module that names the table and one that writes a row', () => {
    const root = realPath.resolve(__dirname, '../..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of realFs.readdirSync(dir, { withFileTypes: true })) {
        const full = realPath.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '__tests__') walk(full); } else if (entry.name.endsWith('.ts')) files.push(full);
      }
    };
    walk(root);
    const naming = (needle: string) => files.filter((f) => realFs.readFileSync(f, 'utf8').includes(needle)).map((f) => realPath.relative(root, f)).sort();
    // A reader of this table decides what a run reads as. Adding one is a step of its own, and needs the maintainer's word.
    expect(naming('run_verdict_overrides')).toEqual(['services/agent/database.ts', 'services/readings/store.ts']);
    expect(naming('insertOverride')).toEqual(['api/readings.routes.ts', 'services/readings/store.ts']);
    for (const reader of ['activeOverrideOf', 'overrideById', 'listOverrides', 'revokeOverride']) {
      expect([reader, naming(reader)]).toEqual([reader, ['api/readings.routes.ts', 'services/readings/store.ts']]);
    }
  });
});

