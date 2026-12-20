import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent, insertTestTask } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { citedIds, explanationOf, runExplanations, runReadingView: viewAt } = await import('../view.js');
const { insertReading, latestReading } = await import('../store.js');
type NewReading = import('../store.js').NewReading;
type ReadingAnswer = import('../answer.js').ReadingAnswer;

const PACK = {
  format: 1,
  run: { test: 'Encrypted tunnel C2', category: 'intel-driven', host: 'HOST-1', os: 'windows', status: 'completed', started_at: null, ended_at: null },
  rule: { state: 'unprotected', reason: 'A stage ran.' },
  stages: [],
  exit_code: 999,
  items: [
    { id: 'E1', kind: 'test', title: 'The test', text: 'secret pack text one' },
    { id: 'E2', kind: 'stage', title: 'Stage 2: Tunnel', text: 'secret pack text two', stage: 2 },
    { id: 'E3', kind: 'stdout', title: 'Output', text: 'secret pack text three' },
    { id: 'E4', kind: 'alert', title: 'Defender alert on HOST-1: Suspicious connection by USER-1', text: 'secret pack text four', in_run_window: true },
  ],
  alerts_omitted: 0,
};
const NAMES = { 'HOST-1': 'WS-014', 'USER-1': 'ana.ruiz' };

const answerOf = (over: Partial<ReadingAnswer> = {}): ReadingAnswer => ({
  what_happened: 'Stage 1 ran on HOST-1 [E1]. Stage 2 lost its connection [E2, E3] while USER-1 was signed in. Defender raised an alert [E4].',
  stages: [{ stage: 1, finding: 'ran', evidence: ['E1'] }, { stage: 2, finding: 'stopped_by_control', evidence: ['E4'] }],
  cause_established: true,
  proposal: { kind: 'stopped_by_control', stage: 2, weaker_to: 'not_applicable', evidence: ['E4'], reason: 'PROPOSAL-REASON-TEXT' },
  ...over,
});

let clock = 0;
function store(over: Partial<NewReading> = {}): number {
  clock += 1;
  return insertReading({
    task_id: 'task-1', org_id: 'org-001', identity: `v1:claude-opus-5-5:hash${clock}`, judge_version: 'v1', provider: 'anthropic',
    model: 'claude-opus-5-5', served_by: null, status: 'read', detail: null, rule_state: 'unprotected',
    answer: JSON.stringify(answerOf()),
    checked: ACCEPTED,
    pack: JSON.stringify(PACK), names: JSON.stringify(NAMES),
    usage: { input: 3500, output: 480, cacheRead: 0, cacheWrite: 0 }, batch: false,
    created_at: new Date(Date.parse('2026-12-19T10:00:00Z') + clock * 60_000).toISOString(),
    ...over,
  });
}
const NOW = Date.parse('2026-12-19T12:00:00Z');
const MIN = 60_000;
/** The view as a request made at NOW gets it, readings on unless said otherwise. */
const runReadingView = (taskId: string, enabled = true) => viewAt(taskId, { enabled, nowMs: NOW });
/** Have the pass watch the run: its next look `nextInMs` from NOW, or waiting in a batch. */
const watch = (taskId = 'task-1', nextInMs = 10 * MIN, batchId: string | null = null) => testDb.prepare(
  "INSERT OR REPLACE INTO run_reading_queue (task_id, org_id, finished_at, next_check_at, batch_id) VALUES (?, 'org-001', '2026-12-19T09:00:00.000Z', ?, ?)",
).run(taskId, new Date(NOW + nextInMs).toISOString(), batchId);
const ACCEPTED = JSON.stringify({ status: 'accepted', kind: 'stopped_by_control', stage: 2, from: 'unprotected', to: 'prevented', evidence: ['E4'], marker: 'CHECKED-RESULT-TEXT' });
const dropped = (reason: string) => JSON.stringify({ status: 'dropped', reason });
const NO_PROPOSAL: ReadingAnswer['proposal'] = { kind: 'none', stage: 0, weaker_to: 'not_applicable', evidence: [], reason: '' };

beforeEach(() => {
  testDb = createTestDatabase();
  clock = 0;
});

