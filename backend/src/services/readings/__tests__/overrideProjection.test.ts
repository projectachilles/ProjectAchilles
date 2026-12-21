import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { Task, TaskResult } from '../../../types/agent.js';

// A confirmed override on its run's result documents: the pure field plan,
// the check before a confirmation, the write, the clearing, the put-back at
// ingestion and the pass. The store, the rules and the ingestion are real;
// Elasticsearch is a results store in memory; the release's switch is mocked.

const gate = vi.hoisted(() => ({ on: true }));
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  confirmationAvailable: () => gate.on,
  overridesHonoured: () => gate.on,
}));

const { createFakeResultsStore } = await import('./helpers/fakeResultsStore.js');
const es = createFakeResultsStore();
vi.mock('../../analytics/settings.js', () => ({
  SettingsService: class {
    isConfigured() { return es.state.configured; }
    getSettings() { return es.settings; }
  },
}));
vi.mock('../../analytics/sharedClient.js', () => ({ getSharedEsClient: () => es.client }));
vi.mock('../../analytics/client.js', () => ({ createEsClient: () => es.client }));
vi.mock('../../analytics/index-management.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../analytics/index-management.service.js')>()),
  createResultsIndex: async () => ({ created: false, message: 'exists' }),
}));

let testDb: Database.Database;
const db = vi.hoisted(() => ({ down: false }));
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => {
    if (db.down) throw new Error('database is locked');
    return testDb;
  },
}));

const { createTestDatabase } = await import('../../../__tests__/helpers/db.js');
const fields = await import('../confirmedFields.js');
const writer = await import('../overrideProjection.js');
const shownTexts = await import('../evidenceShown.js');
const { evidenceShown } = shownTexts;
const store = await import('../store.js');
const { ingestResult, resetClient } = await import('../../agent/results.service.js');
const { collectReadingInput, liveSources } = await import('../collector.js');
type RunDoc = import('../confirmedFields.js').RunDoc;

const TEST = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const ALL = { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true };
const STAGED: RunDoc[] = [{ id: 't1::S1', controlId: 'S1', exitCode: 101 }, { id: 't1::S2', controlId: 'S2', exitCode: 999 }];
const SINGLE: RunDoc[] = [{ id: 't2', controlId: null, exitCode: 999 }];

function result(over: Partial<TaskResult> = {}): TaskResult {
  return {
    task_id: 't1', test_uuid: TEST, exit_code: 101, stdout: '', stderr: '', started_at: '2026-12-19T09:00:00Z', completed_at: '2026-12-19T09:04:00Z',
    execution_duration_ms: 240000, binary_sha256: 'abc', hostname: 'ws-014', os: 'windows', arch: 'amd64', ...over,
  } as TaskResult;
}
const bundle = (codes: Array<[string, number]>) => ({
  bundle_id: TEST, bundle_name: 'Tunnel', bundle_category: 'intel-driven',
  controls: codes.map(([control_id, exit_code]) => ({ control_id, control_name: control_id, exit_code, category: 'intel-driven', techniques: [], tactics: [] })),
}) as unknown as TaskResult['bundle_results'];
function task(id: string, res: TaskResult | null, status = 'completed'): Task {
  return {
    id, agent_id: 'agent-1', org_id: 'org-001', type: 'execute_test', priority: 1, status,
    payload: { test_uuid: TEST, test_name: 'Tunnel', binary_name: 't.exe', binary_sha256: 'abc', binary_size: 1, execution_timeout: 300, arguments: [], metadata: { category: 'intel-driven' } },
    result: res, notes: null, notes_history: [], created_at: '2026-12-19T08:59:00Z', assigned_at: '2026-12-19T09:00:00Z', completed_at: '2026-12-19T09:04:00Z',
    ttl: 3600, created_by: 'u', target_index: null,
  } as unknown as Task;
}
const stagedTask = () => task('t1', result({ bundle_results: bundle([['S1', 101], ['S2', 999]]) }));
const singleTask = (code = 999) => task('t2', result({ task_id: 't2', exit_code: code }));

/** A confirmed override, as the route leaves it: recorded, not written yet. */
function confirmed(taskId: string, kind: string, stage: number, controlId: string | null, docs: RunDoc[]): number {
  return store.insertOverride({
    source: 'reading', task_id: taskId, org_id: 'org-001', reading_id: 1, kind, stage, control_id: controlId, from_state: 'none', to_state: 'prevented',
    reason: 'The indicator is set to block.', test: 'Tunnel', host: 'WS-014', snapshot: '{}', confirmed_by: 'user_ana', confirmed_by_name: 'Ana',
    confirmed_at: '2026-12-19T12:00:00.000Z', projection_docs: JSON.stringify(docs),
  });
}
const revoke = (id: number) => store.revokeOverride(id, { userId: 'user_ana', name: 'Ana', atIso: '2026-12-19T13:00:00.000Z', reason: 'Confirmed on the wrong run.' });
const stateOf = (id: number) => store.overrideById(id)?.projection_state;
const fileStaged = (extra: Record<string, unknown> = {}) => {
  es.put('t1::S1', 101, { is_bundle_control: true, category: 'intel-driven', ...extra });
  es.put('t1::S2', 999, { is_bundle_control: true, category: 'intel-driven', ...extra });
};

