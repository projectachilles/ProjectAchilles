import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;

vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));
vi.mock('../../agent/test-catalog.service.js', () => ({
  getTestMetadata: (uuid: string) => ({ uuid, name: `Test ${uuid}`, techniques: [] }),
}));
// Whether the release lets a person confirm a reading's proposal: off, as shipped, unless a test turns it on.
const confirming = vi.hoisted(() => ({ on: false }));
vi.mock('../../readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../readings/config.js')>()),
  confirmationAvailable: () => confirming.on,
  overridesHonoured: () => confirming.on,
}));
const s1Configured = vi.hoisted(() => ({ value: false }));
const { mockFetchEdrDocs } = vi.hoisted(() => ({
  mockFetchEdrDocs: vi.fn(async (_ids: string[]): Promise<{ status: 'ok' | 'unavailable' | 'not_configured'; docs: Map<string, Record<string, unknown>> }> =>
    ({ status: 'not_configured', docs: new Map() })),
}));
vi.mock('../../outcomes/edr.js', () => ({ fetchEdrDocs: mockFetchEdrDocs }));
vi.mock('../../integrations/settings.js', () => ({
  IntegrationsSettingsService: class {
    isDefenderConfigured() { return true; }
    isCrowdStrikeConfigured() { return false; }
    isSentinelOneConfigured() { return s1Configured.value; }
    isSophosConfigured() { return false; }
    isCortexConfigured() { return false; }
  },
}));
const { mockCurrentFingerprintMap } = vi.hoisted(() => ({
  mockCurrentFingerprintMap: vi.fn(async (): Promise<Map<string, { fingerprint: string; commit: string | null }> | undefined> => undefined),
}));
vi.mock('../../browser/currentFingerprints.js', () => ({ currentFingerprintMap: mockCurrentFingerprintMap }));
const resolveUserLabel = vi.hoisted(() => vi.fn(async (id: string) =>
  (id === 'user_jane' ? 'Jane Doe (jane@x.io)' : id === 'ou_ana' ? 'Ana (ana@x.io)' : id)));
vi.mock('../../notices/userLabel.js', async (importOriginal) => ({
  isUserId: (await importOriginal<typeof import('../../notices/userLabel.js')>()).isUserId,
  resolveUserLabel,
}));

const { getRunMatrix, computeRunTotals, listRuns, listAllRuns, runMatrixCsv } = await import('../matrix.js');
const { createCampaign, updateCampaign, listCampaigns } = await import('../campaigns.service.js');
const { insertNotice } = await import('../../notices/notices.repo.js');

const ORG = 'org-1';
let seq = 0;