describe('citedIds', () => {
  it('finds the ids a text cites, once each, in the order it cites them', () => {
    expect(citedIds('It ran [E3]. Then (E1) and [e3], also [E10, E2; E3].')).toEqual(['E3', 'E1', 'E10', 'E2']);
  });

  it('ignores an id that is not written as a citation', () => {
    expect(citedIds('The file E3.exe and the word E5 are not citations, nor is [see E7 below] or [E12345].')).toEqual([]);
  });
});

describe('runReadingView', () => {
  it('gives the explanation with the real names put back, the cited items, the model and the time', () => {
    store();
    expect(runReadingView('task-1')).toEqual({
      state: 'read',
      text: 'Stage 1 ran on WS-014 [E1]. Stage 2 lost its connection [E2, E3] while ana.ruiz was signed in. Defender raised an alert [E4].',
      cause_established: true,
      unsupported: false,
      cited: [
        { id: 'E1', kind: 'test', title: 'The test' },
        { id: 'E2', kind: 'stage', title: 'Stage 2: Tunnel' },
        { id: 'E3', kind: 'stdout', title: 'Output' },
        { id: 'E4', kind: 'alert', title: 'Defender alert on WS-014: Suspicious connection by ana.ruiz', in_run: true },
      ],
      model: 'claude-opus-5-5',
      read_at: '2026-12-19T10:01:00.000Z',
    });
  });

  it('returns nothing else a reading holds: no proposal, no check result, no stage finding, no pack text, no names table', () => {
    store();
    const view = runReadingView('task-1')!;
    expect(Object.keys(view).sort()).toEqual(['cause_established', 'cited', 'model', 'read_at', 'state', 'text', 'unsupported']);
    for (const item of (view as { cited: object[] }).cited) {
      expect(['id', 'in_run', 'kind', 'own_mitigation', 'title']).toEqual(expect.arrayContaining(Object.keys(item)));
    }
    const sent = JSON.stringify(view);
    for (const hidden of ['PROPOSAL-REASON-TEXT', 'CHECKED-RESULT-TEXT', 'stopped_by_control', 'prevented', 'secret pack text', 'in_run_window', 'accepted', 'HOST-1', 'USER-1', 'unprotected', 'hash1']) {
      expect(sent).not.toContain(hidden);
    }
  });

  it('is the same for a reading that proposes nothing and one whose proposal passes the check', () => {
    store();
    const withProposal = runReadingView('task-1');
    testDb.exec('DELETE FROM run_readings');
    clock = 0;
    store({ answer: JSON.stringify(answerOf({ proposal: NO_PROPOSAL })), checked: JSON.stringify({ status: 'none' }) });
    expect(runReadingView('task-1')).toEqual(withProposal);
  });

  it('marks a reading whose conclusion the console\'s own check did not support, without saying what it proposed', () => {
    for (const reason of ['no_record_in_window', 'stage_ran', 'unknown_evidence', 'no_evidence', 'no_such_stage', 'not_allowed']) {
      testDb.exec('DELETE FROM run_readings');
      store({ checked: dropped(reason) });
      const view = runReadingView('task-1')!;
      expect(view, reason).toMatchObject({ state: 'read', unsupported: true });
      expect(JSON.stringify(view), reason).not.toContain(reason);
    }
  });

  it('does not mark one whose proposal would change nothing, or that proposes nothing', () => {
    store({ checked: dropped('no_change') });
    expect(runReadingView('task-1')).toMatchObject({ unsupported: false });
    testDb.exec('DELETE FROM run_readings');
    // No proposal: whatever is stored as the check's result, there is nothing to support.
    store({ answer: JSON.stringify(answerOf({ proposal: NO_PROPOSAL })), checked: dropped('stage_ran') });
    expect(runReadingView('task-1')).toMatchObject({ unsupported: false });
  });

  it('marks a proposal whose check result cannot be read: no proof of support is no support', () => {
    for (const checked of [null, 'not json', '[]', '{"status":"none"}']) {
      testDb.exec('DELETE FROM run_readings');
      store({ checked });
      expect(runReadingView('task-1'), String(checked)).toMatchObject({ unsupported: true });
    }
  });

  it('says of each cited alert whether it is inside the run, and whose action it was, as the console decided', () => {
    const pack = { ...PACK, items: [
      ...PACK.items.slice(0, 3),
      { id: 'E4', kind: 'alert', title: 'An alert from the morning', text: 't', in_run_window: false, own_mitigation: true },
      { id: 'E5', kind: 'alert', title: 'An alert with no flag', text: 't' },
    ] };
    store({ pack: JSON.stringify(pack), answer: JSON.stringify(answerOf({ what_happened: 'Blocked [E4], seen [E5], ran [E1].' })) });
    expect((runReadingView('task-1') as { cited: unknown[] }).cited).toEqual([
      { id: 'E4', kind: 'alert', title: 'An alert from the morning', in_run: false, own_mitigation: true },
      // An alert the pack does not say is inside the run is not.
      { id: 'E5', kind: 'alert', title: 'An alert with no flag', in_run: false },
      { id: 'E1', kind: 'test', title: 'The test' },
    ]);
  });

  it('says so when the reading could not establish the cause', () => {
    store({ answer: JSON.stringify(answerOf({ cause_established: false })) });
    expect(runReadingView('task-1')).toMatchObject({ state: 'read', cause_established: false });
  });

  it('names the model that answered when it is not the one asked for', () => {
    store({ served_by: 'claude-opus-5-5-snapshot' });
    expect(runReadingView('task-1')).toMatchObject({ model: 'claude-opus-5-5-snapshot' });
  });

  it('lists no item for an id the pack does not have, and leaves the text as written', () => {
    store({ answer: JSON.stringify(answerOf({ what_happened: 'It ran [E1] and then [E99].' })) });
    expect(runReadingView('task-1')).toMatchObject({ text: 'It ran [E1] and then [E99].', cited: [{ id: 'E1', kind: 'test', title: 'The test' }] });
  });

  it('shows the newest reading that holds an explanation', () => {
    store({ answer: JSON.stringify(answerOf({ what_happened: 'First reading [E1].' })) });
    store({ answer: JSON.stringify(answerOf({ what_happened: 'Second reading [E1].' })) });
    expect(runReadingView('task-1')).toMatchObject({ text: 'Second reading [E1].', read_at: '2026-12-19T10:02:00.000Z' });
    // A newer row with nothing to show does not hide it.
    store({ answer: JSON.stringify(answerOf({ what_happened: '  ' })) });
    store({ answer: '{"what_happened": 42}' });
    expect(runReadingView('task-1')).toMatchObject({ text: 'Second reading [E1].' });
  });

  it('keeps showing the last explanation when a later request failed or was declined', () => {
    store({ answer: JSON.stringify(answerOf({ what_happened: 'The reading [E1].' })) });
    store({ status: 'failed', answer: null, checked: null, detail: 'the provider answered 529' });
    store({ status: 'refused', answer: null, checked: null, detail: 'cyber' });
    expect(latestReading('task-1')?.status).toBe('refused');
    expect(runReadingView('task-1')).toMatchObject({ state: 'read', text: 'The reading [E1].' });
  });

  it('says the model declined when that is all there is, without the category', () => {
    store({ status: 'refused', answer: null, checked: null, detail: 'cyber' });
    expect(runReadingView('task-1')).toEqual({ state: 'refused', model: 'claude-opus-5-5', read_at: '2026-12-19T10:01:00.000Z' });
  });

  it('never shows a failed request', () => {
    store({ status: 'failed', answer: null, checked: null, detail: 'the provider answered 529' });
    expect(runReadingView('task-1')).toBeNull();
  });

  describe('a reading on its way', () => {
    it('is said for a run the pass looks at soon, or that waits in a batch', () => {
      expect(runReadingView('task-1')).toBeNull();
      watch('task-1', 10 * MIN);
      expect(runReadingView('task-1')).toEqual({ state: 'waiting' });
      expect(runReadingView('task-2')).toBeNull();
      // Due a few minutes ago: the pass comes every five.
      watch('task-1', -4 * MIN);
      expect(runReadingView('task-1')).toEqual({ state: 'waiting' });
      // In a batch, whenever the row is next looked at.
      watch('task-1', 20 * 60 * MIN, 'batch_1');
      expect(runReadingView('task-1')).toEqual({ state: 'waiting' });
    });

    it('is not said while readings are off, though the run is still on the list', () => {
      watch('task-1', 10 * MIN);
      expect(runReadingView('task-1', false)).toBeNull();
      watch('task-1', 0, 'batch_1');
      expect(runReadingView('task-1', false)).toBeNull();
    });

    it('is not said for a run parked until its window closes, or whose next attempt is hours away', () => {
      watch('task-1', 40 * 60 * MIN);
      expect(runReadingView('task-1')).toBeNull();
      watch('task-1', 4 * 60 * MIN);
      expect(runReadingView('task-1')).toBeNull();
      watch('task-1', 36 * MIN);
      expect(runReadingView('task-1')).toBeNull();
      watch('task-1', 35 * MIN);
      expect(runReadingView('task-1')).toEqual({ state: 'waiting' });
    });

    it('is not said for a run the pass has not reached for half an hour: it is stopped or far behind', () => {
      watch('task-1', -31 * MIN);
      expect(runReadingView('task-1')).toBeNull();
      watch('task-1', -30 * MIN);
      expect(runReadingView('task-1')).toEqual({ state: 'waiting' });
    });

    it('does not replace a reading or a refusal the run already has', () => {
      watch('task-1', 10 * MIN);
      store({ status: 'refused', answer: null, checked: null });
      expect(runReadingView('task-1')).toMatchObject({ state: 'refused' });
      store();
      expect(runReadingView('task-1')).toMatchObject({ state: 'read' });
    });
  });

  it('reads only the run asked for', () => {
    store({ task_id: 'task-2', answer: JSON.stringify(answerOf({ what_happened: 'Another run [E1].' })) });
    expect(runReadingView('task-1')).toBeNull();
    expect(runReadingView('task-2')).toMatchObject({ text: 'Another run [E1].' });
  });

  it('shows nothing for a stored answer that is not one, or one with no text', () => {
    store({ answer: '{"what_happened": 42}' });
    expect(runReadingView('task-1')).toBeNull();
    store({ answer: JSON.stringify(answerOf({ what_happened: '   ' })) });
    expect(runReadingView('task-1')).toBeNull();
    store({ pack: JSON.stringify({ items: [null, 7, { id: 'E1' }] }), answer: JSON.stringify(answerOf({ what_happened: 'Ran [E1].' })) });
    expect(runReadingView('task-1')).toMatchObject({ text: 'Ran [E1].', cited: [] });
  });

  it('still gives the text when the stored pack or names table cannot be read', () => {
    store({ pack: 'not json', names: '[1,2' });
    expect(runReadingView('task-1')).toMatchObject({ state: 'read', cited: [], text: expect.stringContaining('HOST-1') });
  });

  it('never turns a stand-in into something that is not a name', () => {
    store({ names: JSON.stringify({ 'HOST-1': { evil: true }, 'USER-1': 'ana.ruiz' }) });
    expect(runReadingView('task-1')).toMatchObject({ text: expect.stringContaining('on HOST-1 [E1]') });
  });

  it('restores a stand-in that touches an underscore, as it was replaced', () => {
    store({ answer: JSON.stringify(answerOf({ what_happened: 'It wrote C:\\Users\\USER-1\\USER-1_notes.txt on HOST-1_backup, not on HOST-12 or XHOST-1 [E1].' })) });
    expect(runReadingView('task-1')).toMatchObject({ text: 'It wrote C:\\Users\\ana.ruiz\\ana.ruiz_notes.txt on WS-014_backup, not on HOST-12 or XHOST-1 [E1].' });
  });
});