beforeEach(() => {
  testDb = createTestDatabase();
  gate.on = true;
  db.down = false;
  es.docs.clear();
  Object.assign(es.state, { configured: true, failSearch: false, failBulk: false, shardDown: null, noIndex: false, writeBlocked: null, beforeBulk: null, searches: 0, bulks: 0, mapped: [] });
  writer.resetSweep();
  resetClient();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('which fields an override puts on which document', () => {
  const plan = (kind: string, stage: number, controlId: string | null, docs: RunDoc[], from = 'detected', to = 'prevented') => {
    const p = fields.projectOverride({ id: 7, kind, stage, control_id: controlId, from_state: from, to_state: to }, docs);
    return p.ok ? Object.fromEntries([...p.writes].map(([id, v]) => [id, Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null))])) : p.why;
  };

  it('a stage stopped by a control: everything on the stage, the id alone on its siblings', () => {
    expect(plan('stopped_by_control', 2, 'S2', STAGED)).toEqual({ 't1::S1': { confirmed_override_id: 7 }, 't1::S2': { ...ALL, confirmed_override_id: 7 } });
  });

  it('a single-binary test stopped by a control: everything on its one document', () => {
    expect(plan('stopped_by_control', 0, null, SINGLE)).toEqual({ t2: { ...ALL, confirmed_override_id: 7 } });
  });

  it('an alert on the run: the run-wide flag on every document, and nothing that says stopped', () => {
    expect(plan('alert_detected', 0, null, STAGED)).toEqual({
      't1::S1': { confirmed_detected: true, confirmed_override_id: 7 }, 't1::S2': { confirmed_detected: true, confirmed_override_id: 7 },
    });
  });

  it('never says stopped of a result that ran to the end, was skipped or was blocked', () => {
    for (const code of [101, 0, 105, 126, 127]) {
      expect([code, plan('stopped_by_control', 2, 'S2', [STAGED[0], { ...STAGED[1], exitCode: code }])])
        .toEqual([code, 'the result ran to the end, was skipped or was blocked: it cannot be recorded as stopped']);
      expect(fields.canHaveBeenStopped(code)).toBe(false);
    }
    expect(fields.canHaveBeenStopped(null)).toBe(false);
    expect([999, 260, 1, -1, 259].every(fields.canHaveBeenStopped)).toBe(true);
  });

  it('writes nothing in part: no document for the stage, a staged run named as a whole, no documents, a kind no rule reads', () => {
    const none = 'the run\'s result has no document for the stage the override is about';
    expect(plan('stopped_by_control', 2, 'S9', STAGED)).toBe(none);
    expect(plan('stopped_by_control', 2, null, STAGED)).toBe(none);
    expect(plan('stopped_by_control', 0, null, STAGED)).toBe(none);
    expect(plan('alert_detected', 0, null, [])).toBe('the run has no result document');
    expect(plan('made_up', 0, null, STAGED)).toBe('no reader honours a confirmed "made_up" proposal');
    expect(fields.HONOURED_KINDS).toEqual(['stopped_by_control', 'alert_detected', 'weaker']);
  });

  it('a lowering: sets evidence aside on every document of the run, and adds none', () => {
    const NOT_PREVENTED = { confirmed_not_prevented: true, confirmed_override_id: 7 };
    const NOT_DETECTED = { confirmed_not_prevented: true, confirmed_not_detected: true, confirmed_override_id: 7 };
    // An EDR's action did not stop it: the alert still counts.
    expect(plan('weaker', 0, null, STAGED, 'prevented', 'detected')).toEqual({ 't1::S1': NOT_PREVENTED, 't1::S2': NOT_PREVENTED });
    // The alerts are not about the run: nothing of the EDRs counts, and the exit codes decide what is left.
    for (const [from, to] of [['prevented', 'unprotected'], ['detected', 'unprotected'], ['prevented', 'none'], ['detected', 'none']]) {
      expect(plan('weaker', 0, null, STAGED, from, to)).toEqual({ 't1::S1': NOT_DETECTED, 't1::S2': NOT_DETECTED });
    }
    expect(plan('weaker', 0, null, SINGLE, 'prevented', 'none')).toEqual({ t2: NOT_DETECTED });
    // Named for a stage or for the run, it is the run's evidence that is set aside.
    expect(plan('weaker', 2, 'S2', STAGED, 'prevented', 'detected')).toEqual({ 't1::S1': NOT_PREVENTED, 't1::S2': NOT_PREVENTED });
  });

  it('a lowering never questions what the test itself reported', () => {
    // Protected is the test's own exit code, and Unprotected and no verdict hold no evidence to set aside.
    for (const from of ['protected', 'unprotected', 'none']) {
      for (const to of ['detected', 'unprotected', 'none']) expect(plan('weaker', 0, null, STAGED, from, to)).toBe(fields.NOT_THE_TESTS_OWN_RESULT);
    }
    expect(fields.NOT_THE_TESTS_OWN_RESULT).toMatch(/never what the test itself reported/);
    // Not a lowering at all.
    expect(plan('weaker', 0, null, STAGED, 'detected', 'detected')).toBe('no reader takes a run from "detected" to "detected"');
    expect(plan('weaker', 0, null, STAGED, 'detected', 'prevented')).toBe('no reader takes a run from "detected" to "prevented"');
    expect(plan('weaker', 0, null, STAGED, 'prevented', 'protected')).toBe('no reader takes a run from "prevented" to "protected"');
  });

  it('names the fields the rules read: the writer and the evidence source list agree', async () => {
    const vendors = await import('../../outcomes/vendors.js');
    const read = [...vendors.edrFlagSourceFields().filter((f) => f.startsWith('f0rtika.confirmed_')), ...vendors.setAsideFields()];
    expect(read).toEqual(fields.CONFIRMED_FLAG_FIELDS.map((f) => `f0rtika.${f}`));
    // Everything a confirmation writes is under the one prefix that is taken off before a run is read again or judged by the rules alone.
    expect(Object.keys(fields.CLEARED).every((f) => f.startsWith('confirmed_'))).toBe(true);
    expect(Object.keys(fields.CLEARED)).toEqual(Object.keys(fields.CONFIRMED_FIELD_MAPPINGS));
    expect(fields.withoutConfirmation({ f0rtika: { defender_detected: true, confirmed_not_prevented: true, confirmed_not_detected: true, confirmed_override_id: 7 } }))
      .toEqual({ f0rtika: { defender_detected: true } });
    expect(Object.keys(fields.CONFIRMED_FIELD_MAPPINGS)).toEqual([...fields.CONFIRMED_FLAG_FIELDS, 'confirmed_override_id']);
    const { RESULTS_INDEX_MAPPING } = await import('../../analytics/index-management.service.js');
    expect(RESULTS_INDEX_MAPPING.mappings.properties.f0rtika.properties).toMatchObject(fields.CONFIRMED_FIELD_MAPPINGS);
  });

  it('takes a confirmation off a document, nested or flattened, and leaves the rest', () => {
    const nested = { event: { ERROR: 999 }, f0rtika: { test_name: 'n', defender_detected: true, ...ALL, confirmed_override_id: 7 } };
    expect(fields.withoutConfirmation(nested)).toEqual({ event: { ERROR: 999 }, f0rtika: { test_name: 'n', defender_detected: true } });
    const flat = { 'event.ERROR': 999, 'f0rtika.defender_detected': true, 'f0rtika.confirmed_prevented': true, 'f0rtika.confirmed_override_id': 7 };
    expect(fields.withoutConfirmation(flat)).toEqual({ 'event.ERROR': 999, 'f0rtika.defender_detected': true });
    // The document itself is not changed.
    expect(nested.f0rtika.confirmed_override_id).toBe(7);
  });
});

