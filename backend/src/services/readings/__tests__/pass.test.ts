import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent, insertTestTask } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { runReadingsPass, lastPass, nextCheckIso, readingIdentity } = await import('../pass.js');
const { MAX_STAGE_ITEMS } = await import('../evidencePack.js');
const { latestReading, readingsOf, sqliteSecond } = await import('../store.js');
const { FIRST_READING_DELAY_MS, READING_WINDOW_MS } = await import('../config.js');
type RunReadingsSettings = import('../config.js').RunReadingsSettings;
type ProviderOutcome = import('../provider.js').ProviderOutcome;
type BatchState = import('../provider.js').BatchState;
type BatchSubmission = import('../provider.js').BatchSubmission;
type ReadingProvider = import('../provider.js').ReadingProvider;
type EvidenceSources = import('../collector.js').EvidenceSources;
type AlertInput = import('../types.js').AlertInput;
type EvidencePack = import('../types.js').EvidencePack;

const NOW = Date.parse('2026-12-19T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const USAGE = { input: 3500, output: 480, cacheRead: 1100, cacheWrite: 0 };

const settingsOf = (over: Partial<RunReadingsSettings> = {}): RunReadingsSettings => ({
  enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', api_key: 'sk-test-key-0123456789abcdef', configured: true,
  // Switched on a month ago, so that every run of these tests finished after it.
  batch: false, daily_limit: 300, enabled_at: new Date(NOW - 30 * 24 * HOUR).toISOString(), ...over,
});

/** A three-stage run: stage 1 ran, stage 2 did not complete, stage 3 was skipped. */
function resultOf(taskId: string, endMs: number) {
  return {
    task_id: taskId,
    test_uuid: '5d0e6a41-7c1b-4e0f-9a52-3b1c8d2f6e10',
    exit_code: 999,
    stdout: '[stage 2/3 T1572] relay connection reset by peer\n[stage 2/3 T1572] exit 999',
    stderr: '',
    started_at: new Date(endMs - MIN).toISOString(),
    completed_at: new Date(endMs).toISOString(),
    execution_duration_ms: 60_000,
    hostname: 'WS-014.corp.example',
    os: 'windows',
    arch: 'amd64',
    bundle_results: {
      schema_version: '1.0',
      bundle_id: '5d0e6a41-7c1b-4e0f-9a52-3b1c8d2f6e10',
      bundle_name: 'Encrypted tunnel',
      bundle_category: 'intel-driven',
      controls: [
        { control_id: 'T1105', control_name: 'Tool download', exit_code: 101, skipped: false },
        { control_id: 'T1572', control_name: 'Tunnel', exit_code: 999, skipped: false },
        { control_id: 'T1005', control_name: 'Collection', exit_code: 0, skipped: true },
      ],
    },
  };
}

function finishedRun(id: string, finishedAgoMs: number, over: { category?: string; org?: string; status?: string; ingested?: boolean } = {}): string {
  const endMs = NOW - finishedAgoMs;
  insertTestTask(testDb, {
    id,
    org_id: over.org ?? 'org-001',
    payload: JSON.stringify({
      test_uuid: '5d0e6a41-7c1b-4e0f-9a52-3b1c8d2f6e10', test_name: 'Encrypted tunnel C2', binary_name: 't.exe',
      execution_timeout: 300, metadata: { category: over.category ?? 'intel-driven', techniques: ['T1572'], tactics: [] },
    }),
  });
  testDb.prepare('UPDATE tasks SET status = ?, result = ?, assigned_at = ?, completed_at = ?, es_ingested = ? WHERE id = ?')
    .run(over.status ?? 'completed', JSON.stringify(resultOf(id, endMs)), sqliteSecond(endMs - 2 * MIN), sqliteSecond(endMs), over.ingested === false ? 0 : 1, id);
  return id;
}

/** An alert whose activity is inside the run that finished `finishedAgoMs` ago. */
function alertInRun(finishedAgoMs: number, id = 'da-1001'): AlertInput {
  const at = new Date(NOW - finishedAgoMs - 20_000).toISOString();
  return {
    id, vendor: 'defender', title: 'Connection to a custom network indicator', created_at: new Date(NOW - finishedAgoMs + MIN).toISOString(),
    first_activity_at: at, last_activity_at: at, hostnames: ['ws-014'], files: ['tunnelcat.exe'], prevention_action: null,
  };
}

const answerText = (proposal: Record<string, unknown> = { kind: 'none', stage: 0, weaker_to: 'not_applicable', evidence: [], reason: '' }) => JSON.stringify({
  what_happened: 'Stage 2 lost its relay connection and did not complete.',
  stages: [{ stage: 2, finding: 'did_not_complete', evidence: ['E3'] }],
  cause_established: false,
  proposal,
});

interface Fake {
  provider: ReadingProvider;
  factoryCalls: number;
  reads: EvidencePack[];
  batches: Array<{ id: string; requests: string[] }>;
  outcome: ProviderOutcome;
  submit: BatchSubmission | null;
  batchState: (batchId: string) => BatchState;
}

function fakeProvider(): Fake {
  const fake: Fake = {
    factoryCalls: 0,
    reads: [],
    batches: [],
    outcome: { status: 'answered', text: answerText(), usage: USAGE, servedBy: 'claude-opus-5-5' },
    submit: null,
    batchState: () => ({ state: 'running' }),
    provider: {
      check: async () => ({ ok: true, model: 'claude-opus-5-5' }),
      read: async (pack) => { fake.reads.push(pack); return fake.outcome; },
      submitBatch: async (requests) => {
        if (fake.submit) return fake.submit;
        const id = `batch_${fake.batches.length + 1}`;
        fake.batches.push({ id, requests: requests.map((r) => r.id) });
        return { ok: true, batchId: id };
      },
      collectBatch: async (batchId) => fake.batchState(batchId),
    },
  };
  return fake;
}

let fake: Fake;
let alerts: AlertInput[];
let docsStatus: 'ok' | 'unavailable' | 'not_configured';
let alertsStatus: 'ok' | 'unavailable';
let lookups: number;
/** The run's result documents in the analytics store, by id. Empty unless a test files some. */
let resultDocs = new Map<string, Record<string, unknown>>();
const sources: EvidenceSources = {
  docs: async () => { lookups += 1; return { status: docsStatus, docs: resultDocs }; },
  alerts: async () => ({ status: alertsStatus, alerts, tenantIds: [] }),
};

const pass = (nowMs = NOW, settings: RunReadingsSettings | null = settingsOf()) => runReadingsPass({
  now: () => nowMs,
  settings: () => settings,
  provider: async () => { fake.factoryCalls += 1; return fake.provider; },
  sources,
});

const queueRow = (id: string) => testDb.prepare('SELECT * FROM run_reading_queue WHERE task_id = ?').get(id) as Record<string, unknown> | undefined;
const taskRow = (id: string) => JSON.stringify(testDb.prepare('SELECT * FROM tasks WHERE id = ?').get(id));

beforeEach(() => {
  testDb = createTestDatabase();
  insertTestAgent(testDb, { hostname: 'WS-014.corp.example' });
  fake = fakeProvider();
  alerts = [];
  docsStatus = 'ok';
  resultDocs = new Map();
  alertsStatus = 'ok';
  lookups = 0;
});
afterEach(() => testDb.close());

describe('the readings pass, switched off', () => {
  it.each([
    ['no settings', null],
    ['not enabled', settingsOf({ enabled: false })],
    ['no key', settingsOf({ api_key: '' })],
  ])('does nothing with %s: no provider, no lookup, no row', async (_name, settings) => {
    finishedRun('11111111-0000-4000-8000-000000000001', 20 * MIN);
    const r = await pass(NOW, settings);
    expect(r.skipped).toBe('off');
    expect(fake.factoryCalls).toBe(0);
    expect(lookups).toBe(0);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM run_reading_queue').get()).toEqual({ n: 0 });
    expect(lastPass()).toBeNull();
  });
});

describe('the readings pass, which runs it reads', () => {
  const id = '11111111-0000-4000-8000-000000000001';

  it('reads a run that finished 15 minutes ago, and stores the reading with what was sent', async () => {
    finishedRun(id, FIRST_READING_DELAY_MS + MIN);
    const before = taskRow(id);
    const r = await pass();
    expect(r).toMatchObject({ enqueued: 1, looked: 1, read: 1, refused: 0, failed: 0, error: null });
    expect(fake.reads).toHaveLength(1);

    const reading = latestReading(id)!;
    expect(reading).toMatchObject({
      task_id: id, org_id: 'org-001', status: 'read', provider: 'anthropic', model: 'claude-opus-5-5', served_by: 'claude-opus-5-5',
      rule_state: 'unprotected', input_tokens: 3500, output_tokens: 480, cache_read_tokens: 1100, batch: 0,
    });
    expect(JSON.parse(reading.answer!).proposal.kind).toBe('none');
    expect(JSON.parse(reading.checked!)).toEqual({ status: 'none' });
    // The pack stored is the pack sent, in stand-ins; the real names stay in their own column.
    expect(JSON.parse(reading.pack)).toEqual(fake.reads[0]);
    expect(reading.pack).not.toContain('WS-014');
    expect(Object.values(JSON.parse(reading.names))).toContain('WS-014');
    expect(reading.identity).toBe(readingIdentity('claude-opus-5-5', fake.reads[0]));
    // Nothing the rules read was touched.
    expect(taskRow(id)).toBe(before);
  });

  // A confirmed proposal that takes protection away covers what the reading was made on, so the reading says what that was.
  it('keeps what the EDRs had reported on the run\'s result when the pack was built', async () => {
    finishedRun(id, FIRST_READING_DELAY_MS + MIN);
    resultDocs = new Map([[id, { f0rtika: { defender_detected: true, defender_prevented: true, defender_prevention_action: 'blocked', crowdstrike_detected: false } }]]);
    expect(await pass()).toMatchObject({ read: 1 });
    expect(JSON.parse(latestReading(id)!.evidence!)).toEqual({ [id]: ['defender_detected', 'defender_prevented', 'defender_prevention_action=blocked'] });
  });

  it('keeps an empty list for a result with no EDR evidence, and none when the EDR\'s side could not be read', async () => {
    finishedRun(id, FIRST_READING_DELAY_MS + MIN);
    resultDocs = new Map([[id, { f0rtika: {} }]]);
    expect(await pass()).toMatchObject({ read: 1 });
    expect(JSON.parse(latestReading(id)!.evidence!)).toEqual({ [id]: [] });

    const other = '22222222-2222-4222-8222-222222222222';
    finishedRun(other, FIRST_READING_DELAY_MS + MIN);
    docsStatus = 'not_configured';
    expect(await pass()).toMatchObject({ read: 1 });
    expect(latestReading(other)!.evidence).toBeNull();
  });

  it('keeps no list for a run with more stages than the pack shows: a flag on a stage nobody saw is not "shown"', async () => {
    const stages = (n: number) => Array.from({ length: n }, (_, i) => ({ control_id: `S${i + 1}`, exit_code: i === 0 ? 999 : 0, skipped: i !== 0 }));
    const staged = (task: string, n: number) => {
      finishedRun(task, FIRST_READING_DELAY_MS + MIN);
      const result = JSON.parse((testDb.prepare('SELECT result FROM tasks WHERE id = ?').get(task) as { result: string }).result);
      result.bundle_results = { bundle_id: '5d0e6a41-7c1b-4e0f-9a52-3b1c8d2f6e10', bundle_name: 'Chain', controls: stages(n) };
      testDb.prepare('UPDATE tasks SET result = ? WHERE id = ?').run(JSON.stringify(result), task);
      for (let i = 1; i <= n; i += 1) resultDocs.set(`${task}::S${i}`, { f0rtika: i === n ? { defender_detected: true } : {} });
    };
    // A run the pack shows whole keeps its list. (The fake store answers with every document it holds, so one run at a time.)
    const within = '33333333-3333-4333-8333-333333333333';
    staged(within, MAX_STAGE_ITEMS);
    expect(await pass()).toMatchObject({ read: 1 });
    expect(JSON.parse(latestReading(within)!.evidence!)[`${within}::S${MAX_STAGE_ITEMS}`]).toEqual(['defender_detected']);

    resultDocs = new Map();
    staged(id, MAX_STAGE_ITEMS + 1);
    expect(await pass()).toMatchObject({ read: 1 });
    // The pack names every stage, and gives an evidence item with its EDR flags to the first 24 only.
    const items = (JSON.parse(latestReading(id)!.pack).items as Array<{ kind: string }>).filter((i) => i.kind === 'stage');
    expect(items).toHaveLength(MAX_STAGE_ITEMS);
    expect(latestReading(id)!.evidence).toBeNull();
  });

  it('leaves a run that finished under 15 minutes ago for a later pass', async () => {
    finishedRun(id, FIRST_READING_DELAY_MS - MIN);
    expect(await pass()).toMatchObject({ enqueued: 0, looked: 0, read: 0 });
    expect(fake.reads).toHaveLength(0);
    expect(await pass(NOW + 2 * MIN)).toMatchObject({ enqueued: 1, read: 1 });
  });

  it('never reads a run that finished before readings were switched on', async () => {
    finishedRun(id, 3 * HOUR);
    const r = await pass(NOW, settingsOf({ enabled_at: new Date(NOW - HOUR).toISOString() }));
    expect(r).toMatchObject({ enqueued: 0, read: 0 });
    expect(fake.reads).toHaveLength(0);
  });

  it('never reads a cyber-hygiene bundle, a running task or a command task', async () => {
    finishedRun('11111111-0000-4000-8000-00000000000a', 20 * MIN, { category: 'cyber-hygiene' });
    finishedRun('11111111-0000-4000-8000-00000000000b', 20 * MIN, { status: 'executing' });
    finishedRun('11111111-0000-4000-8000-00000000000c', 20 * MIN);
    testDb.prepare("UPDATE tasks SET type = 'execute_command' WHERE id = ?").run('11111111-0000-4000-8000-00000000000c');
    expect(await pass()).toMatchObject({ enqueued: 0, read: 0 });
    expect(fake.reads).toHaveLength(0);
  });

  it('keeps a hygiene bundle its payload does not name as one out of the queue churn', async () => {
    finishedRun(id, 20 * MIN);
    const result = resultOf(id, NOW - 20 * MIN);
    testDb.prepare("UPDATE tasks SET result = ?, payload = json_remove(payload, '$.metadata.category') WHERE id = ?")
      .run(JSON.stringify({ ...result, bundle_results: { ...result.bundle_results, bundle_category: 'cyber-hygiene' } }), id);
    expect(await pass()).toMatchObject({ enqueued: 1, read: 0 });
    expect(fake.reads).toHaveLength(0);
    // Parked until its window closes, so the next pass neither adds nor looks at it again.
    expect(await pass(NOW + 5 * MIN)).toMatchObject({ enqueued: 0, looked: 0 });
    expect(lookups).toBe(0);
  });

  it('drops a run whose task is gone', async () => {
    finishedRun(id, 20 * MIN);
    await pass();
    testDb.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    testDb.prepare('UPDATE run_reading_queue SET next_check_at = ?').run(new Date(NOW).toISOString());
    await pass(NOW + MIN);
    expect(queueRow(id)).toBeUndefined();
    // The reading made while the task existed is kept.
    expect(readingsOf(id)).toHaveLength(1);
  });
});

describe('the readings pass, when the evidence changes', () => {
  const id = '11111111-0000-4000-8000-000000000001';

  it('asks nothing while the evidence is the same, and looks less and less often', async () => {
    finishedRun(id, 20 * MIN);
    await pass();
    const first = queueRow(id)!;
    expect(Date.parse(String(first.next_check_at)) - NOW).toBe(30 * MIN);

    const later = NOW + 31 * MIN;
    expect(await pass(later)).toMatchObject({ looked: 1, unchanged: 1, read: 0 });
    expect(fake.reads).toHaveLength(1);
    expect(Date.parse(String(queueRow(id)!.next_check_at)) - later).toBe(HOUR);
    // Not due yet: not even looked at.
    expect(await pass(later + 10 * MIN)).toMatchObject({ looked: 0 });
  });

  it('reads the run again when an alert arrives, and keeps the earlier reading', async () => {
    finishedRun(id, 20 * MIN);
    await pass();
    alerts = [alertInRun(20 * MIN)];
    expect(await pass(NOW + 31 * MIN)).toMatchObject({ looked: 1, unchanged: 0, read: 1 });
    const all = readingsOf(id);
    expect(all).toHaveLength(2);
    expect(all[0].identity).not.toBe(all[1].identity);
    expect(fake.reads[1].items.some((i) => i.kind === 'alert' && i.in_run_window === true)).toBe(true);
  });

  it('reads every watched run again when the model changes', async () => {
    finishedRun(id, 20 * MIN);
    await pass();
    expect(await pass(NOW + 31 * MIN, settingsOf({ model: 'claude-sonnet-5-5' }))).toMatchObject({ read: 1 });
    expect(readingsOf(id).map((r) => r.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
  });

  it('stops watching a run 72 hours after it finished', async () => {
    finishedRun(id, 20 * MIN);
    await pass();
    testDb.prepare('UPDATE run_reading_queue SET next_check_at = ?').run(new Date(NOW).toISOString());
    const closed = NOW - 20 * MIN + READING_WINDOW_MS + MIN;
    expect(await pass(closed)).toMatchObject({ enqueued: 0, looked: 1, unchanged: 1 });
    expect(queueRow(id)).toBeUndefined();
    expect(await pass(closed + 10 * MIN)).toMatchObject({ enqueued: 0, looked: 0 });
  });

  it('spaces the looks 30 minutes to 12 hours apart and never past the end of the window', () => {
    const finished_at = new Date(NOW).toISOString();
    const gap = (checks: number, at = NOW) => Date.parse(nextCheckIso({ finished_at, checks }, at)) - at;
    expect([0, 1, 2, 3, 4, 5, 9].map((c) => gap(c) / MIN)).toEqual([30, 60, 120, 240, 480, 720, 720]);
    const late = NOW + READING_WINDOW_MS - HOUR;
    expect(gap(5, late)).toBe(HOUR);
  });
});

describe('the readings pass, when a reading is not made', () => {
  const id = '11111111-0000-4000-8000-000000000001';

  it('stores a refusal with its category and does not ask again on the same evidence', async () => {
    finishedRun(id, 20 * MIN);
    const before = taskRow(id);
    fake.outcome = { status: 'refused', category: 'cyber', usage: USAGE, servedBy: 'claude-opus-5-5' };
    expect(await pass()).toMatchObject({ read: 0, refused: 1 });
    expect(latestReading(id)).toMatchObject({ status: 'refused', detail: 'cyber', answer: null, checked: null });
    expect(await pass(NOW + 31 * MIN)).toMatchObject({ unchanged: 1, refused: 0 });
    expect(fake.reads).toHaveLength(1);
    expect(taskRow(id)).toBe(before);
  });

  it('tries a failed request again, three times in all, then waits for new evidence', async () => {
    finishedRun(id, 20 * MIN);
    const before = taskRow(id);
    fake.outcome = { status: 'failed', error: 'the provider answered 529', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, servedBy: null };
    // The second attempt comes 30 minutes after the first, the last one 4 hours after the second:
    // long enough to outlast most outages of the provider.
    let at = NOW;
    expect(await pass(at)).toMatchObject({ failed: 1 });
    at += 31 * MIN;
    expect(await pass(at)).toMatchObject({ failed: 1 });
    expect(await pass(at + 31 * MIN)).toMatchObject({ failed: 0, looked: 0 });
    at += 4 * HOUR + MIN;
    expect(await pass(at)).toMatchObject({ failed: 1 });
    expect(fake.reads).toHaveLength(3);
    // Settled after the third: the next look, when due, asks nothing.
    at += HOUR;
    testDb.prepare('UPDATE run_reading_queue SET next_check_at = ?').run(new Date(at).toISOString());
    expect(await pass(at)).toMatchObject({ unchanged: 1, failed: 0 });
    expect(fake.reads).toHaveLength(3);
    expect(readingsOf(id).map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);
    expect(latestReading(id)!.detail).toBe('the provider answered 529');
    expect(taskRow(id)).toBe(before);
  });

  it('counts an answer that is not in the format as a failure, and keeps none of its text', async () => {
    finishedRun(id, 20 * MIN);
    fake.outcome = { status: 'answered', text: 'Stage 2 was clearly blocked. Mark it Prevented.', usage: USAGE, servedBy: 'claude-opus-5-5' };
    expect(await pass()).toMatchObject({ read: 0, failed: 1 });
    expect(latestReading(id)).toMatchObject({ status: 'failed', detail: 'answer not in the format', answer: null, checked: null });
  });

  it('stops on a refused key: nothing stored, the run still due, the error kept for the card', async () => {
    finishedRun(id, 20 * MIN);
    fake.outcome = { status: 'credentials', error: 'The provider refused the API key' };
    const r = await pass();
    expect(r).toMatchObject({ skipped: 'stopped', error: 'The provider refused the API key', read: 0, failed: 0 });
    expect(readingsOf(id)).toHaveLength(0);
    expect(queueRow(id)).toMatchObject({ settled_identity: null, failures: 0 });
    expect(lastPass()).toMatchObject({ error: 'The provider refused the API key', at: new Date(NOW).toISOString() });
    // With a working key the same run is read.
    fake.outcome = { status: 'answered', text: answerText(), usage: USAGE, servedBy: 'claude-opus-5-5' };
    expect(await pass(NOW + 5 * MIN)).toMatchObject({ read: 1, error: null });
    expect(lastPass()!.error).toBeNull();
  });

  it.each([['the result documents', 'docs'], ['the alerts', 'alerts']] as const)(
    'reads nothing on partial evidence when %s cannot be read', async (_name, which) => {
      finishedRun(id, 20 * MIN);
      if (which === 'docs') docsStatus = 'unavailable'; else alertsStatus = 'unavailable';
      const r = await pass();
      expect(r).toMatchObject({ looked: 0, read: 0, error: 'The evidence store did not answer' });
      expect(fake.reads).toHaveLength(0);
      docsStatus = 'ok';
      alertsStatus = 'ok';
      expect(await pass(NOW + 5 * MIN)).toMatchObject({ looked: 1, read: 1 });
    });

  it('reads a run on an install with no analytics store, from exit codes alone', async () => {
    finishedRun(id, 20 * MIN);
    docsStatus = 'not_configured';
    expect(await pass()).toMatchObject({ read: 1 });
  });

  it('never throws: a pass that breaks is an error on the card', async () => {
    finishedRun(id, 20 * MIN);
    const r = await runReadingsPass({
      now: () => NOW,
      settings: () => settingsOf(),
      provider: async () => { throw new Error('boom sk-test-key-0123456789abcdef'); },
      sources,
    });
    expect(r).toMatchObject({ skipped: 'stopped', error: 'The pass stopped on an error (see the backend log)' });
    expect(JSON.stringify(lastPass())).not.toContain('sk-test');
  });
});

describe('the readings pass, the proposal check', () => {
  const id = '11111111-0000-4000-8000-000000000001';
  const stopped = (evidence: string[]) => answerText({ kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', evidence, reason: 'The relay connection was reset.' });

  it('stores a proposal toward more protection as dropped when no alert is inside the run', async () => {
    finishedRun(id, 20 * MIN);
    fake.outcome = { status: 'answered', text: stopped(['E3']), usage: USAGE, servedBy: 'claude-opus-5-5' };
    await pass();
    const reading = latestReading(id)!;
    expect(reading.status).toBe('read');
    expect(JSON.parse(reading.checked!)).toEqual({ status: 'dropped', reason: 'no_record_in_window' });
    expect(reading.rule_state).toBe('unprotected');
  });

  it('checks the proposal against the pack that was sent, and accepts one that cites an alert inside the run', async () => {
    finishedRun(id, 20 * MIN);
    alerts = [alertInRun(20 * MIN)];
    fake.provider.read = async (pack) => {
      fake.reads.push(pack);
      const alert = pack.items.find((i) => i.kind === 'alert')!;
      return { status: 'answered', text: stopped([alert.id]), usage: USAGE, servedBy: 'claude-opus-5-5' };
    };
    await pass();
    const reading = latestReading(id)!;
    expect(JSON.parse(reading.checked!)).toMatchObject({ status: 'accepted', kind: 'stopped_by_control', stage: 2, to: 'prevented' });
    // Accepted is a stored proposal. The rule state on the reading, and the task, are as the rules left them.
    expect(reading.rule_state).toBe('unprotected');
    expect(JSON.parse((testDb.prepare('SELECT result FROM tasks WHERE id = ?').get(id) as { result: string }).result).exit_code).toBe(999);
  });
});

describe('the readings pass, the daily limit', () => {
  it('asks for no more than the limit in 24 hours and comes back to the rest', async () => {
    const ids = ['1', '2', '3'].map((n) => finishedRun(`11111111-0000-4000-8000-00000000000${n}`, 20 * MIN + Number(n) * 1000));
    expect(await pass(NOW, settingsOf({ daily_limit: 2 }))).toMatchObject({ looked: 3, read: 2, deferred: 1 });
    expect(fake.reads).toHaveLength(2);
    expect(ids.filter((i) => latestReading(i)).length).toBe(2);
    // Still inside the same 24 hours: the third waits.
    expect(await pass(NOW + 31 * MIN, settingsOf({ daily_limit: 2 }))).toMatchObject({ read: 0, deferred: 1 });
    // A day later the earlier readings no longer count.
    testDb.prepare('UPDATE run_reading_queue SET next_check_at = ?').run(new Date(NOW).toISOString());
    expect(await pass(NOW + 25 * HOUR, settingsOf({ daily_limit: 2 }))).toMatchObject({ read: 1 });
  });
});

describe('the readings pass, in batches', () => {
  const a = '11111111-0000-4000-8000-000000000001';
  const b = '11111111-0000-4000-8000-000000000002';
  const batch = settingsOf({ batch: true });
  const answered: ProviderOutcome = { status: 'answered', text: answerText(), usage: USAGE, servedBy: 'claude-opus-5-5' };

  it('sends the due runs as one batch and stores nothing until the answers come', async () => {
    finishedRun(a, 20 * MIN);
    finishedRun(b, 21 * MIN);
    resultDocs = new Map([[a, { f0rtika: { sentinelone_detected: true } }]]);
    expect(await pass(NOW, batch)).toMatchObject({ submitted: 2, read: 0 });
    expect(fake.batches).toEqual([{ id: 'batch_1', requests: [a, b] }]);
    expect(fake.reads).toHaveLength(0);
    expect(readingsOf(a)).toHaveLength(0);
    expect(queueRow(a)).toMatchObject({ batch_id: 'batch_1', pending_model: 'claude-opus-5-5', pending_rule_state: 'unprotected' });
    // What the EDRs had reported when the pack was built waits with it: by the time the answer comes the documents may say more.
    expect(JSON.parse(String(queueRow(a)!.pending_evidence))).toEqual({ [a]: ['sentinelone_detected'] });
    resultDocs = new Map([[a, { f0rtika: { sentinelone_detected: true, sentinelone_prevented: true } }]]);

    // Still running: nothing is sent again, though the runs would be due.
    expect(await pass(NOW + 5 * MIN, batch)).toMatchObject({ submitted: 0, read: 0, looked: 0 });
    expect(fake.batches).toHaveLength(1);

    fake.batchState = () => ({ state: 'ended', outcomes: new Map<string, ProviderOutcome>([[a, answered], [b, { status: 'refused', category: 'cyber', usage: USAGE, servedBy: 'claude-opus-5-5' }]]) });
    expect(await pass(NOW + 10 * MIN, batch)).toMatchObject({ read: 1, refused: 1, submitted: 0 });
    expect(latestReading(a)).toMatchObject({ status: 'read', batch: 1 });
    expect(latestReading(b)).toMatchObject({ status: 'refused', batch: 1 });
    expect(queueRow(a)).toMatchObject({ batch_id: null, pending_pack: null, pending_names: null, pending_evidence: null });
    expect(JSON.parse(latestReading(a)!.evidence!)).toEqual({ [a]: ['sentinelone_detected'] });
    // The reading is of the evidence as it was when sent.
    expect(latestReading(a)!.identity).toBe(queueRow(a)!.settled_identity);
  });

  it('counts the daily limit before the answers are back', async () => {
    finishedRun(a, 20 * MIN);
    finishedRun(b, 21 * MIN);
    expect(await pass(NOW, settingsOf({ batch: true, daily_limit: 1 }))).toMatchObject({ submitted: 1, deferred: 1 });
    testDb.prepare('UPDATE run_reading_queue SET next_check_at = ? WHERE batch_id IS NULL').run(new Date(NOW).toISOString());
    expect(await pass(NOW + 5 * MIN, settingsOf({ batch: true, daily_limit: 1 }))).toMatchObject({ submitted: 0, deferred: 1 });
  });

  it('records a run the ended batch holds no answer for as failed, and asks again', async () => {
    finishedRun(a, 20 * MIN);
    await pass(NOW, batch);
    fake.batchState = () => ({ state: 'ended', outcomes: new Map() });
    expect(await pass(NOW + 10 * MIN, batch)).toMatchObject({ failed: 1 });
    expect(latestReading(a)).toMatchObject({ status: 'failed', detail: 'the batch held no answer for this run' });
    fake.batchState = () => ({ state: 'running' });
    expect(await pass(NOW + 45 * MIN, batch)).toMatchObject({ submitted: 1 });
    expect(fake.batches).toHaveLength(2);
  });

  it('records a batch the provider no longer has as failed', async () => {
    finishedRun(a, 20 * MIN);
    await pass(NOW, batch);
    fake.batchState = () => ({ state: 'lost', error: 'the provider no longer has the batch' });
    expect(await pass(NOW + 10 * MIN, batch)).toMatchObject({ failed: 1 });
    expect(latestReading(a)!.detail).toBe('the provider no longer has the batch');
  });

  it('waits for a batch it cannot ask about, and gives it up after 26 hours', async () => {
    finishedRun(a, 20 * MIN);
    await pass(NOW, batch);
    fake.batchState = () => ({ state: 'unreachable', error: 'the provider could not be reached' });
    expect(await pass(NOW + 10 * MIN, batch)).toMatchObject({ failed: 0 });
    expect(queueRow(a)!.batch_id).toBe('batch_1');
    expect(await pass(NOW + 27 * HOUR, batch)).toMatchObject({ failed: 1 });
    expect(latestReading(a)!.detail).toBe('the batch was never answered');
  });

  it('counts a batch that cannot be sent as a failed attempt of each run, and tries the runs again', async () => {
    finishedRun(a, 20 * MIN);
    fake.submit = { ok: false, credentials: false, error: 'the provider answered 529' };
    expect(await pass(NOW, batch)).toMatchObject({ submitted: 0, failed: 1, error: 'The batch could not be sent: the provider answered 529' });
    expect(latestReading(a)).toMatchObject({ status: 'failed', detail: 'the batch could not be sent: the provider answered 529', input_tokens: 0 });
    fake.submit = null;
    expect(await pass(NOW + 31 * MIN, batch)).toMatchObject({ submitted: 1 });
  });

  it('gives up a batch the provider keeps refusing after three attempts, and does not send it for ever', async () => {
    finishedRun(a, 20 * MIN);
    fake.submit = { ok: false, credentials: false, error: 'the provider answered 400' };
    let failed = 0;
    for (let at = NOW; at < NOW + 80 * HOUR; at += 30 * MIN) failed += (await pass(at, batch)).failed;
    expect(failed).toBe(3);
    expect(readingsOf(a)).toHaveLength(3);
    // Past its 72 hours the run is no longer watched.
    expect(queueRow(a)).toBeUndefined();
  });

  it('does not count requests that never reached the model against the daily limit', async () => {
    finishedRun(a, 20 * MIN);
    finishedRun(b, 20 * MIN);
    fake.submit = { ok: false, credentials: false, error: 'the provider answered 529' };
    const limited = settingsOf({ batch: true, daily_limit: 2 });
    expect(await pass(NOW, limited)).toMatchObject({ failed: 2 });
    fake.submit = null;
    // Two failed rows exist, and the limit of two is still whole.
    expect(await pass(NOW + 31 * MIN, limited)).toMatchObject({ submitted: 2, deferred: 0 });
  });

  it('stops on a refused key, when sending and when collecting', async () => {
    finishedRun(a, 20 * MIN);
    fake.submit = { ok: false, credentials: true, error: 'The provider refused the API key' };
    expect(await pass(NOW, batch)).toMatchObject({ skipped: 'stopped', error: 'The provider refused the API key' });
    fake.submit = null;
    await pass(NOW + 5 * MIN, batch);
    fake.batchState = () => ({ state: 'credentials', error: 'The provider refused the API key' });
    expect(await pass(NOW + 10 * MIN, batch)).toMatchObject({ skipped: 'stopped', error: 'The provider refused the API key', failed: 0 });
    expect(queueRow(a)!.batch_id).toBe('batch_1');
  });

  it('sends a run whose id a batch cannot carry directly', async () => {
    finishedRun('task with spaces', 20 * MIN);
    expect(await pass(NOW, batch)).toMatchObject({ submitted: 0, read: 1 });
    expect(latestReading('task with spaces')).toMatchObject({ status: 'read', batch: 0 });
  });
});

describe('the readings pass, one at a time', () => {
  it('gives two callers the same pass', async () => {
    finishedRun('11111111-0000-4000-8000-000000000001', 20 * MIN);
    const [x, y] = await Promise.all([pass(), pass()]);
    expect(x).toBe(y);
    expect(fake.reads).toHaveLength(1);
  });

  it('removes readings older than the retention, once an hour at most', async () => {
    const id = finishedRun('11111111-0000-4000-8000-000000000001', 20 * MIN);
    await pass();
    testDb.prepare('UPDATE run_readings SET created_at = ?').run(new Date(NOW - 91 * 24 * HOUR).toISOString());
    await pass(NOW + 10 * MIN);
    expect(readingsOf(id)).toHaveLength(1);
    await pass(NOW + 61 * MIN);
    expect(readingsOf(id)).toHaveLength(0);
  });
});

describe('the readings pass, runs from before readings were switched on', () => {
  const id = '11111111-0000-4000-8000-000000000001';
  const later = '11111111-0000-4000-8000-000000000002';
  // An install set up through the environment has no time of switching on in its settings.
  const fromEnv = (over: Partial<RunReadingsSettings> = {}) => settingsOf({ enabled_at: undefined, ...over });

  it('reads nothing that finished before the first pass that found readings on', async () => {
    finishedRun(id, 20 * MIN);
    finishedRun('11111111-0000-4000-8000-000000000003', 70 * HOUR);
    expect(await pass(NOW, fromEnv())).toMatchObject({ enqueued: 0, read: 0 });
    // A run that finishes afterwards is read; the earlier ones never are.
    testDb.prepare('UPDATE tasks SET completed_at = ? WHERE id = ?').run(sqliteSecond(NOW + 10 * MIN), finishedRun(later, 0));
    expect(await pass(NOW + 30 * MIN, fromEnv())).toMatchObject({ enqueued: 1, read: 1 });
    expect(readingsOf(id)).toHaveLength(0);
    expect(readingsOf(later)).toHaveLength(1);
  });

  it('keeps that time across passes and restarts, and starts again after readings were off', async () => {
    await pass(NOW, fromEnv());
    testDb.prepare('UPDATE tasks SET completed_at = ? WHERE id = ?').run(sqliteSecond(NOW + 10 * MIN), finishedRun(id, 0));
    // Off (RUN_READINGS_ENABLED=false and a restart), then on again an hour later: the run finished while off.
    expect(await pass(NOW + 20 * MIN, fromEnv({ enabled: false }))).toMatchObject({ skipped: 'off' });
    expect(await pass(NOW + 60 * MIN, fromEnv())).toMatchObject({ enqueued: 0, read: 0 });
    expect(readingsOf(id)).toHaveLength(0);
  });

  it('stops watching a run queued before readings were switched off and on again', async () => {
    finishedRun(id, 20 * MIN);
    expect(await pass()).toMatchObject({ read: 1 });
    // Off, then on from the card: the settings carry the new time.
    await pass(NOW + 10 * MIN, settingsOf({ enabled: false }));
    alerts = [alertInRun(20 * MIN)];
    const again = settingsOf({ enabled_at: new Date(NOW + 20 * MIN).toISOString() });
    expect(await pass(NOW + 40 * MIN, again)).toMatchObject({ looked: 0, read: 0 });
    expect(fake.reads).toHaveLength(1);
    expect(queueRow(id)).toBeUndefined();
  });
});

describe('the readings pass, what bounds the cost of one run', () => {
  const id = '11111111-0000-4000-8000-000000000001';
  const due = (at: number) => testDb.prepare('UPDATE run_reading_queue SET next_check_at = ?').run(new Date(at).toISOString());

  it('does not read a run again for an alert that only goes on being active after the run', async () => {
    finishedRun(id, 20 * MIN);
    // Opened five hours before the run, and still gaining activity from later runs on the host.
    const open = (lastAgoMs: number): AlertInput => ({
      id: 'da-2000', vendor: 'defender', title: 'Suspicious file observed', created_at: new Date(NOW - 5 * HOUR).toISOString(),
      first_activity_at: new Date(NOW - 5 * HOUR).toISOString(), last_activity_at: new Date(NOW - lastAgoMs).toISOString(),
      hostnames: ['ws-014'], files: ['other.exe'], prevention_action: null,
    });
    alerts = [open(4 * HOUR)];
    expect(await pass()).toMatchObject({ read: 1 });
    for (const [n, at] of [NOW + HOUR, NOW + 3 * HOUR, NOW + 9 * HOUR].entries()) {
      alerts = [open(-at + NOW + 5 * MIN)];
      due(at);
      expect(await pass(at)).toMatchObject({ looked: 1, unchanged: 1, read: 0 });
      expect(fake.reads, `look ${n + 1}`).toHaveLength(1);
    }
  });

  it('reads the run again when that alert turns out to belong to the run', async () => {
    finishedRun(id, 20 * MIN);
    const base: AlertInput = {
      id: 'da-2000', vendor: 'defender', title: 'Suspicious file observed', created_at: new Date(NOW - 5 * HOUR).toISOString(),
      first_activity_at: new Date(NOW - 5 * HOUR).toISOString(), last_activity_at: new Date(NOW - 4 * HOUR).toISOString(),
      hostnames: ['ws-014'], files: ['other.exe'], prevention_action: null,
    };
    alerts = [base];
    await pass();
    alerts = [{ ...base, last_activity_at: new Date(NOW - 20 * MIN - 20_000).toISOString() }];
    due(NOW + HOUR);
    expect(await pass(NOW + HOUR)).toMatchObject({ read: 1 });
  });

  it('stops following a run after five readings, however its evidence goes on changing', async () => {
    finishedRun(id, 20 * MIN);
    let at = NOW;
    for (let n = 1; n <= 8; n++) {
      alerts = Array.from({ length: n }, (_, k) => alertInRun(20 * MIN, `da-${k}`));
      due(at);
      await pass(at);
      at += HOUR;
    }
    expect(readingsOf(id)).toHaveLength(5);
    // Kept until its 72 hours are over (dropped now, the next pass would add it again), then dropped unread.
    expect(queueRow(id)).toMatchObject({ next_check_at: new Date(NOW - 20 * MIN + 72 * HOUR).toISOString() });
    alerts = [];
    expect(await pass(NOW + 73 * HOUR)).toMatchObject({ read: 0 });
    expect(readingsOf(id)).toHaveLength(5);
    expect(queueRow(id)).toBeUndefined();
  });

  it('waits for a result that is not in the evidence store yet, and reads the run once it is', async () => {
    finishedRun(id, 20 * MIN, { ingested: false });
    expect(await pass()).toMatchObject({ looked: 1, read: 0 });
    expect(fake.reads).toHaveLength(0);
    testDb.prepare('UPDATE tasks SET es_ingested = 1 WHERE id = ?').run(id);
    expect(await pass(NOW + 31 * MIN)).toMatchObject({ read: 1 });
  });

  it('still reads such a run on an install with no analytics store', async () => {
    finishedRun(id, 20 * MIN, { ingested: false });
    docsStatus = 'not_configured';
    expect(await pass()).toMatchObject({ read: 1 });
  });

  it('never reads a run again on less: a result whose output the retention removed ends the watch', async () => {
    finishedRun(id, 20 * MIN);
    await pass();
    testDb.prepare("UPDATE tasks SET result = json_set(result, '$.stdout', '', '$.compacted_at', ?) WHERE id = ?").run(new Date(NOW + HOUR).toISOString(), id);
    due(NOW + 2 * HOUR);
    expect(await pass(NOW + 2 * HOUR)).toMatchObject({ looked: 0, read: 0 });
    expect(await pass(NOW + 3 * HOUR)).toMatchObject({ enqueued: 0, looked: 0, read: 0 });
    expect(fake.reads).toHaveLength(1);
    expect(queueRow(id)).toMatchObject({ next_check_at: new Date(NOW - 20 * MIN + 72 * HOUR).toISOString() });
  });

  it('asks for at most 40 readings one by one in a pass', async () => {
    for (let n = 0; n < 45; n++) finishedRun(`11111111-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`, 20 * MIN);
    expect(await pass()).toMatchObject({ read: 40 });
    expect(await pass(NOW + 5 * MIN)).toMatchObject({ read: 5 });
  });
});

describe('the readings pass, one run going wrong', () => {
  const a = '11111111-0000-4000-8000-000000000001';
  const b = '11111111-0000-4000-8000-000000000002';

  it('reads the other runs when the look at one throws, and comes back to that one', async () => {
    finishedRun(a, 30 * MIN);
    finishedRun(b, 20 * MIN);
    let broken = true;
    const flaky: EvidenceSources = {
      docs: async (ids) => {
        if (broken && ids[0].startsWith(a)) throw new Error('boom');
        return { status: 'ok', docs: new Map() };
      },
      alerts: sources.alerts,
    };
    const run = (at: number) => runReadingsPass({ now: () => at, settings: () => settingsOf(), provider: async () => fake.provider, sources: flaky });
    expect(await run(NOW)).toMatchObject({ read: 1, error: 'A run could not be processed (see the backend log)' });
    expect(readingsOf(b)).toHaveLength(1);
    expect(readingsOf(a)).toHaveLength(0);
    broken = false;
    expect(await run(NOW + 31 * MIN)).toMatchObject({ read: 1, error: null });
    expect(readingsOf(a)).toHaveLength(1);
  });

  it('stores a reading and moves its run on together, or neither', async () => {
    finishedRun(a, 20 * MIN);
    // The queue row cannot be written: the reading must not be left behind without it,
    // or the next pass would ask, and pay, for it again with nothing to show that it had.
    testDb.exec("CREATE TRIGGER block_queue BEFORE UPDATE ON run_reading_queue WHEN NEW.checks > OLD.checks BEGIN SELECT RAISE(ABORT, 'busy'); END");
    expect(await pass()).toMatchObject({ read: 0, error: 'A run could not be processed (see the backend log)' });
    expect(readingsOf(a)).toHaveLength(0);
    testDb.exec('DROP TRIGGER block_queue');
    expect(await pass(NOW + 5 * MIN)).toMatchObject({ read: 1 });
    expect(readingsOf(a)).toHaveLength(1);
  });
});

describe('the readings pass, housekeeping while readings are off', () => {
  it('still removes readings past the retention', async () => {
    const id = finishedRun('11111111-0000-4000-8000-000000000001', 20 * MIN);
    await pass();
    testDb.prepare('UPDATE run_readings SET created_at = ?').run(new Date(NOW - 91 * 24 * HOUR).toISOString());
    expect(await pass(NOW + 2 * HOUR, settingsOf({ enabled: false }))).toMatchObject({ skipped: 'off' });
    expect(readingsOf(id)).toHaveLength(0);
  });
});
