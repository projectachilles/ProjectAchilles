import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';
import type Database from 'better-sqlite3';

// Confirmed overrides: the real settings service against a temp HOME, the real
// store, check and view against an in-memory database, and the real writer
// against a results store in memory. Who is asking is replaced, and so is the
// release's switch, which is off in the real module.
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
  overridesHonoured: () => gate.on,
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

// The analytics store: the run's result documents, which a confirmation reads and writes.
const { createFakeResultsStore } = await import('../../services/readings/__tests__/helpers/fakeResultsStore.js');
const es = createFakeResultsStore();
vi.mock('../../services/analytics/settings.js', () => ({
  SettingsService: class {
    isConfigured() { return es.state.configured; }
    getSettings() { return es.settings; }
  },
}));
vi.mock('../../services/analytics/sharedClient.js', () => ({ getSharedEsClient: () => es.client }));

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
const { evidenceShown } = await import('../../services/readings/evidenceShown.js');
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
// The dispatched test's own bundle (`test-uuid-001` is the test helper's task), so it is filed as one document per stage.
const RESULT = { exit_code: 101, bundle_results: { bundle_id: 'test-uuid-001', controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999 }] } };
/** What makes the rules read the run as Detected, as the pack says: an EDR alert that names the run. */
const ALERTED = { is_bundle_control: true, category: 'intel-driven', defender_detected: true };
const NOT_ITS_OWN_RESULT = 'A confirmation can set an EDR\'s evidence aside, never what the test itself reported: this run reads as it does by its own exit codes';
// A run the test itself saw blocked at stage 1, and a reading that says the block was not a control's.
const BLOCKED_RESULT = { exit_code: 126, bundle_results: { bundle_id: 'test-uuid-001', controls: [{ control_id: 'S1', exit_code: 126 }, { control_id: 'S2', exit_code: 0, skipped: true }] } };
const BLOCKED_PACK = {
  ...PACK,
  rule: { state: 'protected', reason: 'Blocked at stage 1.' },
  stages: [{ number: 1, control_id: 'S1', exit_code: 126, report: 'blocked' }, { number: 2, control_id: 'S2', exit_code: 0, report: 'skipped' }],
  exit_code: 126,
};
const BLOCKED = {
  pack: JSON.stringify(BLOCKED_PACK), rule_state: 'protected' as const,
  answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'no_verdict', evidence: ['E3'] })),
  checked: JSON.stringify({ status: 'accepted', kind: 'weaker', stage: 0, from: 'protected', to: 'none', evidence: ['E3'] }),
};
const NO_DOCUMENT = 'The run has no result in the analytics store, so there is nothing for a confirmation to change';

// A single-binary test that ran to the end, an alert on the host inside the run, and a reading that says the alert was about it.
const RAN_PACK = { ...PACK, rule: { state: 'unprotected', reason: 'The test ran to the end and nothing named it.' }, stages: [], exit_code: 101 };
const ALERT_SEEN = {
  pack: JSON.stringify(RAN_PACK), rule_state: 'unprotected' as const,
  answer: JSON.stringify({ ...proposal({ kind: 'alert_detected', stage: 0, evidence: ['E4'] }), stages: [] }),
  checked: JSON.stringify({ status: 'accepted', kind: 'alert_detected', stage: 0, from: 'unprotected', to: 'detected', evidence: ['E4'] }),
};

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
  es.docs.clear();
  Object.assign(es.state, { configured: true, failSearch: false, failBulk: false, beforeBulk: null });
  logged = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => {
  for (const name of ENV) delete process.env[name];
  realFs.rmSync(tmpHome, { recursive: true, force: true });
});

/** The run's result documents, as ingestion files them: one per stage of the dispatched test's bundle, else one. */
function fileResult(task: string, result: any, fields: Record<string, unknown> = ALERTED): void {
  for (const id of [...es.docs.keys()]) if (id === task || id.startsWith(`${task}::`)) es.docs.delete(id);
  if (!result) return;
  const controls = result.bundle_results?.bundle_id === 'test-uuid-001' ? result.bundle_results.controls as Array<{ control_id: string; exit_code: number }> : null;
  if (controls) for (const c of controls) es.put(`${task}::${c.control_id}`, c.exit_code, fields);
  else es.put(task, result.exit_code, { ...fields, is_bundle_control: undefined });
}