describe('the check before a confirmation', () => {
  const STOP = { kind: 'stopped_by_control', stage: 2, from: 'detected', to: 'prevented' } as const;
  /** `shown`: the reading's own list of what the EDRs had reported; by default, what is on the documents now. */
  const check = async (t: Task, proposal: Parameters<typeof writer.liveCheck>[2], controlId: string | null, shown?: string | null) => {
    const live = await writer.readLiveRun(t);
    if (!live.ok) return live;
    const list = shown === undefined ? evidenceShown(Object.fromEntries(live.run.sources)) : shown;
    return writer.liveCheck(t, 'intel-driven', proposal, controlId, live.run, list);
  };

  it('passes when the rules alone give the starting verdict and, with the fields, the proposed one', async () => {
    fileStaged({ defender_detected: true });
    expect(await check(stagedTask(), STOP, 'S2')).toEqual({ ok: true, docs: STAGED });
    es.put('t2', 999, { category: 'intel-driven' });
    expect(await check(singleTask(), { kind: 'stopped_by_control', stage: 0, from: 'none', to: 'prevented' }, null)).toEqual({ ok: true, docs: SINGLE });
    es.put('t2', 101, { category: 'intel-driven' });
    expect(await check(singleTask(101), { kind: 'alert_detected', stage: 0, from: 'unprotected', to: 'detected' }, null))
      .toEqual({ ok: true, docs: [{ id: 't2', controlId: null, exitCode: 101 }] });
  });

  describe('a lowering', () => {
    const EDR_STOPPED_STAGE = { defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' };
    const stopped = () => {
      es.put('t1::S1', 101, { is_bundle_control: true, category: 'intel-driven', defender_detected: true });
      es.put('t1::S2', 999, { is_bundle_control: true, category: 'intel-driven', ...EDR_STOPPED_STAGE });
    };
    const weaker = (from: string, to: string) => ({ kind: 'weaker', stage: 0, from, to }) as Parameters<typeof writer.liveCheck>[2];

    it('passes when setting the evidence aside gives the proposed verdict, and keeps what the person was shown', async () => {
      stopped();
      const shown = [
        { ...STAGED[0], evidence: ['defender_detected'] },
        { ...STAGED[1], evidence: ['defender_detected', 'defender_stage_detected', 'defender_stage_prevented', 'defender_prevention_action=blocked'] },
      ];
      expect(await check(stagedTask(), weaker('prevented', 'detected'), null)).toEqual({ ok: true, docs: shown });
      expect(await check(stagedTask(), weaker('prevented', 'unprotected'), null)).toEqual({ ok: true, docs: shown });
      // An alert only.
      fileStaged({ defender_detected: true });
      expect((await check(stagedTask(), weaker('detected', 'unprotected'), null)).ok).toBe(true);
      // A standalone test an EDR stopped: with nothing of the EDR counted it has no verdict.
      es.put('t2', 999, { category: 'intel-driven', defender_detected: true, defender_prevented: true, defender_prevention_action: 'blocked' });
      expect(await check(singleTask(), weaker('prevented', 'none'), null))
        .toEqual({ ok: true, docs: [{ ...SINGLE[0], evidence: ['defender_detected', 'defender_prevented', 'defender_prevention_action=blocked'] }] });
      // A raising override keeps no such list.
      fileStaged({ defender_detected: true });
      expect(await check(stagedTask(), STOP, 'S2')).toEqual({ ok: true, docs: STAGED });
    });

    it('covers what the reading was made on: refused when the documents carry more, or the reading kept no list', async () => {
      stopped();
      const lower = weaker('prevented', 'detected');
      const atReading = evidenceShown({
        't1::S1': { f0rtika: { defender_detected: true } },
        't1::S2': { f0rtika: EDR_STOPPED_STAGE },
      });
      expect((await check(stagedTask(), lower, null, atReading)).ok).toBe(true);
      // A second EDR alerted after the reading: nobody was shown it, and the run still reads Prevented.
      es.put('t1::S1', 101, { ...es.fields('t1::S1'), crowdstrike_detected: true });
      expect(await check(stagedTask(), lower, null, atReading)).toEqual({ ok: false, why: shownTexts.EVIDENCE_SINCE_READING });
      // The same EDR, another action.
      stopped();
      es.put('t1::S2', 999, { ...es.fields('t1::S2'), defender_prevention_action: 'quarantined' });
      expect(await check(stagedTask(), lower, null, atReading)).toEqual({ ok: false, why: shownTexts.EVIDENCE_SINCE_READING });
      // A document the reading never saw was shown with nothing on it.
      stopped();
      expect(await check(stagedTask(), lower, null, evidenceShown({ 't1::S2': { f0rtika: EDR_STOPPED_STAGE } })))
        .toEqual({ ok: false, why: shownTexts.EVIDENCE_SINCE_READING });
      // A reading from before the list was kept, made without the EDR's side, or with a damaged list.
      for (const none of [null, '', 'not json', '[]', '{"t1::S1":"defender_detected"}']) {
        expect(await check(stagedTask(), lower, null, none)).toEqual({ ok: false, why: shownTexts.NO_EVIDENCE_LIST });
      }
      // Less on the documents than at the reading is no new evidence, and the override keeps the reading's list.
      es.put('t1::S1', 101, { is_bundle_control: true, category: 'intel-driven' });
      const less = await check(stagedTask(), lower, null, atReading);
      expect(less).toMatchObject({ ok: true, docs: [{ id: 't1::S1', evidence: ['defender_detected'] }, { id: 't1::S2' }] });
      // A proposal that adds evidence needs no list.
      fileStaged({ defender_detected: true });
      expect((await check(stagedTask(), STOP, 'S2', null)).ok).toBe(true);
    });

    it('refuses a verdict the exit codes do not give once the evidence is set aside', async () => {
      stopped();
      // Stage 1 ran to the end, so with no evidence the run is Unprotected, never "no verdict".
      expect(await check(stagedTask(), weaker('prevented', 'none'), null))
        .toEqual({ ok: false, why: 'Confirming this proposal would make the run read as "unprotected", not as "none" as it proposes' });
      es.put('t2', 999, { category: 'intel-driven', defender_detected: true, defender_prevented: true });
      expect(await check(singleTask(), weaker('prevented', 'unprotected'), null))
        .toEqual({ ok: false, why: 'Confirming this proposal would make the run read as "none", not as "unprotected" as it proposes' });
      // Only an alert: there is no prevention to set aside, and the run stays Detected.
      fileStaged({ defender_detected: true });
      expect((await check(stagedTask(), weaker('detected', 'detected'), null) as { why: string }).why).toMatch(/^This proposal cannot be confirmed: no reader takes a run/);
    });

    it('refuses a run the test itself saw blocked: there is no evidence to set aside', async () => {
      es.put('t1::S1', 126, { is_bundle_control: true, category: 'intel-driven', is_protected: true });
      es.put('t1::S2', 999, { is_bundle_control: true, category: 'intel-driven', ...EDR_STOPPED_STAGE });
      const blocked = task('t1', result({ exit_code: 126, bundle_results: bundle([['S1', 126], ['S2', 999]]) }));
      expect(await check(blocked, weaker('protected', 'none'), null))
        .toEqual({ ok: false, why: `This proposal cannot be confirmed: ${fields.NOT_THE_TESTS_OWN_RESULT}` });
    });

    it('starts from the rules alone: an earlier lowering left on the documents counts for nothing', async () => {
      stopped();
      for (const id of ['t1::S1', 't1::S2']) es.put(id, id.endsWith('S1') ? 101 : 999, { ...es.fields(id), confirmed_not_prevented: true, confirmed_not_detected: true, confirmed_override_id: 3 });
      expect((await check(stagedTask(), weaker('prevented', 'detected'), null)).ok).toBe(true);
      expect((await check(stagedTask(), weaker('unprotected', 'none'), null) as { why: string }).why).toMatch(/^The run reads as "prevented" now/);
    });
  });

  it('refuses when the run reads otherwise now than when the reading was made', async () => {
    // No EDR alert on the documents any more: the rules read the run as unprotected.
    fileStaged();
    expect(await check(stagedTask(), STOP, 'S2')).toEqual({
      ok: false, why: 'The run reads as "unprotected" now, not as "detected" as when the reading was made. Look at its latest reading.',
    });
    // An EDR's own evidence arrived since: the rules already read it as prevented.
    fileStaged({ defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true });
    expect((await check(stagedTask(), STOP, 'S2') as { why: string }).why).toMatch(/^The run reads as "prevented" now/);
  });

  it('reads the starting verdict from the rules alone: fields an earlier override left count for nothing', async () => {
    fileStaged({ defender_detected: true, ...ALL, confirmed_override_id: 3 });
    expect((await check(stagedTask(), STOP, 'S2')).ok).toBe(true);
    // And they cannot stand in for the EDR's alert either.
    fileStaged({ ...ALL, confirmed_override_id: 3 });
    expect((await check(stagedTask(), STOP, 'S2') as { why: string }).why).toMatch(/^The run reads as "unprotected" now/);
  });

  it('refuses when confirming would not give the verdict the proposal names', async () => {
    fileStaged({ defender_detected: true });
    expect(await check(stagedTask(), { ...STOP, to: 'protected' as never }, 'S2'))
      .toEqual({ ok: false, why: 'Confirming this proposal would make the run read as "prevented", not as "protected" as it proposes' });
    // A stage that ran to the end is never recorded as stopped.
    es.put('t1::S2', 101, { is_bundle_control: true, defender_detected: true });
    const ran = task('t1', result({ bundle_results: bundle([['S1', 101], ['S2', 101]]) }));
    expect(await check(ran, STOP, 'S2')).toEqual({
      ok: false, why: 'This proposal cannot be confirmed: the result ran to the end, was skipped or was blocked: it cannot be recorded as stopped',
    });
  });

  it('refuses a run whose documents are missing, rewritten or unreadable', async () => {
    const NO_DOCUMENT = 'The run has no result in the analytics store, so there is nothing for a confirmation to change';
    const UNREADABLE = 'The run\'s results could not be read from the analytics store, so the proposal cannot be confirmed now. Try again later.';
    es.put('t1::S1', 101, { is_bundle_control: true, defender_detected: true });
    expect(await check(stagedTask(), STOP, 'S2')).toEqual({ ok: false, why: NO_DOCUMENT });
    expect(await check(task('t3', null, 'failed'), STOP, 'S2')).toEqual({ ok: false, why: NO_DOCUMENT });
    // An EDR launch block rewrote the stored exit code: the store holds another result than the reading was given.
    es.put('t2', 126, { category: 'intel-driven', edr_launch_blocked: true });
    expect(await check(task('t2', result({ task_id: 't2', exit_code: 260 })), { kind: 'stopped_by_control', stage: 0, from: 'none', to: 'prevented' }, null))
      .toEqual({ ok: false, why: 'The run\'s result in the analytics store is not the result the reading was given' });
    es.state.failSearch = true;
    expect(await check(stagedTask(), STOP, 'S2')).toEqual({ ok: false, why: UNREADABLE });
    es.state.failSearch = false;
    es.state.configured = false;
    expect(await check(stagedTask(), STOP, 'S2')).toEqual({ ok: false, why: UNREADABLE });
  });
});

describe('writing and clearing', () => {
  it('writes the fields, maps them first, and marks the override applied', async () => {
    fileStaged({ defender_detected: true });
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    expect(stateOf(id)).toBe('pending');
    expect(await writer.applyProjection(id)).toBe('applied');
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: id });
    expect(es.confirmed('t1::S1')).toEqual({ confirmed_override_id: id });
    expect(es.state.mapped).toEqual(['achilles-results-2026.12']);
    // Nothing else on the document moved.
    expect(es.fields('t1::S2')).toMatchObject({ is_bundle_control: true, defender_detected: true });
    // A second call changes nothing.
    const bulks = es.state.bulks;
    expect(await writer.applyProjection(id)).toBe('applied');
    expect(es.state.bulks).toBe(bulks);
  });

  it('is in effect only on the result it was confirmed on', async () => {
    // The stage's exit code is another one now.
    es.put('t1::S1', 101);
    es.put('t1::S2', 101);
    const changed = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    expect(await writer.applyProjection(changed)).toBe('stale');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
    // The documents are gone.
    const gone = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    expect(await writer.applyProjection(gone)).toBe('stale');
    // What was stored cannot be read back.
    const unreadable = confirmed('t4', 'stopped_by_control', 0, null, SINGLE);
    testDb.prepare("UPDATE run_verdict_overrides SET projection_docs = 'not json' WHERE id = ?").run(unreadable);
    expect(await writer.applyProjection(unreadable)).toBe('stale');
    expect(es.state.bulks).toBe(0);
  });

  it('leaves the override pending when the store cannot be written, and writes nothing while confirming is off', async () => {
    fileStaged();
    const id = confirmed('t1', 'alert_detected', 0, null, STAGED);
    es.state.failBulk = true;
    await expect(writer.applyProjection(id)).rejects.toThrow('ECONNREFUSED');
    expect(stateOf(id)).toBe('pending');
    es.state.failBulk = false;
    gate.on = false;
    expect(await writer.applyProjection(id)).toBe('pending');
    expect(es.confirmed('t1::S1')).toEqual({});
  });

  it('takes the fields off on a revocation, whatever is switched off, and only its own', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);
    expect(revoke(id)).toBe(true);
    expect(stateOf(id)).toBe('removing');
    gate.on = false;
    expect(await writer.clearProjection(id)).toBe('removed');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
    expect(es.docs.get('t1::S2')!.source.event).toEqual({ ERROR: 999 });

    // Confirmed again: clearing the first override again takes nothing of the second.
    gate.on = true;
    const second = confirmed('t1', 'alert_detected', 0, null, STAGED);
    await writer.applyProjection(second);
    testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'removing' WHERE id = ?").run(id);
    await writer.clearProjection(id);
    expect(es.confirmed('t1::S2')).toEqual({ confirmed_detected: true, confirmed_override_id: second });
  });

  it('does not leave fields behind when the override is revoked while they are being written', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    // The revocation lands, and finds nothing to clear yet, just before the write does.
    let cleared: Promise<unknown> = Promise.resolve();
    es.state.beforeBulk = () => {
      revoke(id);
      cleared = writer.clearProjection(id);
    };
    await writer.applyProjection(id);
    await cleared;
    expect(stateOf(id)).toBe('removed');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
  });
});