describe('runExplanations (the execution report)', () => {
  /** The runs' own tasks: a reading is printed only where the run's route would answer. */
  const tasks = (orgs: Record<string, string> = { 'task-1': 'org-001', 'task-2': 'org-001', 'task-3': 'org-001' }) => {
    insertTestAgent(testDb, { id: 'agent-001' });
    for (const [id, org_id] of Object.entries(orgs)) insertTestTask(testDb, { id, agent_id: 'agent-001', org_id });
  };

  it('gives each run the explanation its card shows, and nothing for a run without one', () => {
    store({ answer: JSON.stringify(answerOf({ what_happened: 'First reading [E1].' })) });
    store({ answer: JSON.stringify(answerOf({ what_happened: 'Second reading of HOST-1 [E4].' })) });
    store({ answer: JSON.stringify(answerOf({ what_happened: '  ' })) });
    store({ status: 'failed', answer: null, checked: null, detail: 'the provider answered 529' });
    store({ task_id: 'task-2', status: 'refused', answer: null, checked: null, detail: 'cyber' });
    store({ task_id: 'task-3', answer: JSON.stringify(answerOf({ what_happened: 'Another run [E1].' })) });
    tasks();
    const got = runExplanations(['task-1', 'task-2', 'task-3', 'task-none', 'task-1'], undefined);
    expect([...got.keys()]).toEqual(['task-1', 'task-3']);
    expect(got.get('task-1')).toEqual(runReadingView('task-1'));
    expect(got.get('task-1')).toMatchObject({ text: 'Second reading of WS-014 [E4].', cited: [{ id: 'E4', kind: 'alert', in_run: true }] });
    expect(got.get('task-3')).toEqual(runReadingView('task-3'));
  });

  it('holds nothing but the explanation: no proposal, no check result, no pack text, no names table', () => {
    store();
    tasks();
    const text = JSON.stringify([...runExplanations(['task-1'], 'org-001').values()]);
    for (const hidden of ['PROPOSAL-REASON-TEXT', 'CHECKED-RESULT-TEXT', 'secret pack text', 'stopped_by_control', 'prevented', 'USER-1', 'HOST-1']) {
      expect(text).not.toContain(hidden);
    }
    expect(Object.keys(runExplanations(['task-1'], 'org-001').get('task-1')!).sort())
      .toEqual(['cause_established', 'cited', 'model', 'read_at', 'state', 'text', 'unsupported']);
  });

  it('shows a caller in an organization only that organization\'s readings', () => {
    store();
    store({ task_id: 'task-2', org_id: 'org-002' });
    store({ task_id: 'task-3', org_id: null });
    tasks({ 'task-1': 'org-001', 'task-2': 'org-002', 'task-3': 'default' });
    expect([...runExplanations(['task-1', 'task-2', 'task-3'], 'org-001').keys()]).toEqual(['task-1']);
    expect([...runExplanations(['task-1', 'task-2', 'task-3'], 'org-002').keys()]).toEqual(['task-2']);
    // A caller without an organization (an install with no organizations) sees them all, as on the run's own route.
    expect([...runExplanations(['task-1', 'task-2', 'task-3'], undefined).keys()]).toEqual(['task-1', 'task-2', 'task-3']);
  });

  it('gives nothing where the run\'s own route answers 404: a deleted task, another organization\'s task', () => {
    store();
    store({ task_id: 'task-2' });
    store({ task_id: 'task-3' });
    // task-1 has no row (deleted: its results and its readings stay), task-2 is another organization's
    // whatever its reading's row says, task-3 is the caller's.
    tasks({ 'task-2': 'org-002', 'task-3': 'org-001' });
    expect([...runExplanations(['task-1', 'task-2', 'task-3'], 'org-001').keys()]).toEqual(['task-3']);
    expect([...runExplanations(['task-1', 'task-2', 'task-3'], undefined).keys()]).toEqual(['task-2', 'task-3']);
  });

  it('gives nothing for no run, and reads more runs than one statement takes', () => {
    store();
    tasks();
    expect(runExplanations([], undefined).size).toBe(0);
    const many = Array.from({ length: 1200 }, (_, i) => `absent-${i}`);
    expect([...runExplanations([...many, 'task-1'], 'org-001').keys()]).toEqual(['task-1']);
  });
});

describe('explanationOf', () => {
  it('is null for a row with no answer', () => {
    store({ status: 'refused', answer: null });
    expect(explanationOf(latestReading('task-1')!)).toBeNull();
  });
});
