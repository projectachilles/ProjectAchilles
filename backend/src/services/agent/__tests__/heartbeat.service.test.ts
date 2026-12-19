import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;

vi.mock('../database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../database.js')>();
  return { ...actual, getDatabase: () => testDb };
});

// Mock the enrollment service — getPendingRotationKey calls decrypt/cancel
vi.mock('../enrollment.service.js', () => ({
  ROTATION_GRACE_PERIOD_SECONDS: 300,
  decryptPendingKey: (encrypted: string) => `decrypted_${encrypted}`,
  cancelPendingKey: (agentId: string) => {
    testDb.prepare(`
      UPDATE agents
      SET pending_api_key_hash = NULL,
          pending_api_key_encrypted = NULL,
          key_rotation_initiated_at = NULL,
          updated_at = ?
      WHERE id = ? AND pending_api_key_hash IS NOT NULL
    `).run(new Date().toISOString(), agentId);
  },
}));

const {
  processHeartbeat,
  isAgentOnline,
  getPendingRotationKey,
  getAgentMetrics,
  listAgents,
  getAgent,
  updateAgent,
  deleteAgent,
  addTag,
  removeTag,
  normalizeTag,
  listTagCounts,
  bulkUpdateTags,
} = await import('../heartbeat.service.js');

describe('heartbeat.service', () => {
  beforeEach(() => {
    testDb = createTestDatabase();
  });

  describe('isAgentOnline', () => {
    it('returns true for recent heartbeat', () => {
      expect(isAgentOnline(new Date().toISOString())).toBe(true);
    });

    it('returns false for old heartbeat', () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      expect(isAgentOnline(fiveMinAgo)).toBe(false);
    });

    it('returns false for null heartbeat', () => {
      expect(isAgentOnline(null)).toBe(false);
    });
  });

  describe('processHeartbeat', () => {
    it('updates agent heartbeat timestamp and data', () => {
      insertTestAgent(testDb);

      const payload = {
        timestamp: new Date().toISOString(),
        status: 'idle' as const,
        current_task: null,
        system: {
          hostname: 'test-host',
          os: 'linux' as const,
          arch: 'amd64' as const,
          uptime_seconds: 3600,
          cpu_percent: 25,
          memory_mb: 512,
          disk_free_mb: 10000,
        },
        agent_version: '1.1.0',
        last_task_completed: null,
      };

      processHeartbeat('agent-001', payload);

      const agent = testDb.prepare('SELECT * FROM agents WHERE id = ?').get('agent-001') as any;
      expect(agent.agent_version).toBe('1.1.0');
      expect(agent.last_heartbeat).toBeDefined();
      const data = JSON.parse(agent.last_heartbeat_data);
      expect(data.system.cpu_percent).toBe(25);
    });
  });

  describe('getAgentMetrics', () => {
    it('returns correct counts', () => {
      insertTestAgent(testDb, { id: 'a1', status: 'active', last_heartbeat: new Date().toISOString() });
      insertTestAgent(testDb, { id: 'a2', status: 'active', last_heartbeat: new Date(Date.now() - 300000).toISOString() }); // offline
      insertTestAgent(testDb, { id: 'a3', status: 'disabled' });

      const metrics = getAgentMetrics();

      expect(metrics.total).toBe(3); // all non-decommissioned
      expect(metrics.online).toBe(1); // only a1
      expect(metrics.offline).toBe(2);
    });

    it('filters by org_id', () => {
      insertTestAgent(testDb, { id: 'a1', org_id: 'org-1' });
      insertTestAgent(testDb, { id: 'a2', org_id: 'org-2' });

      const metrics = getAgentMetrics('org-1');
      expect(metrics.total).toBe(1);
    });

    it('counts pending tasks', () => {
      insertTestAgent(testDb, { id: 'a1' });

      // Insert a pending task directly
      testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl)
        VALUES ('t1', 'a1', 'org-001', 'execute_test', 'pending', '{}', 'user', 604800)
      `).run();

      const metrics = getAgentMetrics();
      expect(metrics.pending_tasks).toBe(1);
    });

    it('includes task_activity_24h stats', () => {
      insertTestAgent(testDb, { id: 'a1' });

      const recentTime = new Date(Date.now() - 2 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);

      // Completed within 24h
      testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, completed_at)
        VALUES ('t1', 'a1', 'org-001', 'execute_test', 'completed', '{}', 'user', 604800, ?)
      `).run(recentTime);

      // Failed within 24h
      testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, completed_at)
        VALUES ('t2', 'a1', 'org-001', 'execute_test', 'failed', '{}', 'user', 604800, ?)
      `).run(recentTime);

      // Completed outside 24h — should not count
      testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, completed_at)
        VALUES ('t3', 'a1', 'org-001', 'execute_test', 'completed', '{}', 'user', 604800, ?)
      `).run(oldTime);

      // In-progress task (executing)
      testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl)
        VALUES ('t4', 'a1', 'org-001', 'execute_test', 'executing', '{}', 'user', 604800)
      `).run();

      const metrics = getAgentMetrics();
      expect(metrics.task_activity_24h.completed).toBe(1);
      expect(metrics.task_activity_24h.failed).toBe(1);
      expect(metrics.task_activity_24h.total).toBe(2);
      expect(metrics.task_activity_24h.success_rate).toBe(50);
      expect(metrics.task_activity_24h.in_progress).toBe(1);
    });

    it('counts 7-day test outcomes by result, and other tasks separately', () => {
      insertTestAgent(testDb, { id: 'a1' });
      const recent = new Date(Date.now() - 3 * 86400 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      const old = new Date(Date.now() - 9 * 86400 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      const ins = testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, completed_at, result)
        VALUES (?, 'a1', 'org-001', ?, ?, '{}', 'user', 604800, ?, ?)
      `);
      const res = (exit_code: number, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ exit_code, stdout: '', stderr: '', execution_duration_ms: 1, ...extra });
      ins.run('p1', 'execute_test', 'completed', recent, res(126));
      ins.run('p2', 'execute_test', 'failed', recent, res(-1, { edr_terminated: { vendors: ['defender'], alert_ids: ['x'] } }));
      ins.run('u1', 'execute_test', 'completed', recent, res(101));
      ins.run('n1', 'execute_test', 'completed', recent, res(260));
      ins.run('f1', 'execute_test', 'failed', recent, res(-1));
      ins.run('e1', 'execute_test', 'completed', recent, res(999));
      ins.run('i1', 'execute_test', 'completed', recent, res(259));
      ins.run('c1', 'execute_command', 'completed', recent, res(0));
      ins.run('c2', 'execute_command', 'completed', recent, res(255));
      ins.run('c3', 'update_agent', 'failed', recent, res(1));
      ins.run('old', 'execute_test', 'completed', old, res(101)); // outside 7 days
      // Cyber-hygiene bundles count in the same two buckets, and again as their own subset.
      const hygiene = (exit_code: number) => res(exit_code, { bundle_results: { bundle_category: 'cyber-hygiene', controls: [] } });
      ins.run('h1', 'execute_test', 'completed', recent, hygiene(126));
      ins.run('h2', 'execute_test', 'completed', recent, hygiene(101));
      ins.run('h3', 'execute_test', 'completed', recent, hygiene(101));
      ins.run('h4', 'execute_test', 'completed', recent, hygiene(999)); // reported neither: no subset

      const { task_outcomes_7d: o } = getAgentMetrics();
      expect(o.tests).toEqual({
        protected: 3, edr_stopped: 1, unprotected: 3, hygiene_protected: 1, hygiene_unprotected: 2,
        not_run: 1, run_failed: 1, test_error: 2, inconclusive: 1,
      });
      expect(o.other).toEqual({ total: 3, failed: 2 });
      // The breakdown lists them under their own keys and words, never with an attack test's exit 101.
      const row = (key: string) => o.breakdown.find((r) => r.key === key);
      expect(row('hygiene:101')).toMatchObject({ outcome: 'unprotected', code: 101, name: 'Not compliant', count: 2 });
      expect(row('hygiene:126')).toMatchObject({ outcome: 'protected', code: 126, name: 'Compliant', count: 1 });
      expect(row('exit:101')).toMatchObject({ outcome: 'unprotected', name: 'Ran unblocked', count: 1 });
    });

    it('counts outcomes the same with huge stdout/stderr, and ignores a malformed result', () => {
      insertTestAgent(testDb, { id: 'a1' });
      const recent = new Date(Date.now() - 3 * 86400 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      const ins = testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, completed_at, result)
        VALUES (?, 'a1', 'org-001', ?, ?, '{}', 'user', 604800, ?, ?)
      `);
      const big = 'x'.repeat(100_000);
      const res = (exit_code: number, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ exit_code, stdout: big, stderr: big, execution_duration_ms: 1, ...extra });
      ins.run('p1', 'execute_test', 'completed', recent, res(126));
      ins.run('u1', 'execute_test', 'completed', recent, res(101));
      ins.run('p2', 'execute_test', 'failed', recent, res(-1, { edr_terminated: { vendors: ['defender'], alert_ids: ['x'] } }));
      ins.run('c1', 'execute_command', 'completed', recent, res(255));
      ins.run('bad', 'execute_test', 'completed', recent, '{not json');

      const { task_outcomes_7d: o } = getAgentMetrics();
      expect(o.tests).toMatchObject({ protected: 2, edr_stopped: 1, unprotected: 1 });
      expect(o.breakdown.map((r) => r.key).sort()).toEqual(['edr-stopped', 'exit:101', 'exit:126']);
      // the malformed test row has no verdict and counts as an "other" task (not failed); only the exit-255 command failed
      expect(o.other).toEqual({ total: 2, failed: 1 });
    });

    it('breaks 7-day outcomes down by exit code / failure reason', () => {
      insertTestAgent(testDb, { id: 'a1' });
      const fmt = (ms: number) => new Date(Date.now() - ms).toISOString().replace('T', ' ').slice(0, 19);
      const recent = fmt(3 * 86400 * 1000);
      const old = fmt(8 * 86400 * 1000);
      const ins = testDb.prepare(`
        INSERT INTO tasks (id, agent_id, org_id, type, status, payload, created_by, ttl, completed_at, result)
        VALUES (?, 'a1', 'org-001', ?, ?, '{}', 'user', 604800, ?, ?)
      `);
      const res = (exit_code: number, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ exit_code, stdout: '', stderr: '', execution_duration_ms: 1, ...extra });
      const err = (error: string) => JSON.stringify({ exit_code: -1, stdout: '', stderr: '', execution_duration_ms: 1, error });
      ins.run('p1', 'execute_test', 'completed', recent, res(126));
      ins.run('p2', 'execute_test', 'completed', recent, res(126));
      ins.run('n1', 'execute_test', 'completed', recent, res(260));
      ins.run('f1', 'execute_test', 'failed', recent, err('Agent went offline during execution'));
      ins.run('f2', 'execute_test', 'failed', recent, err('Agent went offline during execution'));
      ins.run('f3', 'execute_test', 'failed', recent, err('Task exceeded execution timeout'));
      ins.run('b1', 'execute_test', 'completed', recent, res(0, {
        bundle_results: {
          bundle_id: 'b', bundle_name: 'B', bundle_category: 'intel-driven',
          controls: [
            { control_id: 'S1', exit_code: 101, validator: 'v' },
            { control_id: 'S2', exit_code: 126, validator: 'v' },
          ],
        },
      }));
      ins.run('c1', 'execute_command', 'completed', recent, res(0));
      ins.run('old', 'execute_test', 'completed', old, res(126));

      const { task_outcomes_7d: o } = getAgentMetrics();
      const rows = o.breakdown.map((r) => [r.key, r.outcome, r.count]);
      expect(rows).toEqual([
        ['exit:126', 'protected', 2],
        ['failed:offline', 'run-failed', 2],
        ['exit:260', 'not-run', 1],
        ['failed:timeout', 'run-failed', 1],
        ['stage:126', 'protected', 1],
      ]);
      expect(o.breakdown[0]).toMatchObject({ code: 126 });
      expect(o.breakdown[1]).toMatchObject({ code: null, name: 'Agent offline' });

      const sum = (outcome: string) => o.breakdown.filter((r) => r.outcome === outcome).reduce((a, r) => a + r.count, 0);
      expect(sum('protected')).toBe(o.tests.protected);
      expect(sum('unprotected')).toBe(o.tests.unprotected);
      expect(sum('not-run')).toBe(o.tests.not_run);
      expect(sum('run-failed')).toBe(o.tests.run_failed);
      expect(sum('test-error')).toBe(o.tests.test_error);
      expect(sum('inconclusive')).toBe(o.tests.inconclusive);
    });

    it('includes by_version distribution', () => {
      insertTestAgent(testDb, { id: 'a1', agent_version: '1.0.0' });
      insertTestAgent(testDb, { id: 'a2', agent_version: '1.0.0' });
      insertTestAgent(testDb, { id: 'a3', agent_version: '1.1.0' });
      insertTestAgent(testDb, { id: 'a4', agent_version: '1.1.0', status: 'decommissioned' });

      const metrics = getAgentMetrics();
      expect(metrics.by_version).toEqual({ '1.0.0': 2, '1.1.0': 1 });
    });
  });

  describe('listAgents', () => {
    it('returns agents with summary info', () => {
      insertTestAgent(testDb, { id: 'a1', hostname: 'server-1' });
      insertTestAgent(testDb, { id: 'a2', hostname: 'server-2' });

      const result = listAgents({});

      expect(result.total).toBe(2);
      expect(result.agents).toHaveLength(2);
      expect(result.agents[0]).toHaveProperty('runtime_status');
      expect(result.agents[0]).toHaveProperty('is_online');
    });

    it('filters by status', () => {
      insertTestAgent(testDb, { id: 'a1', status: 'active' });
      insertTestAgent(testDb, { id: 'a2', status: 'disabled' });

      const result = listAgents({ status: 'disabled' });
      expect(result.total).toBe(1);
      expect(result.agents[0].id).toBe('a2');
    });

    it('filters by OS', () => {
      insertTestAgent(testDb, { id: 'a1', os: 'linux' });
      insertTestAgent(testDb, { id: 'a2', os: 'windows' });

      const result = listAgents({ os: 'linux' });
      expect(result.total).toBe(1);
    });

    it('filters by hostname substring', () => {
      insertTestAgent(testDb, { id: 'a1', hostname: 'web-server-01' });
      insertTestAgent(testDb, { id: 'a2', hostname: 'db-server-01' });

      const result = listAgents({ hostname: 'web' });
      expect(result.total).toBe(1);
      expect(result.agents[0].hostname).toBe('web-server-01');
    });

    it('filters by exact tag, not prefix or wildcard', () => {
      insertTestAgent(testDb, { id: 'a1', tags: '["s1"]' });
      insertTestAgent(testDb, { id: 'a2', tags: '["s1-pilot"]' });
      insertTestAgent(testDb, { id: 'a3', tags: '["finance","s1"]' });
      insertTestAgent(testDb, { id: 'a4', tags: '["cs-falcon"]' });

      const result = listAgents({ tag: 's1' });
      expect(result.agents.map((x) => x.id).sort()).toEqual(['a1', 'a3']);
      expect((listAgents({ tag: 'cs_falcon' })).total).toBe(0);
    });

    it('supports pagination', () => {
      insertTestAgent(testDb, { id: 'a1' });
      insertTestAgent(testDb, { id: 'a2' });
      insertTestAgent(testDb, { id: 'a3' });

      const page1 = listAgents({ limit: 2, offset: 0 });
      expect(page1.agents).toHaveLength(2);
      expect(page1.total).toBe(3);

      const page2 = listAgents({ limit: 2, offset: 2 });
      expect(page2.agents).toHaveLength(1);
    });

    it('excludes decommissioned agents by default', () => {
      insertTestAgent(testDb, { id: 'a1', status: 'active' });
      insertTestAgent(testDb, { id: 'a2', status: 'decommissioned' });

      const result = listAgents({});
      expect(result.total).toBe(1);
    });
  });

  describe('getAgent', () => {
    it('returns full agent details', () => {
      insertTestAgent(testDb, { id: 'a1', hostname: 'my-host', tags: '["tag1","tag2"]' });

      const agent = getAgent('a1');

      expect(agent).not.toBeNull();
      expect(agent!.hostname).toBe('my-host');
      expect(agent!.tags).toEqual(['tag1', 'tag2']);
    });

    it('returns null for nonexistent agent', () => {
      expect(getAgent('nonexistent')).toBeNull();
    });
  });

  describe('updateAgent', () => {
    it('updates agent status', () => {
      insertTestAgent(testDb, { id: 'a1', status: 'active' });

      updateAgent('a1', { status: 'disabled' });

      const agent = getAgent('a1');
      expect(agent!.status).toBe('disabled');
    });

    it('updates agent tags', () => {
      insertTestAgent(testDb, { id: 'a1' });

      updateAgent('a1', { tags: ['new-tag'] });

      const agent = getAgent('a1');
      expect(agent!.tags).toEqual(['new-tag']);
    });
  });

  describe('deleteAgent', () => {
    it('soft-deletes by setting status to decommissioned', () => {
      insertTestAgent(testDb, { id: 'a1', status: 'active' });

      deleteAgent('a1');

      const agent = getAgent('a1');
      expect(agent!.status).toBe('decommissioned');
    });
  });

  describe('addTag / removeTag', () => {
    it('adds a tag to an agent', () => {
      insertTestAgent(testDb, { id: 'a1', tags: '["existing"]' });

      const tags = addTag('a1', 'new-tag');

      expect(tags).toEqual(['existing', 'new-tag']);
    });

    it('does not duplicate existing tags', () => {
      insertTestAgent(testDb, { id: 'a1', tags: '["tag1"]' });

      const tags = addTag('a1', 'tag1');
      expect(tags).toEqual(['tag1']);
    });

    it('removes a tag from an agent', () => {
      insertTestAgent(testDb, { id: 'a1', tags: '["keep","remove"]' });

      const tags = removeTag('a1', 'remove');
      expect(tags).toEqual(['keep']);
    });

    it('throws for nonexistent agent', () => {
      expect(() => addTag('nonexistent', 'tag')).toThrow('not found');
    });
  });

  describe('getPendingRotationKey', () => {
    it('returns decrypted key when pending and within grace period', () => {
      const recentTime = new Date().toISOString().replace('T', ' ').slice(0, 19);
      insertTestAgent(testDb, { id: 'a1' });
      testDb.prepare(`
        UPDATE agents SET pending_api_key_encrypted = 'test_enc', key_rotation_initiated_at = ? WHERE id = ?
      `).run(recentTime, 'a1');

      const key = getPendingRotationKey('a1');
      expect(key).toBe('decrypted_test_enc');
    });

    it('returns null when no pending rotation', () => {
      insertTestAgent(testDb, { id: 'a1' });

      const key = getPendingRotationKey('a1');
      expect(key).toBeNull();
    });

    it('cancels the rotation and returns null when the grace period expired', () => {
      // Reaching this branch means the agent is only now heartbeating, i.e. it
      // was offline for the whole window and never received the pending key.
      const expiredTime = new Date(Date.now() - 6 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      insertTestAgent(testDb, { id: 'a1' });
      const originalHash = (testDb.prepare('SELECT api_key_hash FROM agents WHERE id = ?').get('a1') as any).api_key_hash;
      testDb.prepare(`
        UPDATE agents SET pending_api_key_hash = 'hash', pending_api_key_encrypted = 'enc', key_rotation_initiated_at = ? WHERE id = ?
      `).run(expiredTime, 'a1');

      const key = getPendingRotationKey('a1');
      expect(key).toBeNull();

      // Rotation abandoned — pending cleared, and crucially the agent's own
      // key is untouched. Promoting here used to make the undelivered key
      // primary and lock the agent out permanently.
      const row = testDb.prepare('SELECT api_key_hash, pending_api_key_hash, key_rotation_initiated_at FROM agents WHERE id = ?').get('a1') as any;
      expect(row.pending_api_key_hash).toBeNull();
      expect(row.key_rotation_initiated_at).toBeNull();
      expect(row.api_key_hash).toBe(originalHash);
    });

    it('returns null for nonexistent agent', () => {
      const key = getPendingRotationKey('nonexistent');
      expect(key).toBeNull();
    });
  });

  describe('rotation_pending in agent queries', () => {
    it('listAgents includes rotation_pending: true when rotation is active', () => {
      const recentTime = new Date().toISOString().replace('T', ' ').slice(0, 19);
      insertTestAgent(testDb, { id: 'a1' });
      testDb.prepare(`
        UPDATE agents SET key_rotation_initiated_at = ? WHERE id = ?
      `).run(recentTime, 'a1');

      const result = listAgents({});
      expect(result.agents[0].rotation_pending).toBe(true);
    });

    it('listAgents includes rotation_pending: false when no rotation', () => {
      insertTestAgent(testDb, { id: 'a1' });

      const result = listAgents({});
      expect(result.agents[0].rotation_pending).toBe(false);
    });

    it('getAgent includes rotation_pending field', () => {
      const recentTime = new Date().toISOString().replace('T', ' ').slice(0, 19);
      insertTestAgent(testDb, { id: 'a1' });
      testDb.prepare(`
        UPDATE agents SET key_rotation_initiated_at = ? WHERE id = ?
      `).run(recentTime, 'a1');

      const agent = getAgent('a1');
      expect(agent!.rotation_pending).toBe(true);
    });
  });

  describe('tag management', () => {
    it('normalizes tags: trimmed, lowercased, limited characters and length', () => {
      expect(normalizeTag('  CS-Falcon ')).toBe('cs-falcon');
      expect(normalizeTag('site:nyc_01.a')).toBe('site:nyc_01.a');
      expect(normalizeTag('')).toBeNull();
      expect(normalizeTag('has space')).toBeNull();
      expect(normalizeTag('-leading')).toBeNull();
      expect(normalizeTag('x'.repeat(33))).toBeNull();
    });

    it('counts tags across the whole fleet, per org, without retired agents', () => {
      insertTestAgent(testDb, { id: 'a1', org_id: 'org-1', tags: '["cs-falcon","finance"]' });
      insertTestAgent(testDb, { id: 'a2', org_id: 'org-1', tags: '["cs-falcon"]' });
      insertTestAgent(testDb, { id: 'a3', org_id: 'org-2', tags: '["cs-falcon"]' });
      insertTestAgent(testDb, { id: 'a4', org_id: 'org-1', tags: '["finance"]', status: 'decommissioned' });

      expect(listTagCounts('org-1')).toEqual([
        { tag: 'cs-falcon', count: 2 },
        { tag: 'finance', count: 1 },
      ]);
      expect(listTagCounts()).toEqual([
        { tag: 'cs-falcon', count: 3 },
        { tag: 'finance', count: 1 },
      ]);
    });

    it('adds and removes tags on many agents in one call, without duplicates', () => {
      insertTestAgent(testDb, { id: 'a1', tags: '["cs-falcon"]' });
      insertTestAgent(testDb, { id: 'a2', tags: '["s1","pilot"]' });

      const updated = bulkUpdateTags(['a1', 'a2'], { add: ['finance', 'cs-falcon'], remove: ['pilot'] });
      expect(updated).toBe(2);
      const tags = (id: string) => JSON.parse((testDb.prepare('SELECT tags FROM agents WHERE id = ?').get(id) as { tags: string }).tags);
      expect(tags('a1')).toEqual(['cs-falcon', 'finance']);
      expect(tags('a2')).toEqual(['s1', 'finance', 'cs-falcon']);
    });

    it('refuses agents outside the caller org and changes nothing', () => {
      insertTestAgent(testDb, { id: 'a1', org_id: 'org-1', tags: '[]' });
      insertTestAgent(testDb, { id: 'a2', org_id: 'org-2', tags: '[]' });
      expect(() => bulkUpdateTags(['a1', 'a2'], { add: ['x'] }, 'org-1')).toThrow();
      expect((testDb.prepare('SELECT tags FROM agents WHERE id = ?').get('a1') as { tags: string }).tags).toBe('[]');
    });

    it('removes a legacy mixed-case tag by its normalized name', () => {
      insertTestAgent(testDb, { id: 'a1', tags: '["Finance","s1"]' });
      bulkUpdateTags(['a1'], { remove: ['finance'] });
      expect(JSON.parse((testDb.prepare('SELECT tags FROM agents WHERE id = ?').get('a1') as { tags: string }).tags)).toEqual(['s1']);
    });
  });
});