describe('two writers, and a store that answers in part', () => {
  it('two writes of the same override leave the fields on and the override applied', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    // The route's write and the pass's both read the row as pending.
    let second: Promise<unknown> = Promise.resolve();
    es.state.beforeBulk = () => { second = writer.applyProjection(id); };
    expect(await writer.applyProjection(id)).toBe('applied');
    expect(await second).toBe('applied');
    expect(stateOf(id)).toBe('applied');
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: id });
    expect(es.confirmed('t1::S1')).toEqual({ confirmed_override_id: id });
  });

  it('a late clearing of one override leaves the fields a later override wrote meanwhile', async () => {
    es.put('t2', 999);
    const first = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    await writer.applyProjection(first);
    revoke(first);
    // Between the clearing's look and its write, the run is confirmed again and written.
    let second = 0;
    es.state.beforeBulk = () => {
      testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'removed' WHERE id = ?").run(first);
      second = confirmed('t2', 'alert_detected', 0, null, SINGLE);
      es.put('t2', 999, { confirmed_detected: true, confirmed_override_id: second });
      testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'removing' WHERE id = ?").run(first);
    };
    await expect(writer.clearProjection(first)).rejects.toThrow('1 of 1 result documents could not be updated');
    expect(es.confirmed('t2')).toEqual({ confirmed_detected: true, confirmed_override_id: second });
    // The next try finds nothing of the first override left.
    expect(await writer.clearProjection(first)).toBe('removed');
    expect(es.confirmed('t2')).toEqual({ confirmed_detected: true, confirmed_override_id: second });
  });

  it('a shard that does not answer is not "the result changed": the override waits, it is not made stale', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    es.state.shardDown = (doc) => doc === 't1::S2';
    await expect(writer.applyProjection(id)).rejects.toThrow('only part of its answer');
    expect(stateOf(id)).toBe('pending');
    expect(await writer.reconcileOverrideProjections(new Date())).toMatchObject({ applied: 0, stale: 0 });
    expect(stateOf(id)).toBe('pending');
    es.state.shardDown = null;
    expect(await writer.reconcileOverrideProjections(new Date())).toMatchObject({ applied: 1, stale: 0 });

    // Nor at the look-back.
    es.state.shardDown = (doc) => doc === 't1::S2';
    await writer.reconcileOverrideProjections(new Date(Date.now() + writer.VERIFY_AFTER_MS + 1000));
    expect(stateOf(id)).toBe('applied');
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: id });
  });

  it('a shard that does not answer is not "nothing left to clear": the revocation waits', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);
    revoke(id);
    es.state.shardDown = (doc) => doc === 't1::S2';
    await expect(writer.clearProjection(id)).rejects.toThrow('only part of its answer');
    expect(stateOf(id)).toBe('removing');
    expect(es.confirmed('t1::S1')).toEqual({ confirmed_override_id: id });
    es.state.shardDown = null;
    expect(await writer.clearProjection(id)).toBe('removed');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
  });

  it('a pattern that matches no index is no answer either', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    es.state.noIndex = true;
    await expect(writer.applyProjection(id)).rejects.toThrow('no result index');
    expect(stateOf(id)).toBe('pending');
    // The sweep has nothing to look through, and says nothing.
    testDb.prepare('DELETE FROM run_verdict_overrides').run();
    expect(await writer.reconcileOverrideProjections(new Date())).toEqual({ applied: 0, removed: 0, stale: 0, rewritten: 0, swept: 0, failed: 0 });
  });
});