/** A finished run with a reading that proposes a change: the task, its result documents and the reading, as the pass leaves them. */
function run(over: Partial<NewReading> = {}, result: unknown = RESULT, fields: Record<string, unknown> = ALERTED): { reading: number; task: string } {
  const task = over.task_id ?? `task-${clock + 1}`;
  const org = over.org_id ?? 'org-001';
  if (!testDb.prepare('SELECT 1 FROM agents WHERE id = ?').get(`agent-${org}`)) insertTestAgent(testDb, { id: `agent-${org}`, org_id: org, hostname: 'WS-014' });
  if (!testDb.prepare('SELECT 1 FROM tasks WHERE id = ?').get(task)) {
    insertTestTask(testDb, { id: task, agent_id: `agent-${org}`, org_id: org, type: 'execute_test', status: 'completed' });
    testDb.prepare('UPDATE tasks SET result = ? WHERE id = ?').run(JSON.stringify(result), task);
    fileResult(task, result, fields);
  }
  // A reading keeps what the EDRs had reported on the run's documents when it was made: here, what is on file now.
  const evidence = over.evidence !== undefined ? over.evidence : shownNow(task);
  return { reading: store({ ...over, task_id: task, evidence }), task };
}
function shownNow(task: string): string {
  const ids = [...es.docs.keys()].filter((id) => id === task || id.startsWith(`${task}::`));
  return evidenceShown(Object.fromEntries(ids.map((id) => [id, { f0rtika: es.fields(id) }])));
}
/** A single-binary run that ran to the end with nothing naming it, and a reading that says an alert was about it. */
const ranRun = (task?: string) => run({ ...ALERT_SEEN, ...(task ? { task_id: task } : {}) }, { exit_code: 101 }, { category: 'intel-driven' });
const confirm = (reading: number, reason: unknown = REASON) => request(app).post(`${P}/${reading}/confirm`).send({ reason });
const overrides = () => testDb.prepare('SELECT * FROM run_verdict_overrides ORDER BY id').all() as Array<Record<string, unknown>>;

