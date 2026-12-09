import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent, insertTestTask } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;

vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { listEarlierResults, getLinkedTaskOutcomes, EARLIER_RESULTS_SQL } = await import('../notices.repo.js');

const UUID = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_UUID = 'aaaaaaaa-0000-4000-8000-000000000002';
const AGENT = 'agent-001';
const ORG = 'org-001';
const NOTICE = 'notice-now';
const BEFORE = '2026-12-08 12:00:00';

const payload = (o: { uuid?: string; name?: string; category?: string; techniques?: string[] } = {}) =>
  JSON.stringify({
    test_uuid: o.uuid ?? UUID,
    test_name: o.name ?? 'Ransomware chain',
    metadata: { category: o.category ?? 'intel-driven', techniques: o.techniques ?? ['T1486'] },
  });

interface TaskSpec {
  id: string;
  createdAt: string;
  status?: string;
  result?: object | null;
  agentId?: string;
  orgId?: string | null;
  uuid?: string;
  noticeId?: string | null;
  completedAt?: string | null;
}

function addTask(s: TaskSpec) {
  insertTestTask(testDb, {
    id: s.id,
    agent_id: s.agentId ?? AGENT,
    org_id: s.orgId ?? ORG,
    payload: payload({ uuid: s.uuid }),
    created_at: s.createdAt,
  });
  testDb
    .prepare('UPDATE tasks SET status = ?, result = ?, completed_at = ?, notice_id = ?, org_id = ? WHERE id = ?')
    .run(
      s.status ?? 'completed',
      s.result === null ? null : JSON.stringify(s.result ?? { exit_code: 101, hostname: 'WS-014' }),
      s.completedAt === undefined ? s.createdAt : s.completedAt,
      s.noticeId ?? null,
      s.orgId === null ? null : (s.orgId ?? ORG),
      s.id,
    );
}