describe('when the run\'s result is ingested again', () => {
  it('puts the fields back on the same result', async () => {
    const t = stagedTask();
    await ingestResult(t, t.result!);
    const docs = [...es.docs.keys()].sort();
    expect(docs).toEqual(['t1::S1', 't1::S2']);
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);

    // The agent sends the same result again: every document is written whole.
    await ingestResult(t, t.result!);
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: id });
    expect(es.confirmed('t1::S1')).toEqual({ confirmed_override_id: id });
    expect(stateOf(id)).toBe('applied');
  });

  it('puts them back on a single document too, also before the first write got there', async () => {
    const t = singleTask();
    await ingestResult(t, t.result!);
    const id = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    await ingestResult(t, t.result!);
    expect(es.confirmed('t2')).toEqual({ ...ALL, confirmed_override_id: id });
    expect(stateOf(id)).toBe('pending');
  });

  it('puts nothing on a different result, and the override is stale from then on', async () => {
    const t = stagedTask();
    await ingestResult(t, t.result!);
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);
    // A late result: the stage ran to the end after all.
    const late = task('t1', result({ bundle_results: bundle([['S1', 101], ['S2', 101]]) }));
    await ingestResult(late, late.result!);
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
    expect(stateOf(id)).toBe('stale');
    // The first result again does not bring it back: a person looks first.
    await ingestResult(t, t.result!);
    expect(es.confirmed('t1::S2')).toEqual({});
    expect(store.overridesInEffect([id])).toEqual(new Set());
  });

  it('holds an override about the whole run to the same result too', async () => {
    const t = stagedTask();
    await ingestResult(t, t.result!);
    const id = confirmed('t1', 'alert_detected', 0, null, STAGED);
    await writer.applyProjection(id);
    expect(es.confirmed('t1::S1')).toEqual({ confirmed_detected: true, confirmed_override_id: id });
    // Another exit code for a stage, or one stage more: not the result a person looked at.
    for (const codes of [[['S1', 101], ['S2', 1]], [['S1', 101], ['S2', 999], ['S3', 101]]] as Array<Array<[string, number]>>) {
      testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'applied' WHERE id = ?").run(id);
      const other = task('t1', result({ bundle_results: bundle(codes) }));
      await ingestResult(other, other.result!);
      expect([codes.length, es.confirmed('t1::S1'), stateOf(id)]).toEqual([codes.length, {}, 'stale']);
    }
  });

  it('puts nothing back for a revoked override', async () => {
    const t = singleTask();
    await ingestResult(t, t.result!);
    const id = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    await writer.applyProjection(id);
    revoke(id);
    await ingestResult(t, t.result!);
    expect(es.confirmed('t2')).toEqual({});
  });

  it('reads nothing while confirming is off, and never fails an ingestion', async () => {
    const t = singleTask();
    const id = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    gate.on = false;
    // Nothing is written with a result while the release counts no confirmation.
    await ingestResult(t, t.result!);
    expect(es.confirmed('t2')).toEqual({});
    db.down = true;
    // The database is not even asked.
    const warned = vi.mocked(console.warn).mock.calls.length;
    await ingestResult(t, t.result!);
    expect(es.confirmed('t2')).toEqual({});
    expect(vi.mocked(console.warn).mock.calls.length).toBe(warned);
    // With confirming on and the database failing, the result is still ingested, without the fields.
    gate.on = true;
    await ingestResult(t, t.result!);
    expect(es.docs.has('t2')).toBe(true);
    expect(es.confirmed('t2')).toEqual({});
    db.down = false;
    expect(stateOf(id)).toBe('pending');
  });
});