describe('the release', () => {
  it('is off unless the deployment sets RUN_READINGS_CONFIRM=true, and nothing else turns it on', async () => {
    const real = await vi.importActual<typeof import('../../services/readings/config.js')>('../../services/readings/config.js');
    // Switching this on changes what runs read as: it is the deployment's decision, in its environment.
    expect(real.CONFIRM_ENV).toBe('RUN_READINGS_CONFIRM');
    try {
      vi.stubEnv('RUN_READINGS_CONFIRM', '');
      expect(real.confirmationAvailable()).toBe(false);
      for (const value of ['1', 'yes', 'TRUE', 'True', ' true', 'true ', 'on']) {
        vi.stubEnv('RUN_READINGS_CONFIRM', value);
        expect(real.confirmationAvailable()).toBe(false);
      }
      vi.stubEnv('RUN_READINGS_CONFIRM', 'true');
      expect(real.confirmationAvailable()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    // An unset variable is off: the test environment sets none.
    expect(process.env.RUN_READINGS_CONFIRM).toBeUndefined();
    expect(real.confirmationAvailable()).toBe(false);
  });

  it('refuses a confirmation while it is off, and stores nothing', async () => {
    await reviewOn();
    const { reading } = run();
    gate.on = false;
    const res = await confirm(reading);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Confirming proposals is not switched on for this install');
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
      id: 1, source: 'reading', task_id: task, test: 'Encrypted tunnel C2', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
      from: 'detected', to: 'prevented', reason: REASON,
      confirmed: { by: 'Ana Ruiz', at: expect.any(String) },
      revoked: null,
      effect: 'in_effect',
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
      projection_state: 'applied',
      projection_docs: JSON.stringify([{ id: `${task}::S1`, controlId: 'S1', exitCode: 101 }, { id: `${task}::S2`, controlId: 'S2', exitCode: 999 }]),
    })]);
    // The names table is not in the record, and no stand-in is left in it.
    expect(String(overrides()[0].snapshot)).not.toMatch(/HOST-1|USER-1/);
    // On the run's result: the stage's own document says a control stopped it, the other only whose run it is.
    expect(es.confirmed(`${task}::S2`)).toEqual({
      confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true, confirmed_override_id: 1,
    });
    expect(es.confirmed(`${task}::S1`)).toEqual({ confirmed_override_id: 1 });
    // No EDR's flag and no exit code is touched.
    expect(es.fields(`${task}::S2`)).toMatchObject({ defender_detected: true });
    expect(Object.keys(es.fields(`${task}::S2`)).filter((k) => /_(prevented|stage_detected|prevention_action)$/.test(k) && !k.startsWith('confirmed_'))).toEqual([]);
    expect(es.docs.get(`${task}::S2`)!.source.event).toEqual({ ERROR: 999 });
  });

  it('changes nothing in the database but its own table', async () => {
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
    const { reading, task } = ranRun();
    const res = await confirm(reading);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ kind: 'alert_detected', stage: 0, from: 'unprotected', to: 'detected', effect: 'in_effect' });
    expect(overrides()[0]).toMatchObject({ control_id: null, stage: 0 });
    // The alert is the run's: nothing says a control stopped anything.
    expect(es.confirmed(task)).toEqual({ confirmed_detected: true, confirmed_override_id: 1 });
  });

  it('confirms a proposal that takes protection away: the EDR\'s evidence is set aside, not removed', async () => {
    await reviewOn();
    const { reading, task } = run({ checked: WEAKER, answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', evidence: ['E3'] })) });
    const res = await confirm(reading, 'The alert is from the run of the day before.');
    expect(res.status).toBe(201);
    expect(overrides()).toHaveLength(1);
    expect(overrides()[0]).toMatchObject({ task_id: task, kind: 'weaker', stage: 0, control_id: null, from_state: 'detected', to_state: 'unprotected', projection_state: 'applied' });
    // What the person was shown is kept with each document: the override covers that evidence and no later one.
    expect(JSON.parse(String(overrides()[0].projection_docs))).toEqual([
      { id: `${task}::S1`, controlId: 'S1', exitCode: 101, evidence: ['defender_detected'] },
      { id: `${task}::S2`, controlId: 'S2', exitCode: 999, evidence: ['defender_detected'] },
    ]);
    const aside = { confirmed_not_prevented: true, confirmed_not_detected: true, confirmed_override_id: 1 };
    expect([es.confirmed(`${task}::S1`), es.confirmed(`${task}::S2`)]).toEqual([aside, aside]);
    expect(es.fields(`${task}::S2`)).toMatchObject({ defender_detected: true });
    // The run's verdict follows, and says whose judgment it is.
    const { judgeTask } = await import('../../services/notices/finishedFindings.js');
    const { fetchEdrDocs } = await import('../../services/outcomes/edr.js');
    const verdict = judgeTask({ id: task, status: 'completed', category: 'intel-driven', result: RESULT as never }, await fetchEdrDocs([`${task}::S1`, `${task}::S2`]));
    expect(verdict).toMatchObject({ state: 'unprotected', verdict: { confirmed: 'not_detected' } });

    // Revoked, the fields come off and the EDR's alert counts again.
    const revoked = await request(app).post(`${O}/1/revoke`).send({ reason: 'The alert was about this run after all.' });
    expect(revoked.status).toBe(200);
    expect([es.confirmed(`${task}::S1`), es.confirmed(`${task}::S2`)]).toEqual([{}, {}]);
    expect(judgeTask({ id: task, status: 'completed', category: 'intel-driven', result: RESULT as never }, await fetchEdrDocs([`${task}::S1`, `${task}::S2`])).state).toBe('detected');
  });

  it('refuses a lowering when an EDR has reported more than the reading was made on', async () => {
    await reviewOn();
    const lowering = { checked: WEAKER, answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', evidence: ['E3'] })) };
    const { reading, task } = run(lowering);
    // A second EDR's alert reached the documents after the reading; no new reading was asked for
    // (the run is at its cap, or its 72 hours are over). The rules still give Detected.
    es.put(`${task}::S2`, 999, { ...es.fields(`${task}::S2`), crowdstrike_detected: true, crowdstrike_stage_detected: true });
    expect((await request(app).get(`${P}/${reading}`)).body.confirm).toEqual({ ok: true, from: 'detected', to: 'unprotected' });
    const res = await confirm(reading, 'The alert is from the run of the day before.');
    expect([res.status, res.body.error]).toEqual([409, 'An EDR has reported evidence on this run that was not there when the reading was made, so this reading cannot take protection away. Only a later reading of the run can, and one is made only while the run is still being read.']);
    expect(overrides()).toEqual([]);
    expect([es.confirmed(`${task}::S1`), es.confirmed(`${task}::S2`)]).toEqual([{}, {}]);

    // A reading that kept no list (made before it was kept, or without the EDR's side of the run) cannot take protection away.
    const NO_LIST = 'This reading does not record what the EDRs had reported on the run when it was made, so it cannot take protection away. Only a later reading of the run can, and one is made only when the run\'s evidence changes while it is still being read.';
    const old = run({ ...lowering, evidence: null });
    expect((await request(app).get(`${P}/${old.reading}`)).body.confirm).toEqual({ ok: false, why: NO_LIST });
    const refused = await confirm(old.reading, 'The alert is from the run of the day before.');
    expect([refused.status, refused.body.error]).toEqual([409, NO_LIST]);
    expect(overrides()).toEqual([]);
    // It can still add evidence: that needs no list.
    const raising = run({ evidence: null });
    expect((await confirm(raising.reading)).status).toBe(201);
  });

  it('refuses a lowering the exit codes do not give once the evidence is set aside', async () => {
    await reviewOn();
    // The reading proposes "no verdict", but stage 1 ran to the end: with the alert set aside the run is Unprotected.
    const { reading, task } = run({
      checked: JSON.stringify({ status: 'accepted', kind: 'weaker', stage: 0, from: 'detected', to: 'none', evidence: ['E3'] }),
      answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'no_verdict', evidence: ['E3'] })),
    });
    const res = await confirm(reading);
    expect([res.status, res.body.error]).toEqual([409, 'Confirming this proposal would make the run read as "unprotected", not as "none" as it proposes']);
    expect(overrides()).toEqual([]);
    expect(es.confirmed(`${task}::S1`)).toEqual({});
  });

  it('refuses a lowering of a run the test itself saw blocked', async () => {
    await reviewOn();
    const { reading, task } = run(BLOCKED, BLOCKED_RESULT, { is_bundle_control: true, category: 'intel-driven' });
    const res = await confirm(reading);
    expect([res.status, res.body.error]).toEqual([409, NOT_ITS_OWN_RESULT]);
    expect(overrides()).toEqual([]);
    expect(es.confirmed(`${task}::S1`)).toEqual({});
    expect((await request(app).get(`${P}/${reading}`)).body.confirm).toEqual({ ok: false, why: NOT_ITS_OWN_RESULT });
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

describe('the run\'s result in the analytics store', () => {
  const reconcile = async () => (await import('../../services/readings/overrideProjection.js')).reconcileOverrideProjections();

  it('refuses when the store cannot be read, has no result of the run, or holds another result', async () => {
    await reviewOn();
    const UNREADABLE_STORE = 'The run\'s results could not be read from the analytics store, so the proposal cannot be confirmed now. Try again later.';
    const down = run({ task_id: 'task-down' });
    es.state.failSearch = true;
    expect([(await confirm(down.reading)).status, (await confirm(down.reading)).body.error]).toEqual([409, UNREADABLE_STORE]);
    es.state.failSearch = false;
    es.state.configured = false;
    expect((await confirm(down.reading)).body.error).toBe(UNREADABLE_STORE);
    es.state.configured = true;

    const missing = run({ task_id: 'task-missing' });
    es.docs.delete('task-missing::S2');
    expect((await confirm(missing.reading)).body.error).toBe(NO_DOCUMENT);

    // The stored exit code was rewritten (an EDR launch block does that): not the result the reading was given.
    const rewritten = run({ task_id: 'task-rewritten' });
    es.put('task-rewritten::S2', 126, ALERTED);
    expect((await confirm(rewritten.reading)).body.error).toBe('The run\'s result in the analytics store is not the result the reading was given');
    expect(overrides()).toEqual([]);
  });

  it('refuses when the rules no longer read the run as the reading found it', async () => {
    await reviewOn();
    // The alert that made the run Detected is no longer on its documents.
    const quiet = run({ task_id: 'task-quiet' }, RESULT, { is_bundle_control: true, category: 'intel-driven' });
    const res = await confirm(quiet.reading);
    expect([res.status, res.body.error]).toEqual([409, 'The run reads as "unprotected" now, not as "detected" as when the reading was made. Look at its latest reading.']);
    // An EDR's own evidence of the stop arrived since: nothing is left to confirm.
    const proven = run({ task_id: 'task-proven' }, RESULT, { ...ALERTED, defender_stage_detected: true, defender_stage_prevented: true });
    expect((await confirm(proven.reading)).body.error).toMatch(/^The run reads as "prevented" now/);
    expect(overrides()).toEqual([]);
  });

  it('keeps the confirmation when the write fails, says so, and the next pass writes it', async () => {
    await reviewOn();
    const { reading, task } = run();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    es.state.failBulk = true;
    const res = await confirm(reading);
    expect([res.status, res.body.data.effect]).toEqual([201, 'pending']);
    expect(es.confirmed(`${task}::S2`)).toEqual({});
    es.state.failBulk = false;
    expect(await reconcile()).toMatchObject({ applied: 1, failed: 0 });
    expect((await request(app).get(`${O}/1`)).body.data.effect).toBe('in_effect');
    expect(es.confirmed(`${task}::S2`)).toMatchObject({ confirmed_stage_prevented: true, confirmed_override_id: 1 });
  });

  it('takes the fields off when the override is revoked, also when that write fails at first', async () => {
    await reviewOn();
    const { reading, task } = run();
    const id = (await confirm(reading)).body.data.id as number;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    es.state.failBulk = true;
    const failed = await request(app).post(`${O}/${id}/revoke`).send({ reason: 'The alert was about another process.' });
    expect([failed.status, failed.body.data.effect]).toEqual([200, 'removing']);
    expect(es.confirmed(`${task}::S2`)).toMatchObject({ confirmed_override_id: id });
    es.state.failBulk = false;
    expect(await reconcile()).toMatchObject({ removed: 1 });
    expect([es.confirmed(`${task}::S1`), es.confirmed(`${task}::S2`)]).toEqual([{}, {}]);
    expect((await request(app).get(`${O}/${id}`)).body.data.effect).toBe('removed');

    // Confirmed again, and revoked with the store up: off at once.
    const again = (await confirm(reading)).body.data.id as number;
    expect(es.confirmed(`${task}::S2`)).toMatchObject({ confirmed_override_id: again });
    const revoked = await request(app).post(`${O}/${again}/revoke`).send({ reason: 'Confirmed on the wrong run.' });
    expect(revoked.body.data.effect).toBe('removed');
    expect(es.confirmed(`${task}::S2`)).toEqual({});
  });

  it('takes the fields off when revoking with confirming switched off', async () => {
    await reviewOn();
    const { reading, task } = run();
    const id = (await confirm(reading)).body.data.id as number;
    gate.on = false;
    expect((await request(app).post(`${O}/${id}/revoke`).send({ reason: 'Confirming was switched off.' })).body.data.effect).toBe('removed');
    expect(es.confirmed(`${task}::S2`)).toEqual({});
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
      id: second, source: 'reading', task_id: 'task-2', test: 'Encrypted tunnel C2', host: 'WS-014', kind: 'stopped_by_control', stage: 2,
      from: 'detected', to: 'prevented', reason: REASON, confirmed: { by: 'Ana Ruiz', at: expect.any(String) }, revoked: null,
      effect: 'in_effect',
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
    // A single-binary test that did not complete: the reading says a control stopped it.
    const stopped = {
      ...wholeRun,
      pack: JSON.stringify({ ...PACK, rule: { state: 'none', reason: 'The test did not complete.' }, stages: [], exit_code: 999 }),
    };
    const still = run({ ...stopped, task_id: 'task-still' }, { exit_code: 999 }, { category: 'intel-driven' });
    const ok = await confirm(still.reading);
    expect(ok.status).toBe(201);
    expect(ok.body.data).toMatchObject({ kind: 'stopped_by_control', stage: 0, from: 'none', to: 'prevented', effect: 'in_effect' });
    expect(es.confirmed('task-still')).toEqual({
      confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true, confirmed_override_id: 1,
    });

    // A watchdog-failed run with no result has no document a confirmation could stand on.
    const none = failedRun('task-none');
    const refused = await confirm(none.reading);
    expect([refused.status, refused.body.error]).toEqual([409, NO_DOCUMENT]);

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

  it('holds a proposal about an alert on a staged run to the same comparison', async () => {
    await reviewOn();
    const seen = { ...ALERT_SEEN, pack: JSON.stringify({ ...PACK, rule: RAN_PACK.rule }) };
    const bundle = (controls: unknown[]) => ({ bundle_id: 'test-uuid-001', controls });
    const changes: unknown[] = [
      { exit_code: 126, bundle_results: RESULT.bundle_results },
      { exit_code: 101, bundle_results: bundle([{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 126 }]) },
      { exit_code: 101, bundle_results: bundle([...RESULT.bundle_results.controls, { control_id: 'S3', exit_code: 101 }]) },
      // The same exit code, now reported as skipped.
      { exit_code: 101, bundle_results: bundle([{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999, skipped: true }]) },
      { exit_code: 101 },
    ];
    for (const [i, result] of changes.entries()) {
      const made = run({ ...seen, task_id: `task-w${i}` }, result, { is_bundle_control: true, category: 'intel-driven' });
      expect((await confirm(made.reading)).body.error).toBe(CHANGED);
    }
    expect(overrides()).toEqual([]);
    // The run as the reading was given it is confirmed: the alert is on every stage's document, as an EDR's own run-wide flag is.
    const same = run({ ...seen, task_id: 'task-same' }, RESULT, { is_bundle_control: true, category: 'intel-driven' });
    expect((await confirm(same.reading)).body.data).toMatchObject({ kind: 'alert_detected', from: 'unprotected', to: 'detected', effect: 'in_effect' });
    expect([es.confirmed('task-same::S1'), es.confirmed('task-same::S2')]).toEqual([
      { confirmed_detected: true, confirmed_override_id: 1 }, { confirmed_detected: true, confirmed_override_id: 1 },
    ]);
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
        insertOverride({ source: 'reading', task_id: task, org_id: 'org-001', reading_id: 1, kind: 'weaker', stage: 0, control_id: null, from_state: 'detected', to_state: 'none',
          reason: 'Confirmed by someone else first.', test: '', host: '', snapshot: '{}', confirmed_by: 'user_bo', confirmed_by_name: 'Bo', confirmed_at: '2026-12-19T11:00:00.000Z',
          projection_docs: null });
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
    const pack = JSON.stringify({ ...PACK, rule: RAN_PACK.rule, items: PACK.items.map((i) => (i.id === 'E4' ? { ...i, text: long } : i)) });
    const made = run(
      { ...ALERT_SEEN, pack, answer: JSON.stringify({ ...proposal({ kind: 'alert_detected', stage: 3, evidence: ['E4'], reason: long }), what_happened: long }) },
      RESULT, { is_bundle_control: true, category: 'intel-driven' },
    );
    const res = await confirm(made.reading);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ stage: 0, snapshot: { proposal: { kind: 'alert_detected', stage: 0 } } });
    expect(res.body.data.snapshot.evidence.map((e: { id: string }) => e.id)).toEqual(['E4']);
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

describe('what the console is told before it offers anything', () => {
  const revoke = (id: number) => request(app).post(`${O}/${id}/revoke`).send({ reason: 'The alert was about another process.' });

  it('says in the summary that confirming is available, and how many overrides are on record, each only when it says something', async () => {
    await reviewOn();
    const { reading } = run();
    // Nothing on record: the answer has no key about overrides.
    expect(Object.keys((await request(app).get(`${P}/summary`)).body).sort()).toEqual(['confirming', 'counted', 'counts', 'review']);
    expect((await request(app).get(`${P}/summary`)).body.confirming).toBe(true);

    const id = (await confirm(reading)).body.data.id as number;
    expect((await request(app).get(`${P}/summary`)).body.overrides).toBe(1);
    // A revoked override is still on record, and still counted: it must stay findable.
    expect((await revoke(id)).status).toBe(200);
    expect((await request(app).get(`${P}/summary`)).body.overrides).toBe(1);

    // With confirming and the review both off, the answer is the old one plus the count.
    gate.on = false;
    await request(app).post(BASE).send({ review: false });
    expect((await request(app).get(`${P}/summary`)).body).toEqual({ review: false, counts: null, overrides: 1 });
  });

  it('counts the caller organization\'s overrides only', async () => {
    await reviewOn();
    const { reading } = run();
    expect((await confirm(reading)).status).toBe(201);
    who.org = 'org-002';
    expect((await request(app).get(`${P}/summary`)).body).not.toHaveProperty('overrides');
  });

  it('says beside a proposal whether it can be confirmed, and why not', async () => {
    await reviewOn();
    const hint = async (reading: number) => (await request(app).get(`${P}/${reading}`)).body.confirm;

    const { reading } = run({ task_id: 'task-a' });
    expect(await hint(reading)).toEqual({ ok: true, from: 'detected', to: 'prevented' });

    const weaker = run({ task_id: 'task-b', checked: WEAKER, answer: JSON.stringify(proposal({ kind: 'weaker', stage: 0, weaker_to: 'unprotected', evidence: ['E3'] })) });
    expect(await hint(weaker.reading)).toEqual({ ok: true, from: 'detected', to: 'unprotected' });
    const blocked = run({ task_id: 'task-b2', ...BLOCKED }, BLOCKED_RESULT, { is_bundle_control: true, category: 'intel-driven' });
    expect(await hint(blocked.reading)).toEqual({ ok: false, why: NOT_ITS_OWN_RESULT });

    const dropped = run({ task_id: 'task-c', checked: DROPPED });
    expect((await hint(dropped.reading)).ok).toBe(false);

    const older = run({ task_id: 'task-d' });
    run({ task_id: 'task-d', checked: NONE, answer: JSON.stringify(proposal({ kind: 'none', stage: 0, evidence: [] })) });
    expect(await hint(older.reading)).toEqual({ ok: false, why: MOVED_ON });

    expect((await confirm(reading)).status).toBe(201);
    expect(await hint(reading)).toEqual({ ok: false, why: 'This run already has a confirmed override. Revoke it first.' });
  });

  it('gives every refusal the route gives from the database alone, in the route\'s words', async () => {
    await reviewOn();
    const hint = async (reading: number) => (await request(app).get(`${P}/${reading}`)).body.confirm;
    const same = async (reading: number, why: string) => {
      expect(await hint(reading)).toEqual({ ok: false, why });
      expect((await confirm(reading)).body.error).toBe(why);
    };

    // The run's result changed after the reading (a late result, another exit code).
    const changed = run({ task_id: 'task-a' }, { exit_code: 101, bundle_results: { controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 126 }] } });
    await same(changed.reading, CHANGED);

    // The task is gone (a reading has no foreign key to it).
    await same(store({ task_id: 'task-gone' }), 'The run this proposal is about no longer exists');

    // A run that failed with no result, read as a whole: there is no document for a confirmation to change.
    const failedPack = { ...PACK, run: { ...PACK.run, status: 'failed' }, rule: { state: 'none', reason: 'The run failed with no result.' }, stages: [], exit_code: null };
    const noResult = run({
      task_id: 'task-b', rule_state: 'none', pack: JSON.stringify(failedPack),
      answer: JSON.stringify({ ...proposal({ kind: 'stopped_by_control', stage: 0, evidence: ['E4'] }), stages: [] }),
      checked: JSON.stringify({ status: 'accepted', kind: 'stopped_by_control', stage: 0, from: 'none', to: 'prevented', evidence: ['E4'] }),
    }, null);
    testDb.prepare("UPDATE tasks SET status = 'failed', result = NULL WHERE id = 'task-b'").run();
    await same(noResult.reading, NO_DOCUMENT);
    expect(overrides()).toEqual([]);
  });

  it('leaves the analytics store to the route: the hint does not read it', async () => {
    await reviewOn();
    const { reading, task } = run();
    // The run's documents are gone from the store; the database still says the run is as the reading found it.
    for (const id of [...es.docs.keys()]) if (id.startsWith(`${task}::`)) es.docs.delete(id);
    expect((await request(app).get(`${P}/${reading}`)).body.confirm).toEqual({ ok: true, from: 'detected', to: 'prevented' });
    expect((await confirm(reading)).body.error).toBe(NO_DOCUMENT);
  });

  it('counts every organization\'s overrides for a caller with none, and refuses that caller under isolation', async () => {
    await reviewOn();
    const { reading } = run();
    expect((await confirm(reading)).status).toBe(201);
    who.org = undefined;
    expect((await request(app).get(`${P}/summary`)).body.overrides).toBe(1);
    process.env.REQUIRE_ORG_ISOLATION = 'true';
    expect((await request(app).get(`${P}/summary`)).status).toBe(403);
  });

  it('says nothing about confirming while it is off', async () => {
    await reviewOn();
    const { reading } = run();
    gate.on = false;
    const res = await request(app).get(`${P}/${reading}`);
    expect(Object.keys(res.body).sort()).toEqual(['data', 'success']);
    expect((await request(app).get(`${P}/summary`)).body).toEqual({ review: true, counts: expect.any(Object) });
  });
});

describe('the off switch, below the route', () => {
  it('refuses the write itself while confirming is off', () => {
    gate.on = false;
    expect(() => insertOverride({ source: 'reading', task_id: 't', org_id: null, reading_id: 1, kind: 'weaker', stage: 0, control_id: null, from_state: 'detected', to_state: 'none',
      reason: 'A reason of some length.', test: '', host: '', snapshot: '{}', confirmed_by: 'u', confirmed_by_name: null, confirmed_at: '2026-12-19T11:00:00.000Z',
      projection_docs: null }))
      .toThrow('Confirming proposals is not switched on for this install');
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
    // What reads an override decides what a run reads as. Every list here is closed on purpose: a new name in
    // one is a new way for an override to reach a verdict, and needs the maintainer's word.
    const ROUTES = 'api/readings.routes.ts';
    const STORE = 'services/readings/store.ts';
    const WRITER = 'services/readings/overrideProjection.ts';
    // A person's change by hand (MANUAL_VERDICT_OVERRIDES): its rules, and its routes beside the run's verdict.
    const MANUAL = 'services/readings/manualOverride.ts';
    const TASKS = 'api/agent/tasks.routes.ts';
    const lists: Record<string, string[]> = {
      // The record.
      run_verdict_overrides: ['services/agent/database.ts', STORE],
      insertOverride: [ROUTES, MANUAL, STORE],
      listOverrides: [ROUTES, STORE],
      revokeOverride: [ROUTES, STORE],
      activeOverrideOf: [TASKS, ROUTES, MANUAL, WRITER, STORE],
      overrideById: [TASKS, ROUTES, WRITER, STORE],
      setProjectionState: [WRITER, STORE],
      // The record onto the run's result documents: one module writes, and three places start it.
      applyProjection: [TASKS, ROUTES, WRITER],
      clearProjection: [ROUTES, WRITER],
      reconcileOverrideProjections: ['server.ts', WRITER],
      confirmedFieldsAtIngestion: ['services/agent/results.service.ts', WRITER],
      // The documents' fields into the rules: through the evidence source list, nowhere by name.
      evidenceSourceKeys: ['services/outcomes/vendors.ts', 'services/outcomes/verdict.ts', 'services/readings/confirmedFields.ts', 'services/reports/stageOutcome.ts'],
      CONFIRMED_SOURCE: ['services/analytics/elasticsearch.ts', 'services/outcomes/vendors.ts', 'services/outcomes/verdict.ts', 'services/reports/stageOutcome.ts'],
      // Evidence a person set aside: the rule helpers leave it out, through these and nowhere by name.
      setAsideFields: ['services/analytics/elasticsearch.ts', 'services/outcomes/edr.ts', 'services/outcomes/vendors.ts', 'services/outcomes/verdict.ts'],
      unlessSetAside: ['services/outcomes/vendors.ts', 'services/reports/stageOutcome.ts'],
      evidenceSetAside: ['services/outcomes/verdict.ts', 'services/reports/stageOutcome.ts'],
      // The field names themselves are spelled in one module; the two a lowering writes also where the rules define them.
      confirmed_stage_prevented: ['services/readings/confirmedFields.ts'],
      confirmed_override_id: ['services/readings/confirmedFields.ts'],
      confirmed_not_prevented: ['services/outcomes/vendors.ts', 'services/readings/confirmedFields.ts'],
      confirmed_not_detected: ['services/outcomes/vendors.ts', 'services/readings/confirmedFields.ts'],
      // What says that a person's confirmation is why a result reads as it does, or how many are in effect:
      // marks and a count beside the numbers. None of these is read to decide an outcome.
      confirmedChange: ['services/reports/reportParsers.ts', 'services/reports/stageOutcome.ts'],
      restsOnConfirmation: ['services/analytics/elasticsearch.ts', 'services/analytics/outcomeBreakdown.ts'],
      setAsideOnVendorEvidenceClause: ['services/analytics/elasticsearch.ts', 'services/outcomes/vendors.ts'],
      scoredByVendorsAloneClause: ['services/analytics/elasticsearch.ts', 'services/reports/stageOutcome.ts'],
      overridesInEffectAggs: ['services/analytics/elasticsearch.ts', 'services/readings/confirmedFields.ts', 'services/reports/reportQueries.ts'],
      overridesInEffectOf: ['services/analytics/elasticsearch.ts', 'services/readings/confirmedFields.ts', 'services/reports/reportParsers.ts'],
      getOverridesInEffect: ['api/analytics.routes.ts', 'services/analytics/elasticsearch.ts'],
    };
    for (const [name, expected] of Object.entries(lists)) expect([name, naming(name)]).toEqual([name, [...expected].sort()]);
  });
});