function archive(s: { id: string; createdAt: string; status?: string; orgId?: string | null; noticeId?: string | null; withTestUuidField?: boolean }) {
  const row: Record<string, unknown> = {
    id: s.id,
    agent_id: AGENT,
    org_id: s.orgId === undefined ? ORG : s.orgId,
    type: 'execute_test',
    status: s.status ?? 'completed',
    payload: payload(),
    result: JSON.stringify({ exit_code: 126, hostname: 'WS-014', stdout: 'x'.repeat(2000) }),
    created_at: s.createdAt,
    completed_at: s.createdAt,
    notice_id: s.noticeId ?? null,
  };
  if (s.withTestUuidField) row.test_uuid = UUID;
  testDb
    .prepare('INSERT INTO deleted_tasks (id, agent_id, org_id, type, status, row, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(s.id, AGENT, row.org_id, 'execute_test', row.status, JSON.stringify(row), '2026-12-08T00:00:00.000Z', 'alice');
}

const pair = { testUuid: UUID, agentId: AGENT, orgId: ORG as string | null };
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

beforeEach(() => {
  testDb = createTestDatabase();
  insertTestAgent(testDb, { id: AGENT, org_id: ORG, hostname: 'WS-014' });
  testDb.prepare(`
    INSERT INTO run_notices (id, kind, state, source_type, schedule_ids, timezone, announced_agent_ids, created_by, created_at, recipients)
    VALUES (?, 'run', 'sent', 'run_now', '[]', 'UTC', '[]', 'alice', ?, '[]')
  `).run(NOTICE, '2026-12-08T11:00:00.000Z');
});

describe('listEarlierResults', () => {
  it('lists earlier results of the pair newest first, across other schedules and manual runs', () => {
    addTask({ id: 'e1', createdAt: '2026-12-01 09:00:00' });
    addTask({ id: 'e3', createdAt: '2026-12-03 09:00:00' });
    addTask({ id: 'e2', createdAt: '2026-12-02 09:00:00', status: 'failed', result: { error: 'Agent went offline during execution', exit_code: -1 } });
    const rows = listEarlierResults(pair, NOTICE, BEFORE, 10);
    expect(ids(rows)).toEqual(['e3', 'e2', 'e1']);
    expect(rows[0]).toMatchObject({ status: 'completed', created_at: '2026-12-03 09:00:00', completed_at: '2026-12-03 09:00:00', category: 'intel-driven' });
    expect(JSON.parse(rows[0].result!)).toMatchObject({ exit_code: 101, hostname: 'WS-014' });
  });

  it('leaves out tasks of this notice, tasks created at or after beforeCreatedAt, pending tasks, and other organizations', () => {
    addTask({ id: 'keep', createdAt: '2026-12-07 09:00:00' });
    addTask({ id: 'mine', createdAt: '2026-12-07 10:00:00', noticeId: NOTICE });
    addTask({ id: 'at', createdAt: BEFORE });
    addTask({ id: 'after', createdAt: '2026-12-08 12:00:01' });
    addTask({ id: 'pending', createdAt: '2026-12-07 11:00:00', status: 'pending', result: null });
    addTask({ id: 'otherorg', createdAt: '2026-12-07 12:00:00', orgId: 'org-002' });
    addTask({ id: 'otheruuid', createdAt: '2026-12-07 13:00:00', uuid: OTHER_UUID });
    insertTestAgent(testDb, { id: 'agent-002', org_id: ORG, hostname: 'SRV-03' });
    addTask({ id: 'otheragent', createdAt: '2026-12-07 14:00:00', agentId: 'agent-002' });
    expect(ids(listEarlierResults(pair, NOTICE, BEFORE, 10))).toEqual(['keep']);
  });

  it('treats a NULL organization as equal only to NULL', () => {
    // tasks.org_id is NOT NULL; only an archived row can have none.
    addTask({ id: 'org', createdAt: '2026-12-06 09:00:00' });
    archive({ id: 'dnull', createdAt: '2026-12-05 09:00:00', orgId: null });
    archive({ id: 'dorg', createdAt: '2026-12-04 09:00:00' });
    expect(ids(listEarlierResults({ ...pair, orgId: null }, NOTICE, BEFORE, 10))).toEqual(['dnull']);
    expect(ids(listEarlierResults(pair, NOTICE, BEFORE, 10))).toEqual(['org', 'dorg']);
  });

  it('finds a result that lives only in deleted_tasks, also when its archived row has no test_uuid field', () => {
    addTask({ id: 'live', createdAt: '2026-12-03 09:00:00' });
    archive({ id: 'gone-with-field', createdAt: '2026-12-02 09:00:00', withTestUuidField: true });
    archive({ id: 'gone-no-field', createdAt: '2026-12-01 09:00:00' });
    archive({ id: 'gone-mine', createdAt: '2026-12-04 09:00:00', noticeId: NOTICE });
    archive({ id: 'gone-pending', createdAt: '2026-12-04 10:00:00', status: 'cancelled' });
    const rows = listEarlierResults(pair, NOTICE, BEFORE, 10);
    expect(ids(rows)).toEqual(['live', 'gone-with-field', 'gone-no-field']);
    expect(rows[2]).toMatchObject({ status: 'completed', created_at: '2026-12-01 09:00:00', category: 'intel-driven' });
  });

  it('returns the narrow result for a compacted task', () => {
    addTask({
      id: 'big',
      createdAt: '2026-12-02 09:00:00',
      result: { exit_code: 101, stdout: 's'.repeat(50_000), hostname: 'WS-014', bundle_results: { controls: [{ control_id: 'S1', control_name: 'Dropper', exit_code: 101, details: 'd'.repeat(500) }] } },
    });
    archive({ id: 'bigarch', createdAt: '2026-12-01 09:00:00' });
    const rows = listEarlierResults(pair, NOTICE, BEFORE, 10);
    expect(rows[0].result!.length).toBeLessThan(400);
    expect(JSON.parse(rows[0].result!).bundle_results.controls[0]).toEqual({
      control_id: 'S1', control_name: 'Dropper', exit_code: 101, skipped: null, compliant: null, status: null,
    });
    expect(rows[1].result!).not.toContain('stdout');
    expect(JSON.parse(rows[1].result!)).toMatchObject({ exit_code: 126, hostname: 'WS-014' });
  });

  it('offset skips the newest rows', () => {
    for (let i = 1; i <= 5; i++) addTask({ id: `t${i}`, createdAt: `2026-12-0${i} 09:00:00` });
    expect(ids(listEarlierResults(pair, NOTICE, BEFORE, 2, 1))).toEqual(['t4', 't3']);
    expect(ids(listEarlierResults(pair, NOTICE, BEFORE, 2))).toEqual(['t5', 't4']);
  });
});

describe('listEarlierResults query plan', () => {
  it('reads deleted_tasks through an index, never by a full scan', () => {
    archive({ id: 'd1', createdAt: '2026-12-01 09:00:00' });
    const plan = (testDb
      .prepare(`EXPLAIN QUERY PLAN ${EARLIER_RESULTS_SQL}`)
      .all(UUID, AGENT, ORG, BEFORE, NOTICE, AGENT, ORG, UUID, BEFORE, NOTICE, 1, 0) as Array<{ detail: string }>)
      .map((r) => r.detail);
    expect(plan.some((d) => /deleted_tasks|\bd\b/.test(d))).toBe(true);
    expect(plan.filter((d) => /^SCAN (d|deleted_tasks)\b/.test(d))).toEqual([]);
  });
});

describe('getLinkedTaskOutcomes', () => {
  it('carries agent_id, org_id, test_uuid, test_name, techniques and agent_hostname, with agent_hostname null when the agent row is gone', () => {
    addTask({ id: 'n1', createdAt: '2026-12-08 12:30:00', noticeId: NOTICE });
    const [row] = getLinkedTaskOutcomes(NOTICE);
    expect(row).toMatchObject({
      id: 'n1', agent_id: AGENT, org_id: ORG, test_uuid: UUID, test_name: 'Ransomware chain',
      techniques: JSON.stringify(['T1486']), agent_hostname: 'WS-014', category: 'intel-driven',
    });

    testDb.pragma('foreign_keys = OFF');
    testDb.prepare('DELETE FROM agents WHERE id = ?').run(AGENT);
    expect(getLinkedTaskOutcomes(NOTICE)[0].agent_hostname).toBeNull();
  });
});