describe('the pass', () => {
  const NOW = new Date('2026-12-19T14:00:00.000Z');
  const later = (ms: number) => new Date(Date.now() + ms);

  it('finishes a write and a revocation that failed', async () => {
    fileStaged();
    es.put('t2', 999);
    const a = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    const b = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    await writer.applyProjection(b);
    revoke(b);
    es.state.failBulk = true;
    const failed = await writer.reconcileOverrideProjections(NOW);
    // Both writes, and the sweep that would have cleared the revoked one.
    expect(failed).toMatchObject({ applied: 0, removed: 0, failed: 3 });
    expect([stateOf(a), stateOf(b)]).toEqual(['pending', 'removing']);
    es.state.failBulk = false;
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ applied: 1, removed: 1, failed: 0 });
    expect([stateOf(a), stateOf(b)]).toEqual(['applied', 'removed']);
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: a });
    expect(es.confirmed('t2')).toEqual({});
  });

  it('with confirming off, still finishes a revocation and writes nothing', async () => {
    fileStaged();
    es.put('t2', 999);
    const pending = confirmed('t1', 'alert_detected', 0, null, STAGED);
    const b = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    await writer.applyProjection(b);
    revoke(b);
    gate.on = false;
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ applied: 0, removed: 1 });
    expect([stateOf(pending), stateOf(b)]).toEqual(['pending', 'removed']);
    expect(es.confirmed('t1::S1')).toEqual({});
    expect(es.confirmed('t2')).toEqual({});
  });

  it('asks the store nothing while confirming is off and no override waits', async () => {
    gate.on = false;
    expect(await writer.reconcileOverrideProjections(NOW)).toEqual({ applied: 0, removed: 0, stale: 0, rewritten: 0, swept: 0, failed: 0 });
    expect([es.state.searches, es.state.bulks]).toEqual([0, 0]);
  });

  it('looks back once at a write: fields an ingestion wrote over are written again', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);
    // An ingestion that had read no override yet lands after the write.
    fileStaged();
    // Too soon to look.
    expect(await writer.reconcileOverrideProjections(new Date())).toMatchObject({ rewritten: 0 });
    expect(es.confirmed('t1::S2')).toEqual({});
    expect(await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 1000))).toMatchObject({ rewritten: 1 });
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: id });
    expect(stateOf(id)).toBe('applied');
  });

  it('looks back at a write over a different result: stale, not written again', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);
    es.put('t1::S1', 101);
    es.put('t1::S2', 101);
    expect(await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 1000))).toMatchObject({ rewritten: 0, stale: 1 });
    expect(stateOf(id)).toBe('stale');
    expect(es.confirmed('t1::S2')).toEqual({});
  });

  it('looks back at a revocation: fields an ingestion put back are taken off', async () => {
    es.put('t2', 999);
    const id = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    await writer.applyProjection(id);
    revoke(id);
    await writer.clearProjection(id);
    // An ingestion that had read the override before the revocation lands after the clearing.
    es.put('t2', 999, { ...ALL, confirmed_override_id: id });
    // The sweep takes it off at once: no override in effect accounts for it.
    expect(await writer.reconcileOverrideProjections(new Date())).toMatchObject({ swept: 1 });
    expect(es.confirmed('t2')).toEqual({});
  });

  it('clears fields no override in effect accounts for: revoked, stale, or of no override at all', async () => {
    fileStaged();
    const inEffect = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(inEffect);
    es.put('t2', 999, { ...ALL, confirmed_override_id: 4242 });
    const stale = confirmed('t5', 'stopped_by_control', 0, null, [{ id: 't5', controlId: null, exitCode: 999 }]);
    es.put('t5', 999, { ...ALL, confirmed_override_id: stale });
    testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'stale' WHERE id = ?").run(stale);
    expect(await writer.reconcileOverrideProjections(new Date())).toMatchObject({ swept: 2, failed: 0 });
    expect([es.confirmed('t2'), es.confirmed('t5')]).toEqual([{}, {}]);
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: inEffect });
  });

  it('a queue of writes that keep failing holds up neither a revocation nor a newer write', async () => {
    // Fifty confirmations whose documents are in an index that refuses writes, all older than the two below.
    for (let i = 0; i < 50; i += 1) {
      es.put(`h${i}`, 999);
      confirmed(`h${i}`, 'stopped_by_control', 0, null, [{ id: `h${i}`, controlId: null, exitCode: 999 }]);
    }
    es.put('t2', 999);
    es.put('t6', 999);
    const revoked = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'applied' WHERE id = ?").run(revoked);
    es.put('t2', 999, { ...ALL, confirmed_override_id: revoked });
    revoke(revoked);
    const fresh = confirmed('t6', 'stopped_by_control', 0, null, [{ id: 't6', controlId: null, exitCode: 999 }]);
    es.state.writeBlocked = (doc) => doc.startsWith('h');

    // With confirming off, the revocation is still finished.
    gate.on = false;
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ removed: 1, failed: 0 });
    expect([stateOf(revoked), es.confirmed('t2')]).toEqual(['removed', {}]);

    // With it on, the failing ones go to the back and the newer write gets its turn.
    gate.on = true;
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ applied: 0, failed: 50 });
    expect(stateOf(fresh)).toBe('pending');
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ applied: 1 });
    expect([stateOf(fresh), es.confirmed('t6')]).toEqual(['applied', { ...ALL, confirmed_override_id: fresh }]);
  });

  it('keeps looking: fields something took off after the first look are written again, and said', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);
    const first = later(writer.VERIFY_AFTER_MS + 1000);
    await writer.reconcileOverrideProjections(first);
    expect(store.overrideById(id)?.projection_verified_at).not.toBeNull();
    // Another console on the same store clears what it has no record of.
    fileStaged();
    // Not looked at again at once.
    expect(await writer.reconcileOverrideProjections(new Date(first.getTime() + 60_000))).toMatchObject({ rewritten: 0 });
    expect(es.confirmed('t1::S2')).toEqual({});
    vi.mocked(console.warn).mockClear();
    expect(await writer.reconcileOverrideProjections(new Date(first.getTime() + writer.VERIFY_AGAIN_MS + 1000))).toMatchObject({ rewritten: 1 });
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: id });
    expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).toContain('another console on the same store');
  });

  it('keeps looking: a result rewritten in place under the fields makes the override stale, and the fields go', async () => {
    es.put('t2', 260);
    const docs = [{ id: 't2', controlId: null, exitCode: 260 }];
    const id = confirmed('t2', 'stopped_by_control', 0, null, docs);
    await writer.applyProjection(id);
    const first = later(writer.VERIFY_AFTER_MS + 1000);
    await writer.reconcileOverrideProjections(first);
    // An EDR launch block is found later: the stored exit code becomes 126, the fields stay where they were.
    (es.docs.get('t2')!.source.event as Record<string, unknown>).ERROR = 126;
    expect(await writer.reconcileOverrideProjections(new Date(first.getTime() + writer.VERIFY_AGAIN_MS + 1000))).toMatchObject({ stale: 1, swept: 1 });
    expect([stateOf(id), es.confirmed('t2')]).toEqual(['stale', {}]);
  });

  it('does not record a look at a row that changed while it looked', () => {
    const id = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'applied' WHERE id = ?").run(id);
    const looked = store.overrideById(id)!;
    revoke(id);
    expect(store.markProjectionVerified(looked, '2026-12-19T15:00:00.000Z')).toBe(false);
    expect(store.overrideById(id)?.projection_verified_at).toBeNull();
    expect(store.markProjectionVerified(store.overrideById(id)!, '2026-12-19T15:00:00.000Z')).toBe(true);
  });

  it('clears an id in effect from a document its override was not confirmed on', async () => {
    fileStaged();
    const id = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(id);
    // A database restored beside newer documents gives an old id to a new override: another run still carries it.
    es.put('t9', 999, { ...ALL, confirmed_override_id: id });
    expect(await writer.reconcileOverrideProjections(new Date())).toMatchObject({ swept: 1, failed: 0 });
    expect(es.confirmed('t9')).toEqual({});
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: id });
    expect(es.confirmed('t1::S1')).toEqual({ confirmed_override_id: id });
  });

  it('clears confirmation flags on a document that names no override', async () => {
    es.put('t2', 999, { confirmed_prevented: true, confirmed_stage_prevented: true, defender_detected: true });
    es.put('t3', 999, { defender_detected: true });
    expect(await writer.reconcileOverrideProjections(new Date())).toMatchObject({ swept: 1, failed: 0 });
    expect(es.confirmed('t2')).toEqual({});
    expect(es.fields('t2')).toMatchObject({ defender_detected: true });
    expect(es.state.bulks).toBe(1);
  });

  it('goes through every id on documents, over as many passes as that takes', async () => {
    fileStaged();
    const inEffect = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    await writer.applyProjection(inEffect);
    // More leftovers than one pass reads.
    const LEFTOVERS = 5200;
    for (let i = 0; i < LEFTOVERS; i += 1) es.put(`x${i}`, 999, { confirmed_detected: true, confirmed_override_id: 100_000 + i });
    const first = await writer.reconcileOverrideProjections(new Date());
    expect(first.swept).toBeGreaterThan(0);
    expect(first.swept).toBeLessThan(LEFTOVERS);
    const second = await writer.reconcileOverrideProjections(new Date());
    expect(first.swept + second.swept).toBe(LEFTOVERS);
    expect(es.confirmed(`x${LEFTOVERS - 1}`)).toEqual({});
    expect(es.confirmed('t1::S2')).toEqual({ ...ALL, confirmed_override_id: inEffect });
  }, 60_000);

  it('reaches a leftover that sorts after more overrides in effect than one page holds', async () => {
    for (let i = 0; i < 1000; i += 1) {
      const id = confirmed(`k${i}`, 'alert_detected', 0, null, [{ id: `k${i}`, controlId: null, exitCode: 101 }]);
      es.put(`k${i}`, 101, { confirmed_detected: true, confirmed_override_id: id });
    }
    testDb.prepare("UPDATE run_verdict_overrides SET projection_state = 'applied', projection_verified_at = projection_at").run();
    es.put('t2', 999, { ...ALL, confirmed_override_id: 999_999 });
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ swept: 1, failed: 0 });
    expect(es.confirmed('t2')).toEqual({});
    expect(es.confirmed('k999')).toMatchObject({ confirmed_detected: true });
  }, 60_000);

  it('never throws, and one override that fails does not stop the others', async () => {
    es.put('t2', 999);
    const bad = confirmed('t1', 'stopped_by_control', 2, 'S2', STAGED);
    const good = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    es.state.failSearch = true;
    expect((await writer.reconcileOverrideProjections(NOW)).failed).toBeGreaterThan(0);
    es.state.failSearch = false;
    // The first override's documents are gone: stale. The second is written.
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ applied: 1, stale: 1 });
    expect([stateOf(bad), stateOf(good)]).toEqual(['stale', 'applied']);
    es.state.configured = false;
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ failed: 0 });
    db.down = true;
    expect(await writer.reconcileOverrideProjections(NOW)).toMatchObject({ failed: 1 });
  });
});