function insertRun(
  id: string, campaignId: string, snapshot: object, noticeId: string | null = null, org = ORG,
  startedAt = new Date().toISOString(), startedBy = 'u1',
) {
  testDb
    .prepare(
      `INSERT INTO campaign_runs (id, campaign_id, org_id, started_by, started_at, notice_id, snapshot, task_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(id, campaignId, org, startedBy, startedAt, noticeId, JSON.stringify(snapshot));
}

function insertTask(o: {
  runId: string; agent: string; test: string; status: string; exit?: number; noticeId?: string | null;
  createdAt?: string; techniques?: string[]; id?: string; stdout?: string; error?: string; testVersion?: unknown;
}): string {
  const id = o.id ?? `task-${++seq}`;
  testDb
    .prepare(
      `INSERT INTO tasks (id, agent_id, org_id, type, status, payload, result, created_at, completed_at, notice_id, campaign_run_id)
       VALUES (?, ?, ?, 'execute_test', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, o.agent, ORG, o.status,
      JSON.stringify({
        test_uuid: o.test, test_name: o.test, metadata: { techniques: o.techniques ?? [] },
        ...(o.testVersion === undefined ? {} : { test_version: o.testVersion }),
      }),
      o.exit === undefined && o.error === undefined ? null : JSON.stringify({ exit_code: o.exit, stdout: o.stdout, error: o.error }),
      o.createdAt ?? '2026-10-23 10:00:00',
      o.status === 'completed' ? '2026-10-23T10:05:00.000Z' : null,
      o.noticeId ?? null, o.runId,
    );
  return id;
}

function notice(id: string, state: string, releaseAt: string | null) {
  insertNotice({
    id, kind: 'run', state: 'pending', sourceType: 'campaign', scheduleIds: [], timezone: 'UTC',
    createdBy: 'u1', createdAt: new Date().toISOString(), recipients: [], orgId: ORG,
  } as unknown as Parameters<typeof insertNotice>[0]);
  testDb.prepare('UPDATE run_notices SET state = ?, release_at = ? WHERE id = ?').run(state, releaseAt, id);
}

/** A CSV row without its last two columns (version, version_state): the eleven columns that existed before them. */
const legacyColumns = (line: string) => line.replace(/,[^,]*,[^,]*$/, '');

const snap = (tests: string[], agents: string[], skipped: object[] = []) => ({
  campaign_name: 'C',
  framework_label: 'Q4',
  tests: tests.map((t) => ({ uuid: t, name: `Test ${t}` })),
  agents: agents.map((a) => ({ id: a, hostname: `host-${a}`, os: 'windows' })),
  skipped,
});

describe('campaign run matrix', () => {
  beforeEach(() => {
    testDb = createTestDatabase();
    for (const a of ['a1', 'a2', 'a3', 'a4']) insertTestAgent(testDb, { id: a, org_id: ORG, hostname: `host-${a}`, os: 'windows' });
  });

  it('produces all 7 states', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    notice('n-wait', 'pending', null);
    notice('n-future', 'sent', future);
    notice('n-rel', 'overridden', past);
    insertRun('r1', 'c1', snap(['t1', 't2', 't3', 't4', 't5', 't6', 't7'], ['a1'], [{ test_uuid: 't7', agent_id: 'a1', reason: 'not built' }]), 'n-wait');
    insertTask({ runId: 'r1', agent: 'a1', test: 't1', status: 'pending', noticeId: 'n-wait' });
    insertTask({ runId: 'r1', agent: 'a1', test: 't2', status: 'pending', noticeId: 'n-future' });
    insertTask({ runId: 'r1', agent: 'a1', test: 't3', status: 'pending', noticeId: 'n-rel' });
    insertTask({ runId: 'r1', agent: 'a1', test: 't4', status: 'executing' });
    insertTask({ runId: 'r1', agent: 'a1', test: 't5', status: 'completed', exit: 126 });
    insertTask({ runId: 'r1', agent: 'a1', test: 't6', status: 'expired' });
    const m = (await getRunMatrix('r1', ORG));
    const st = (t: string) => m.cells[t].a1.state;
    expect([st('t1'), st('t2'), st('t3'), st('t4'), st('t5'), st('t6'), st('t7')]).toEqual([
      'waiting_for_notice', 'waiting_for_notice', 'running', 'running', 'protected', 'not_run', 'na',
    ]);
    expect(m.cells.t7.a1.reason).toBe('not built');
    expect(m.run.notice?.id).toBe('n-wait');

    insertTask({ runId: 'r1', agent: 'a1', test: 't1', status: 'completed', exit: 101, createdAt: '2026-10-23 11:00:00' });
    insertTask({ runId: 'r1', agent: 'a1', test: 't2', status: 'failed' , createdAt: '2026-10-23 11:00:00' });
    const m2 = (await getRunMatrix('r1', ORG));
    expect(m2.cells.t1.a1.state).toBe('unprotected');
    expect(m2.cells.t2.a1.state).toBe('error');
    expect(m2.totals.na).toBe(1);
  });

  it('percent protected: 2/3 -> 67, all-error -> null', async () => {
    insertRun('r2', 'c1', snap(['t1', 't2', 't3', 't4'], ['a1']));
    insertTask({ runId: 'r2', agent: 'a1', test: 't1', status: 'completed', exit: 105 });
    insertTask({ runId: 'r2', agent: 'a1', test: 't2', status: 'completed', exit: 127 });
    insertTask({ runId: 'r2', agent: 'a1', test: 't3', status: 'completed', exit: 101 });
    insertTask({ runId: 'r2', agent: 'a1', test: 't4', status: 'completed', exit: 1 });
    expect((await computeRunTotals('r2'))).toMatchObject({ protected: 2, unprotected: 1, error: 1, percent_protected: 67 });

    insertRun('r3', 'c1', snap(['t1'], ['a1']));
    insertTask({ runId: 'r3', agent: 'a1', test: 't1', status: 'failed' });
    expect((await computeRunTotals('r3')).percent_protected).toBeNull();
  });

  it('a retry wins over the failed original', async () => {
    insertRun('r4', 'c1', snap(['t1'], ['a1']));
    insertTask({ runId: 'r4', agent: 'a1', test: 't1', status: 'failed', createdAt: '2026-10-23 10:00:00' });
    insertTask({ runId: 'r4', agent: 'a1', test: 't1', status: 'completed', exit: 126, createdAt: '2026-10-23 10:30:00' });
    expect((await getRunMatrix('r4', ORG)).cells.t1.a1).toMatchObject({ state: 'protected', exit_code: 126 });
  });

  it('same created_at: higher rowid wins', async () => {
    insertRun('r5', 'c1', snap(['t1'], ['a1']));
    insertTask({ runId: 'r5', agent: 'a1', test: 't1', status: 'failed' });
    insertTask({ runId: 'r5', agent: 'a1', test: 't1', status: 'completed', exit: 101 });
    expect((await getRunMatrix('r5', ORG)).cells.t1.a1.state).toBe('unprotected');
  });

  it('snapshot is immutable after the campaign is edited', async () => {
    const c = createCampaign({ name: 'Snap', test_uuids: ['t1'], agent_ids: ['a1'] }, ORG, 'u1');
    insertRun('r6', c.id, snap(['t1'], ['a1']));
    insertTask({ runId: 'r6', agent: 'a1', test: 't1', status: 'completed', exit: 126 });
    const before = (await getRunMatrix('r6', ORG));
    updateCampaign(c.id, { name: 'Snap2', test_uuids: ['t2', 't3'], agent_ids: ['a2', 'a3'] }, ORG);
    const after = (await getRunMatrix('r6', ORG));
    expect(after.tests).toEqual(before.tests);
    expect(after.agents).toEqual(before.agents);
    expect(after.cells).toEqual(before.cells);
    expect(after.run.campaign_name).toBe('C');
  });

  it('cross-org getRunMatrix is a 404; undefined org is unfiltered; listRuns is scoped', async () => {
    insertRun('r7', 'c1', snap(['t1'], ['a1']));
    await expect(getRunMatrix('r7', 'other-org')).rejects.toThrow(/Campaign run not found/);
    expect((await getRunMatrix('r7', undefined)).run.id).toBe('r7');
    expect((await listRuns('c1', 'other-org', 25, 0))).toEqual({ items: [], total: 0 });
    expect((await listRuns('c1', ORG, 25, 0)).items).toHaveLength(1);
    expect((await listRuns('c1', undefined, 25, 0)).items[0]).toMatchObject({ id: 'r7', task_count: 1, percent_protected: null });
  });

  it('CSV: header, formula guard, comma quoting, na outcome with reason, techniques', async () => {
    const s = snap(['t1', 't2'], ['a1']);
    s.tests[0].name = "=cmd|' /C calc'!A0";
    s.agents[0].hostname = 'web,01';
    s.skipped = [{ test_uuid: 't2', agent_id: 'a1', reason: 'no windows binary' }] as never;
    insertRun('r8', 'c1', s);
    insertTask({ runId: 'r8', agent: 'a1', test: 't1', status: 'completed', exit: 101, techniques: ['T1059', 'T1105'] });
    const m8 = (await getRunMatrix('r8', ORG));
    const csv = runMatrixCsv(m8);
    const lines = csv.trimEnd().split('\r\n');
    expect(lines[0]).toBe('test,techniques,host,os,outcome,exit_code,reason,completed_at,as_of,stages,edr,version,version_state');
    const asOf = m8.as_of;
    expect(lines[1]).toMatch(/^'=cmd\|' \/C calc'!A0,T1059; T1105,"web,01",windows,unprotected,101,Ran without being blocked \(exit 101\)\.,2026-10-23T10:05:00\.000Z,/);
    expect(lines.slice(1).every((l) => legacyColumns(l).endsWith(',' + asOf + ',,'))).toBe(true);
    expect(legacyColumns(lines[2])).toBe(`Test t2,,"web,01",windows,na,,no windows binary,,${asOf},,`);
  });

  it('CSV: not_run has a blank exit_code (no -1) and its reason; error carries result.error', async () => {
    insertRun('r11', 'c1', snap(['t1', 't2', 't3'], ['a1']));
    insertTask({ runId: 'r11', agent: 'a1', test: 't1', status: 'expired', exit: -1, error: 'Not run: notice expired' });
    insertTask({ runId: 'r11', agent: 'a1', test: 't2', status: 'failed', exit: 1, error: 'binary crashed' });
    const m = (await getRunMatrix('r11', ORG));
    const lines = runMatrixCsv(m).trimEnd().split('\r\n');
    expect(legacyColumns(lines[1])).toBe(`Test t1,,host-a1,windows,not_run,,Not run: notice expired,,${m.as_of},,`);
    expect(legacyColumns(lines[2])).toBe(`Test t2,,host-a1,windows,error,1,binary crashed,,${m.as_of},,`);
    // No task at all: not_run, blank exit_code and reason.
    expect(legacyColumns(lines[3])).toBe(`Test t3,,host-a1,windows,not_run,,,,${m.as_of},,`);
  });

  it('error cells carry reason from result.error', async () => {
    insertRun('r12', 'c1', snap(['t1', 't2'], ['a1']));
    insertTask({ runId: 'r12', agent: 'a1', test: 't1', status: 'failed', error: 'download failed: 404' });
    insertTask({ runId: 'r12', agent: 'a1', test: 't2', status: 'completed', exit: 999, error: 'agent error' });
    const m = (await getRunMatrix('r12', ORG));
    expect(m.cells.t1.a1).toMatchObject({ state: 'error', reason: 'download failed: 404' });
    expect(m.cells.t2.a1).toMatchObject({ state: 'error', reason: 'Exit 999: did not complete, cause not established. agent error' });
  });

  it('large stdout does not affect the matrix; not_run surfaces result.error as reason', async () => {
    insertRun('r10', 'c1', snap(['t1', 't2'], ['a1']));
    insertTask({ runId: 'r10', agent: 'a1', test: 't1', status: 'completed', exit: 126, stdout: 'x'.repeat(2_000_000), techniques: ['T1'] });
    insertTask({ runId: 'r10', agent: 'a1', test: 't2', status: 'expired', error: 'Not run: host offline during notice window' });
    const m = (await getRunMatrix('r10', ORG));
    expect(m.cells.t1.a1).toMatchObject({ state: 'protected', exit_code: 126, reason: 'Blocked, exit 126.' });
    expect(m.cells.t2.a1).toMatchObject({ state: 'not_run', reason: 'Not run: host offline during notice window' });
    expect(runMatrixCsv(m)).toContain('Test t1,T1,');
  });

  it('listCampaigns last_run.percent_protected is populated', async () => {
    const c = createCampaign({ name: 'L', test_uuids: ['t1', 't2'], agent_ids: ['a1'] }, ORG, 'u1');
    insertRun('r9', c.id, snap(['t1', 't2'], ['a1']));
    insertTask({ runId: 'r9', agent: 'a1', test: 't1', status: 'completed', exit: 126 });
    insertTask({ runId: 'r9', agent: 'a1', test: 't2', status: 'completed', exit: 101 });
    const item = (await listCampaigns(ORG)).find((x) => x.id === c.id)!;
    expect(item.last_run?.percent_protected).toBe(50);
  });
  it('run.notice carries the sent record: sent_at and recipients', async () => {
    notice('n-sent', 'sent', '2026-10-23T10:10:00.000Z');
    testDb.prepare('UPDATE run_notices SET sent_at = ?, recipients = ? WHERE id = ?')
      .run('2026-10-23T10:00:00.000Z', JSON.stringify(['a@x.com', 'b@y.com']), 'n-sent');
    insertRun('r13', 'c1', snap(['t1'], ['a1']), 'n-sent');
    const n = (await getRunMatrix('r13', ORG)).run.notice;
    expect(n).toMatchObject({
      id: 'n-sent', run_tag: expect.stringMatching(/^PA-RUN-/), state: 'sent',
      sent_at: '2026-10-23T10:00:00.000Z', recipients: ['a@x.com', 'b@y.com'],
      override_by: null, override_reason: null, override_at: null,
    });
  });

  it('run.notice carries the override record', async () => {
    notice('n-ovr', 'overridden', '2026-10-23T10:00:00.000Z');
    testDb.prepare('UPDATE run_notices SET override_by = ?, override_reason = ?, override_at = ? WHERE id = ?')
      .run('user_admin', 'change window approved by CAB', '2026-10-23T09:59:00.000Z', 'n-ovr');
    insertRun('r14', 'c1', snap(['t1'], ['a1']), 'n-ovr');
    expect((await getRunMatrix('r14', ORG)).run.notice).toMatchObject({
      state: 'overridden', sent_at: null, recipients: [],
      override_by: 'user_admin', override_reason: 'change window approved by CAB', override_at: '2026-10-23T09:59:00.000Z',
    });
  });

  it('run.notice is null with no notice, and a notice of another org is not read', async () => {
    insertRun('r15', 'c1', snap(['t1'], ['a1']));
    expect((await getRunMatrix('r15', ORG)).run.notice).toBeNull();
    insertNotice({
      id: 'n-other', kind: 'run', state: 'sent', sourceType: 'run_now', scheduleIds: [], timezone: 'UTC',
      createdBy: 'u9', createdAt: new Date().toISOString(), recipients: ['x@other.com'], orgId: 'org-2',
    } as unknown as Parameters<typeof insertNotice>[0]);
    insertRun('r16', 'c1', snap(['t1'], ['a1']), 'n-other');
    expect((await getRunMatrix('r16', ORG)).run.notice).toBeNull();
  });

  it('started_by_name comes from the snapshot, falling back to started_by', async () => {
    insertRun('r17', 'c1', { ...snap(['t1'], ['a1']), started_by_name: 'Jane Doe' });
    insertRun('r18', 'c1', snap(['t1'], ['a1']));
    expect((await getRunMatrix('r17', ORG)).run).toMatchObject({ started_by: 'u1', started_by_name: 'Jane Doe' });
    expect((await getRunMatrix('r18', ORG)).run).toMatchObject({ started_by: 'u1', started_by_name: 'u1' });
    const items = (await listRuns('c1', ORG, 25, 0)).items;
    expect(items.find((r) => r.id === 'r17')?.started_by_name).toBe('Jane Doe');
    expect(items.find((r) => r.id === 'r18')?.started_by_name).toBe('u1');
    const all = (await listAllRuns(ORG, 25, 0)).items;
    expect(all.find((r) => r.id === 'r17')?.started_by_name).toBe('Jane Doe');
    expect(all.find((r) => r.id === 'r18')?.started_by_name).toBe('u1');
  });

  it('listRuns / listAllRuns page newest first and report total', async () => {
    for (let i = 0; i < 5; i++) {
      insertRun(`p${i}`, i < 3 ? 'cA' : 'cB', snap(['t1'], ['a1']), null, ORG, `2026-10-2${i}T10:00:00.000Z`);
    }
    insertRun('p-other', 'cA', snap(['t1'], ['a1']), null, 'org-2', '2026-10-29T10:00:00.000Z');
    expect((await listRuns('cA', ORG, 2, 0))).toMatchObject({ total: 3, items: [{ id: 'p2' }, { id: 'p1' }] });
    expect((await listRuns('cA', ORG, 2, 2))).toMatchObject({ total: 3, items: [{ id: 'p0' }] });
    expect((await listRuns('cA', ORG, 2, 2)).items).toHaveLength(1);
    expect((await listRuns('cA', undefined, 25, 0)).total).toBe(4);
    const all = (await listAllRuns(ORG, 3, 1));
    expect(all.total).toBe(5);
    expect(all.items.map((r) => r.id)).toEqual(['p3', 'p2', 'p1']);
    expect((await listAllRuns(ORG, 25, 10))).toEqual({ items: [], total: 5 });
    expect((await listAllRuns(undefined, 25, 0)).total).toBe(6);
  });

  it('a run started by an OIDC user (browser or CLI token) shows the name', async () => {
    insertRun('r20', 'c1', { ...snap(['t1'], ['a1']), started_by_name: 'ou_ana' }, null, ORG, undefined, 'ou_ana');
    expect((await getRunMatrix('r20', ORG)).run.started_by_name).toBe('Ana (ana@x.io)');
  });

  it('a stored name that looks like another user\'s id is shown as stored, and nobody is looked up', async () => {
    resolveUserLabel.mockClear();
    insertRun('r21', 'c1', { ...snap(['t1'], ['a1']), started_by_name: 'ou_ana' }, null, ORG, undefined, 'ou_mallory');
    insertRun('r22', 'c1', { ...snap(['t1'], ['a1']), started_by_name: 'user_jane' }, null, ORG, undefined, 'user_mallory');
    expect((await getRunMatrix('r21', ORG)).run.started_by_name).toBe('ou_ana');
    expect((await getRunMatrix('r22', ORG)).run.started_by_name).toBe('user_jane');
    expect(resolveUserLabel).not.toHaveBeenCalled();
  });

  it('a run with no stored name resolves its own starter id', async () => {
    insertRun('r23', 'c1', snap(['t1'], ['a1']), null, ORG, undefined, 'ou_ana');
    expect((await getRunMatrix('r23', ORG)).run.started_by_name).toBe('Ana (ana@x.io)');
  });

  it('started_by_name stored as a Clerk user id is resolved for display', async () => {
    insertRun('r19', 'c1', { ...snap(['t1'], ['a1']), started_by_name: 'user_jane' }, null, ORG, undefined, 'user_jane');
    expect((await getRunMatrix('r19', ORG)).run.started_by_name).toBe('Jane Doe (jane@x.io)');
    expect((await listRuns('c1', ORG, 25, 0)).items[0].started_by_name).toBe('Jane Doe (jane@x.io)');
  });

  describe('EDR correlation', () => {
    afterEach(() => mockFetchEdrDocs.mockImplementation(async () => ({ status: 'not_configured', docs: new Map() })));

    function bundleTask(runId: string, agent: string, test: string, exit: number, controls: object[]) {
      const id = `task-${++seq}`;
      testDb.prepare(
        `INSERT INTO tasks (id, agent_id, org_id, type, status, payload, result, created_at, completed_at, campaign_run_id)
         VALUES (?, ?, ?, 'execute_test', 'completed', ?, ?, '2026-10-23 10:00:00', '2026-10-23T10:05:00.000Z', ?)`,
      ).run(id, agent, ORG, JSON.stringify({ test_uuid: test, metadata: { category: 'intel-driven', techniques: [] } }),
        JSON.stringify({ exit_code: exit, stdout: 'x', stderr: '', bundle_results: { controls } }), runId);
      return id;
    }

    it('says on the cell that a person\'s confirmation is why it reads as it does', async () => {
      insertRun('e9', 'c1', snap(['t1', 't2', 't3'], ['a1']));
      const stages = [{ control_id: 'T1105', exit_code: 101, skipped: false }, { control_id: 'T1572', exit_code: 999, skipped: false }];
      const byPerson = bundleTask('e9', 'a1', 't1', 999, stages);
      const byEdr = bundleTask('e9', 'a1', 't2', 999, stages);
      const lowered = bundleTask('e9', 'a1', 't3', 999, stages);
      const edrStopped = { is_bundle_control: true, defender_detected: true, defender_stage_detected: true, defender_prevented: true, defender_stage_prevented: true, defender_prevention_action: 'process_killed' };
      mockFetchEdrDocs.mockImplementation(async () => ({
        status: 'ok',
        docs: new Map<string, Record<string, unknown>>([
          [`${byPerson}::T1572`, { event: { ERROR: 999 }, f0rtika: { is_bundle_control: true, confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true } }],
          [`${byEdr}::T1572`, { event: { ERROR: 999 }, f0rtika: edrStopped }],
          [`${lowered}::T1105`, { event: { ERROR: 101 }, f0rtika: { is_bundle_control: true, defender_detected: true, confirmed_not_prevented: true } }],
          [`${lowered}::T1572`, { event: { ERROR: 999 }, f0rtika: { ...edrStopped, confirmed_not_prevented: true } }],
        ]),
      }));
      confirming.on = true;
      try {
        const { cells } = await getRunMatrix('e9', ORG);
        expect(cells.t1.a1).toMatchObject({ state: 'prevented', confirmed: 'prevented' });
        expect(cells.t1.a1.reason).toContain('confirmed by a person');
        expect(cells.t2.a1).toMatchObject({ state: 'prevented' });
        expect(cells.t2.a1).not.toHaveProperty('confirmed');
        expect(cells.t3.a1).toMatchObject({ state: 'detected', confirmed: 'not_prevented' });
      } finally {
        confirming.on = false;
      }
      // As shipped the confirmation is not read, so there is nothing to say.
      const off = (await getRunMatrix('e9', ORG)).cells;
      expect([off.t1.a1.state, 'confirmed' in off.t1.a1, off.t3.a1.state, 'confirmed' in off.t3.a1]).toEqual(['unprotected', false, 'prevented', false]);
    });

    it('looks up stage docs by task id :: control id and labels the cell like Analytics', async () => {
      insertRun('e1', 'c1', snap(['t1', 't2'], ['a1']));
      const k = bundleTask('e1', 'a1', 't1', 999, [
        { control_id: 'T1105', exit_code: 101, skipped: false }, { control_id: 'T1572', exit_code: 999, skipped: false },
      ]);
      const single = insertTask({ runId: 'e1', agent: 'a1', test: 't2', status: 'completed', exit: 101 });
      mockFetchEdrDocs.mockImplementation(async () => ({
        status: 'ok',
        docs: new Map<string, Record<string, unknown>>([
          [`${k}::T1572`, { event: { ERROR: 999 }, f0rtika: { is_bundle_control: true, defender_detected: true, defender_stage_detected: true, defender_prevented: true, defender_stage_prevented: true, defender_prevention_action: 'process_killed' } }],
          [single, { event: { ERROR: 101 }, f0rtika: { defender_detected: true, defender_stage_detected: true } }],
        ]),
      }));
      const m = await getRunMatrix('e1', ORG);
      expect(mockFetchEdrDocs).toHaveBeenCalledWith(expect.arrayContaining([`${k}::T1105`, `${k}::T1572`, single]));
      expect(m.cells.t1.a1).toMatchObject({ state: 'prevented', edr: 'Defender: prevented (process killed)', stages_text: '1:101 2:999' });
      expect(m.cells.t2.a1).toMatchObject({ state: 'detected', edr: 'Defender: alert raised' });
      // Prevented and detected count as protected, like the Defense Score.
      expect(m.totals).toMatchObject({ prevented: 1, detected: 1, percent_protected: 100 });
      expect(m.edr).toEqual({ status: 'ok', sources: ['Microsoft Defender'] });
      // EDR integrations are deployment-wide, and SentinelOne counts like the others.
      s1Configured.value = true;
      try {
        expect((await getRunMatrix('e1', ORG)).edr.sources).toEqual(['Microsoft Defender', 'SentinelOne']);
      } finally {
        s1Configured.value = false;
      }
      const csv = runMatrixCsv(m).trimEnd().split('\r\n');
      expect(legacyColumns(csv[1]).endsWith(',1:101 2:999,Defender: prevented (process killed)')).toBe(true);
    });

    it('EDR unavailable: exit codes only, and the run says so', async () => {
      insertRun('e2', 'c1', snap(['t1'], ['a1']));
      insertTask({ runId: 'e2', agent: 'a1', test: 't1', status: 'completed', exit: 101 });
      mockFetchEdrDocs.mockImplementation(async () => ({ status: 'unavailable', docs: new Map() }));
      const m = await getRunMatrix('e2', ORG);
      expect(m.cells.t1.a1).toMatchObject({ state: 'unprotected', edr: 'unavailable' });
      expect(m.edr.status).toBe('unavailable');
    });

    it('does not look up docs for unfinished tasks or cyber-hygiene bundles', async () => {
      insertRun('e3', 'c1', snap(['t1', 't2'], ['a1']));
      insertTask({ runId: 'e3', agent: 'a1', test: 't1', status: 'executing' });
      testDb.prepare(
        `INSERT INTO tasks (id, agent_id, org_id, type, status, payload, result, created_at, completed_at, campaign_run_id)
         VALUES ('ch', 'a1', ?, 'execute_test', 'completed', ?, ?, '2026-10-23 10:00:00', '2026-10-23T10:05:00.000Z', 'e3')`,
      ).run(ORG, JSON.stringify({ test_uuid: 't2', metadata: { category: 'cyber-hygiene' } }),
        JSON.stringify({ exit_code: 126, bundle_results: { controls: [{ control_id: 'CH-1', exit_code: 126, compliant: true }] } }));
      mockFetchEdrDocs.mockClear();
      const m = await getRunMatrix('e3', ORG);
      expect(mockFetchEdrDocs).toHaveBeenCalledWith([]);
      expect(m.cells.t2.a1).toMatchObject({ state: 'protected', reason: '1 of 1 controls compliant.' });
    });
  });

  describe('test version', () => {
    const COMMIT_A = 'a'.repeat(7) + '1234567890abcdef1234567890abcdef1';
    const COMMIT_B = 'b'.repeat(7) + '1234567890abcdef1234567890abcdef1';
    const stamp = (o: Record<string, unknown> = {}) => ({ built_at: '2026-11-20T10:00:00.000Z', build_source: 'built', ...o });

    afterEach(() => {
      mockCurrentFingerprintMap.mockReset();
      mockCurrentFingerprintMap.mockImplementation(async () => undefined);
      mockFetchEdrDocs.mockImplementation(async () => ({ status: 'not_configured', docs: new Map() }));
    });

    it("comes from the task payload, with Elasticsearch unavailable", async () => {
      mockFetchEdrDocs.mockImplementation(async () => ({ status: 'unavailable', docs: new Map() }));
      mockCurrentFingerprintMap.mockImplementation(async () => new Map([['t1', { fingerprint: 'fp-1', commit: null }]]));
      insertRun('v1', 'c1', snap(['t1'], ['a1']));
      insertTask({ runId: 'v1', agent: 'a1', test: 't1', status: 'completed', exit: 101, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-1' }) });
      const m = await getRunMatrix('v1', ORG);
      expect(m.edr.status).toBe('unavailable');
      expect(m.cells.t1.a1.version).toEqual({ commit: COMMIT_A, fingerprint: 'fp-1', state: 'current' });
    });

    it('no stamp, or a malformed one, is not recorded', async () => {
      mockCurrentFingerprintMap.mockImplementation(async () => new Map([['t1', { fingerprint: 'fp-1', commit: null }], ['t2', { fingerprint: 'fp-2', commit: null }]]));
      insertRun('v2', 'c1', snap(['t1', 't2'], ['a1']));
      insertTask({ runId: 'v2', agent: 'a1', test: 't1', status: 'completed', exit: 101 });
      insertTask({ runId: 'v2', agent: 'a1', test: 't2', status: 'completed', exit: 101, testVersion: stamp({ built_at: 'yesterday', commit: COMMIT_A, fingerprint: 'fp-2' }) });
      const m = await getRunMatrix('v2', ORG);
      expect(m.cells.t1.a1.version).toEqual({ commit: null, fingerprint: null, state: 'not_recorded' });
      expect(m.cells.t2.a1.version).toEqual({ commit: null, fingerprint: null, state: 'not_recorded' });
    });

    it('current at the commit synced now, whatever the fingerprint; older at another commit', async () => {
      // t1's result was fingerprinted under an earlier rule: same commit, same files.
      mockCurrentFingerprintMap.mockImplementation(async () => new Map([
        ['t1', { fingerprint: 'fp-new-rule', commit: COMMIT_A }],
        ['t2', { fingerprint: 'fp-2', commit: COMMIT_A }],
        ['t3', { fingerprint: 'fp-3', commit: COMMIT_A }],
      ]));
      insertRun('v9', 'c1', snap(['t1', 't2', 't3', 't4'], ['a1']));
      insertTask({ runId: 'v9', agent: 'a1', test: 't1', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-old-rule' }) });
      insertTask({ runId: 'v9', agent: 'a1', test: 't2', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_B, fingerprint: 'fp-old' }) });
      // No task is written like this (a trusted stamp gives both, an untrusted one neither): a commit is never compared on its own.
      insertTask({ runId: 'v9', agent: 'a1', test: 't3', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A }) });
      // t4 is not in the library now.
      insertTask({ runId: 'v9', agent: 'a1', test: 't4', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-x' }) });
      const m = await getRunMatrix('v9', ORG);
      expect(m.cells.t1.a1.version).toEqual({ commit: COMMIT_A, fingerprint: 'fp-old-rule', state: 'current' });
      expect(m.cells.t2.a1.version).toEqual({ commit: COMMIT_B, fingerprint: 'fp-old', state: 'older' });
      expect(m.cells.t3.a1.version).toEqual({ commit: COMMIT_A, fingerprint: null, state: 'unknown' });
      expect(m.cells.t4.a1.version).toEqual({ commit: COMMIT_A, fingerprint: 'fp-x', state: 'unknown' });
    });

    it('without a current commit, current only on an exact fingerprint match; older, or unknown when it cannot be compared', async () => {
      mockCurrentFingerprintMap.mockImplementation(async () => new Map([['t1', { fingerprint: 'fp-1', commit: null }], ['t2', { fingerprint: 'fp-2', commit: null }], ['t3', { fingerprint: 'fp-3', commit: null }]]));
      insertRun('v3', 'c1', snap(['t1', 't2', 't3', 't4'], ['a1']));
      insertTask({ runId: 'v3', agent: 'a1', test: 't1', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-1' }) });
      insertTask({ runId: 'v3', agent: 'a1', test: 't2', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_B, fingerprint: 'fp-old' }) });
      insertTask({ runId: 'v3', agent: 'a1', test: 't3', status: 'completed', exit: 126, testVersion: stamp({ build_source: 'uploaded' }) });
      insertTask({ runId: 'v3', agent: 'a1', test: 't4', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-1' }) });
      const m = await getRunMatrix('v3', ORG);
      expect(m.cells.t1.a1.version).toEqual({ commit: COMMIT_A, fingerprint: 'fp-1', state: 'current' });
      expect(m.cells.t2.a1.version).toEqual({ commit: COMMIT_B, fingerprint: 'fp-old', state: 'older' });
      // Recorded without a fingerprint.
      expect(m.cells.t3.a1.version).toEqual({ commit: null, fingerprint: null, state: 'unknown' });
      // Same fingerprint as another test's current one, but t4 is missing from the map.
      expect(m.cells.t4.a1.version).toEqual({ commit: COMMIT_A, fingerprint: 'fp-1', state: 'unknown' });
      expect(mockCurrentFingerprintMap).toHaveBeenCalledTimes(1);
    });

    it('current versions unreadable: recorded cells keep the commit and have no state', async () => {
      mockCurrentFingerprintMap.mockImplementation(async () => undefined);
      insertRun('v4', 'c1', snap(['t1', 't2'], ['a1']));
      insertTask({ runId: 'v4', agent: 'a1', test: 't1', status: 'executing', testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-1' }) });
      insertTask({ runId: 'v4', agent: 'a1', test: 't2', status: 'completed', exit: 101 });
      const m = await getRunMatrix('v4', ORG);
      expect(m.cells.t1.a1.version).toEqual({ commit: COMMIT_A, fingerprint: 'fp-1' });
      expect(m.cells.t2.a1.version).toEqual({ commit: null, fingerprint: null, state: 'not_recorded' });
    });

    it('a cell with no task has no version', async () => {
      mockCurrentFingerprintMap.mockImplementation(async () => new Map([['t1', { fingerprint: 'fp-1', commit: null }]]));
      insertRun('v5', 'c1', snap(['t1', 't2'], ['a1'], [{ test_uuid: 't1', agent_id: 'a1', reason: 'not built' }]));
      const m = await getRunMatrix('v5', ORG);
      expect(m.cells.t1.a1.state).toBe('na');
      expect(m.cells.t1.a1).not.toHaveProperty('version');
      expect(m.cells.t2.a1.state).toBe('not_run');
      expect(m.cells.t2.a1).not.toHaveProperty('version');
    });

    it('CSV: version and version_state columns appended, the first eleven unchanged', async () => {
      mockCurrentFingerprintMap.mockImplementation(async () => new Map([['t1', { fingerprint: 'fp-1', commit: null }], ['t2', { fingerprint: 'fp-2', commit: null }], ['t3', { fingerprint: 'fp-3', commit: null }]]));
      insertRun('v6', 'c1', snap(['t1', 't2', 't3', 't4', 't5', 't6'], ['a1'], [{ test_uuid: 't6', agent_id: 'a1', reason: 'not built' }]));
      insertTask({ runId: 'v6', agent: 'a1', test: 't1', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-1' }) });
      insertTask({ runId: 'v6', agent: 'a1', test: 't2', status: 'completed', exit: 101, testVersion: stamp({ commit: COMMIT_B, fingerprint: 'fp-old' }) });
      insertTask({ runId: 'v6', agent: 'a1', test: 't3', status: 'completed', exit: 101, testVersion: stamp({ build_source: 'uploaded' }) });
      insertTask({ runId: 'v6', agent: 'a1', test: 't4', status: 'completed', exit: 101 });
      const m = await getRunMatrix('v6', ORG);
      const lines = runMatrixCsv(m).trimEnd().split('\r\n');
      expect(lines[0]).toBe('test,techniques,host,os,outcome,exit_code,reason,completed_at,as_of,stages,edr,version,version_state');
      const prefix = (test: string, outcome: string, exit: string, reason: string, completed = '2026-10-23T10:05:00.000Z') =>
        `Test ${test},,host-a1,windows,${outcome},${exit},${reason},${completed},${m.as_of},,`;
      expect(lines[1]).toBe(`${prefix('t1', 'protected', '126', '"Blocked, exit 126."')},aaaaaaa,current`);
      expect(lines[2]).toBe(`${prefix('t2', 'unprotected', '101', 'Ran without being blocked (exit 101).')},bbbbbbb,older`);
      expect(lines[3]).toBe(`${prefix('t3', 'unprotected', '101', 'Ran without being blocked (exit 101).')},,version unknown`);
      expect(lines[4]).toBe(`${prefix('t4', 'unprotected', '101', 'Ran without being blocked (exit 101).')},,not recorded`);
      // No task: no version, no state.
      expect(lines[5]).toBe(`${prefix('t5', 'not_run', '', '', '')},,`);
      expect(lines[6]).toBe(`${prefix('t6', 'na', '', 'not built', '')},,`);

      // No state when the current versions can't be read; the commit stays.
      mockCurrentFingerprintMap.mockImplementation(async () => undefined);
      const unread = runMatrixCsv(await getRunMatrix('v6', ORG)).trimEnd().split('\r\n');
      expect(unread[2].endsWith(',bbbbbbb,')).toBe(true);
      expect(unread[4].endsWith(',,not recorded')).toBe(true);
    });

    it('reads the current versions in parallel with the Elasticsearch read, not before it', async () => {
      let esCalled!: () => void;
      const esStarted = new Promise<void>((resolve) => { esCalled = resolve; });
      mockFetchEdrDocs.mockImplementation(async () => { esCalled(); return { status: 'not_configured', docs: new Map() }; });
      // The read answers only once the Elasticsearch read has started (or fails after 500 ms).
      mockCurrentFingerprintMap.mockImplementation(async () => {
        await Promise.race([esStarted, new Promise((_, reject) => setTimeout(() => reject(new Error('ES read not started')), 500))]);
        return new Map([['t1', { fingerprint: 'fp-1', commit: null }]]);
      });
      insertRun('v8', 'c1', snap(['t1'], ['a1']));
      insertTask({ runId: 'v8', agent: 'a1', test: 't1', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-1' }) });
      const m = await getRunMatrix('v8', ORG);
      expect(m.cells.t1.a1.version).toEqual({ commit: COMMIT_A, fingerprint: 'fp-1', state: 'current' });
      expect(mockCurrentFingerprintMap).toHaveBeenCalledTimes(1);
    });

    it('the run-list paths never read the current versions', async () => {
      insertRun('v7', 'c1', snap(['t1'], ['a1']));
      insertTask({ runId: 'v7', agent: 'a1', test: 't1', status: 'completed', exit: 126, testVersion: stamp({ commit: COMMIT_A, fingerprint: 'fp-1' }) });
      mockCurrentFingerprintMap.mockClear();
      await computeRunTotals('v7');
      await listRuns('c1', ORG, 25, 0);
      await listAllRuns(ORG, 25, 0);
      expect(mockCurrentFingerprintMap).not.toHaveBeenCalled();
    });
  });
});