describe('the next reading of a confirmed run', () => {
  it('is made on the rules\' own view: the confirmation is not evidence and does not move the rule verdict', async () => {
    es.put('t2', 999, { category: 'intel-driven', ...ALL, confirmed_override_id: 9 });
    const read = await liveSources.docs(['t2']);
    expect(read.status).toBe('ok');
    expect(read.docs.get('t2')).toEqual({ event: { ERROR: 999 }, f0rtika: { category: 'intel-driven' } });
    const input = await collectReadingInput(singleTask(), { docs: liveSources.docs, alerts: async () => ({ status: 'ok', alerts: [], tenantIds: [] }) });
    expect(JSON.stringify(input)).not.toContain('confirmed_');
  });
});

describe('a lowering on its documents', () => {
  const EDR_STOPPED_STAGE = { defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true, defender_prevention_action: 'blocked' };
  const SHOWN = [
    { ...STAGED[0], evidence: ['defender_detected'] },
    { ...STAGED[1], evidence: ['defender_detected', 'defender_stage_detected', 'defender_stage_prevented', 'defender_prevention_action=blocked'] },
  ];
  const file = (first: Record<string, unknown> = { defender_detected: true }, second: Record<string, unknown> = EDR_STOPPED_STAGE) => {
    es.put('t1::S1', 101, { is_bundle_control: true, category: 'intel-driven', ...first });
    es.put('t1::S2', 999, { is_bundle_control: true, category: 'intel-driven', ...second });
  };
  /** A confirmed lowering, as the route leaves it. */
  const lowered = (to: string, docs: unknown[] = SHOWN, confirmedAt = new Date().toISOString()) => store.insertOverride({
    source: 'reading', task_id: 't1', org_id: 'org-001', reading_id: 1, kind: 'weaker', stage: 0, control_id: null, from_state: 'prevented', to_state: to as never,
    reason: 'The action was Achilles\' own.', test: 'Tunnel', host: 'WS-014', snapshot: '{}', confirmed_by: 'user_ana', confirmed_by_name: 'Ana',
    confirmed_at: confirmedAt, projection_docs: JSON.stringify(docs),
  });
  const NOT_PREVENTED = (id: number) => ({ confirmed_not_prevented: true, confirmed_override_id: id });
  const later = (ms: number) => new Date(Date.now() + ms);

  it('writes the set-aside fields on every document and leaves the EDR\'s flags as they are', async () => {
    file();
    const id = lowered('detected');
    expect(await writer.applyProjection(id)).toBe('applied');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([NOT_PREVENTED(id), NOT_PREVENTED(id)]);
    expect(es.fields('t1::S2')).toMatchObject(EDR_STOPPED_STAGE);
    // Revoked, and the run confirmed again, this time as not about the run at all.
    revoke(id);
    await writer.clearProjection(id);
    const all = lowered('unprotected');
    expect(await writer.applyProjection(all)).toBe('applied');
    expect(es.confirmed('t1::S1')).toEqual({ confirmed_not_prevented: true, confirmed_not_detected: true, confirmed_override_id: all });
  });

  it('is not written when an EDR reported more than the person was shown', async () => {
    // A second EDR's alert arrived between the confirmation and the write.
    file({ defender_detected: true, crowdstrike_detected: true });
    const id = lowered('detected');
    expect(await writer.applyProjection(id)).toBe('stale');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
    expect(store.overridesInEffect([id])).toEqual(new Set());
  });

  it('is not written when its row does not say what the person was shown', async () => {
    file();
    const id = lowered('detected', STAGED);
    expect(await writer.applyProjection(id)).toBe('stale');
    expect(es.confirmed('t1::S2')).toEqual({});
  });

  it('goes stale, and comes off at once, when an EDR adds evidence later', async () => {
    file();
    const id = lowered('detected');
    await writer.applyProjection(id);
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 1000));
    expect(stateOf(id)).toBe('applied');
    // The enrichment pass finds the action on another stage too: evidence nobody was shown.
    es.put('t1::S1', 101, { ...es.fields('t1::S1'), defender_stage_detected: true });
    // A lowering is looked at again within the half hour, not after six.
    const soon = later(writer.VERIFY_AFTER_MS + writer.VERIFY_LOWERING_AGAIN_MS + 2000);
    // The sweep cannot run this pass (it stops at the first failure, and pages through every override):
    // the fields still come off, because they hide the new evidence with the old.
    es.state.failListing = true;
    const pass = await writer.reconcileOverrideProjections(soon);
    es.state.failListing = false;
    expect(pass).toMatchObject({ stale: 1, rewritten: 0, swept: 2, failed: 1 });
    expect(stateOf(id)).toBe('stale');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
    expect(es.fields('t1::S1')).toMatchObject({ defender_detected: true, defender_stage_detected: true });
  });

  it('keeps a lowering to be looked at while its fields cannot be taken off', async () => {
    file();
    const id = lowered('detected');
    await writer.applyProjection(id);
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 1000));
    es.put('t1::S1', 101, { ...es.fields('t1::S1'), confirmed_not_prevented: true, confirmed_override_id: id, defender_stage_detected: true });
    // The store takes no writes: stale now, the override would be in no queue, with its fields still hiding the new evidence.
    es.state.failBulk = true;
    const soon = later(writer.VERIFY_AFTER_MS + writer.VERIFY_LOWERING_AGAIN_MS + 2000);
    expect(await writer.reconcileOverrideProjections(soon)).toMatchObject({ stale: 0 });
    expect(stateOf(id)).toBe('applied');
    expect(es.confirmed('t1::S1')).toMatchObject({ confirmed_not_prevented: true });
    es.state.failBulk = false;
    // The next pass does it again, however soon it comes.
    expect(await writer.reconcileOverrideProjections(new Date(soon.getTime() + 5 * 60 * 1000))).toMatchObject({ stale: 1 });
    expect([stateOf(id), es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual(['stale', {}, {}]);
  });

  it('a changed prevention action is new evidence too', async () => {
    file();
    const id = lowered('detected');
    await writer.applyProjection(id);
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 1000));
    es.put('t1::S2', 999, { ...es.fields('t1::S2'), defender_prevention_action: 'quarantined' });
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + writer.VERIFY_LOWERING_AGAIN_MS + 2000));
    expect(stateOf(id)).toBe('stale');
  });

  it('stays in effect with less evidence than was shown: an ingestion drops the flags until they are found again', async () => {
    file();
    const id = lowered('detected');
    await writer.applyProjection(id);
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 1000));
    es.put('t1::S2', 999, { is_bundle_control: true, category: 'intel-driven', ...NOT_PREVENTED(id) });
    expect(await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + writer.VERIFY_LOWERING_AGAIN_MS + 2000))).toMatchObject({ stale: 0 });
    expect(stateOf(id)).toBe('applied');
    expect(es.confirmed('t1::S2')).toEqual(NOT_PREVENTED(id));
  });

  it('is looked at often only in its first days, and a raising override never is', async () => {
    file();
    const old = lowered('detected', SHOWN, new Date(Date.now() - writer.VERIFY_LOWERING_FOR_MS - 60_000).toISOString());
    await writer.applyProjection(old);
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 1000));
    es.put('t1::S1', 101, { ...es.fields('t1::S1'), defender_stage_detected: true });
    const soon = later(writer.VERIFY_AFTER_MS + writer.VERIFY_LOWERING_AGAIN_MS + 2000);
    expect(await writer.reconcileOverrideProjections(soon)).toMatchObject({ stale: 0 });
    expect(stateOf(old)).toBe('applied');
    // The six-hourly look still finds it.
    expect(await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + writer.VERIFY_AGAIN_MS + 2000))).toMatchObject({ stale: 1 });

    es.put('t2', 999, { category: 'intel-driven' });
    const raised = confirmed('t2', 'stopped_by_control', 0, null, SINGLE);
    await writer.applyProjection(raised);
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + writer.VERIFY_AGAIN_MS + 4000));
    const searches = es.state.searches;
    es.put('t2', 999, { ...es.fields('t2'), defender_detected: true });
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + writer.VERIFY_AGAIN_MS + writer.VERIFY_LOWERING_AGAIN_MS + 8000));
    expect(stateOf(raised)).toBe('applied');
    // Evidence beside a raising override is no reason to drop it either, when its turn comes.
    await writer.reconcileOverrideProjections(later(writer.VERIFY_AFTER_MS + 2 * writer.VERIFY_AGAIN_MS + 9000));
    expect(stateOf(raised)).toBe('applied');
    expect(es.state.searches).toBeGreaterThan(searches);
  });

  it('is put back with the same result at ingestion, and a reading never sees it', async () => {
    const t = stagedTask();
    await ingestResult(t, t.result!);
    const id = lowered('detected', [{ ...STAGED[0], evidence: [] }, { ...STAGED[1], evidence: [] }]);
    await writer.applyProjection(id);
    await ingestResult(t, t.result!);
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([NOT_PREVENTED(id), NOT_PREVENTED(id)]);
    const read = await liveSources.docs(['t1::S1', 't1::S2']);
    expect(read.status).toBe('ok');
    expect(read.docs.size).toBe(2);
    expect(JSON.stringify([...read.docs.values()])).not.toContain('confirmed_');
  });

  it('comes off when it is revoked', async () => {
    file();
    const id = lowered('unprotected');
    await writer.applyProjection(id);
    revoke(id);
    expect(await writer.clearProjection(id)).toBe('removed');
    expect([es.confirmed('t1::S1'), es.confirmed('t1::S2')]).toEqual([{}, {}]);
    expect(es.fields('t1::S2')).toMatchObject(EDR_STOPPED_STAGE);
  });
});
