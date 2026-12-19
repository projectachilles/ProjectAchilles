import { getDatabase } from './database.js';
import { AppError } from '../../middleware/error.middleware.js';
import { normalizeTag } from './tagRules.js';

export { normalizeTag };
import { cancelPendingKey, decryptPendingKey, ROTATION_GRACE_PERIOD_SECONDS } from './enrollment.service.js';
import { recordEvent } from './events.service.js';
import { invalidateAgentCache } from './agentAuthCache.js';
import { computeAgentHealthScore, computeAgentHealthScores } from './health.service.js';
import { taskBreakdown, breakdownLabel, outcomeWindowSql, outcomeResultSql, parseOutcomeResult } from '../outcomes/taskOutcome.js';
import type {
  HeartbeatPayload,
  TaskStatus,
  TaskType,
  AgentSummary,
  Agent,
  AgentRuntimeStatus,
  AgentStatus,
  AgentOS,
  AgentArch,
  AgentEventType,
  ListAgentsRequest,
  HeartbeatHistoryPoint,
  FleetHealthMetrics,
  TaskBreakdownRow,
} from '../../types/agent.js';

const HEARTBEAT_TIMEOUT_SECONDS = 180; // 3x the 60s heartbeat interval

// ============================================================================
// HEARTBEAT SAMPLING — record history every 5th heartbeat per agent
// ============================================================================

const heartbeatCounters = new Map<string, number>();

function shouldRecordHistory(agentId: string): boolean {
  const count = (heartbeatCounters.get(agentId) ?? 0) + 1;
  heartbeatCounters.set(agentId, count);
  return count % 5 === 0;
}

/** Reset heartbeat counters (for tests). */
export function resetHeartbeatCounters(): void {
  heartbeatCounters.clear();
}

// ============================================================================
// HEARTBEAT PROCESSING
// ============================================================================

export function processHeartbeat(agentId: string, payload: HeartbeatPayload): void {
  const db = getDatabase();
  const now = new Date().toISOString();

  // Wrap all reads and writes in a single transaction to reduce lock
  // acquisitions from 3-4 per heartbeat to 1.
  db.transaction(() => {
    // Read current state before updating to detect transitions
    const current = db.prepare(
      'SELECT agent_version, last_heartbeat FROM agents WHERE id = ?'
    ).get(agentId) as { agent_version: string; last_heartbeat: string | null } | undefined;

    db.prepare(`
      UPDATE agents
      SET last_heartbeat = ?,
          last_heartbeat_data = ?,
          agent_version = ?,
          updated_at = ?
      WHERE id = ?
    `).run(now, JSON.stringify(payload), payload.agent_version, now, agentId);

    // Detect came_online: agent was offline (gap > 180s or no previous heartbeat)
    if (current) {
      if (!current.last_heartbeat || !isAgentOnline(current.last_heartbeat)) {
        let cameOnlineDetails: Record<string, unknown>;

        if (payload.reconnect_context) {
          // New agent with rich context
          cameOnlineDetails = { ...payload.reconnect_context };
          // Rename 'reason' to 'reconnect_reason' for consistency with event detail naming
          cameOnlineDetails.reconnect_reason = payload.reconnect_context.reason;
          delete cameOnlineDetails.reason;
        } else {
          // Old agent — backward compat
          cameOnlineDetails = {
            reconnect_reason: payload.reconnect_reason ?? 'unknown',
            ...(payload.process_start_time ? { process_start_time: payload.process_start_time } : {}),
          };
        }

        // If reason is service_restart, check went_offline event for probable_cause
        if (cameOnlineDetails.reconnect_reason === 'service_restart') {
          const lastOffline = db.prepare(
            `SELECT details FROM agent_events WHERE agent_id = ? AND event_type = 'went_offline' ORDER BY created_at DESC LIMIT 1`
          ).get(agentId) as { details: string } | undefined;
          if (lastOffline) {
            try {
              const offlineDetails = JSON.parse(lastOffline.details);
              if (offlineDetails.probable_cause) {
                cameOnlineDetails.probable_cause = offlineDetails.probable_cause;
              }
            } catch { /* ignore parse errors */ }
          }
        }

        db.prepare(
          `INSERT INTO agent_events (agent_id, event_type, details) VALUES (?, ?, ?)`
        ).run(agentId, 'came_online' satisfies AgentEventType, JSON.stringify(cameOnlineDetails));
      }

      // Detect version change
      if (current.agent_version !== payload.agent_version) {
        db.prepare(
          `INSERT INTO agent_events (agent_id, event_type, details) VALUES (?, ?, ?)`
        ).run(
          agentId,
          'version_updated' satisfies AgentEventType,
          JSON.stringify({ from: current.agent_version, to: payload.agent_version })
        );
      }
    }

    // Record heartbeat history (sampled: every 5th heartbeat per agent)
    if (shouldRecordHistory(agentId)) {
      db.prepare(`
        INSERT INTO heartbeat_history (agent_id, cpu_percent, memory_mb, disk_free_mb, uptime_seconds, process_cpu_percent, process_memory_mb, total_memory_mb)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        agentId,
        payload.system.cpu_percent ?? null,
        payload.system.memory_mb ?? null,
        payload.system.disk_free_mb ?? null,
        payload.system.uptime_seconds ?? null,
        payload.system.process_cpu_percent ?? null,
        payload.system.process_memory_mb ?? null,
        payload.system.total_memory_mb ?? null
      );
    }
  })();
}

// ============================================================================
// KEY ROTATION — HEARTBEAT DELIVERY
// ============================================================================

/**
 * Check if the agent has a pending rotation key that should be delivered via heartbeat.
 * Returns the plaintext key if within grace period, or null.
 * If the grace period has expired, cancels the rotation and returns null — the
 * agent keeps its existing key and the sweep re-arms once it is reliably online.
 */
export function getPendingRotationKey(agentId: string): string | null {
  const db = getDatabase();
  const row = db.prepare(
    'SELECT pending_api_key_encrypted, key_rotation_initiated_at FROM agents WHERE id = ?'
  ).get(agentId) as { pending_api_key_encrypted: string | null; key_rotation_initiated_at: string | null } | undefined;

  if (!row?.pending_api_key_encrypted || !row.key_rotation_initiated_at) {
    return null;
  }

  // Grace expired without the agent claiming the key — abandon the rotation
  // rather than promoting a key this agent has never held. Reaching here means
  // the agent is only now heartbeating, i.e. it was offline for the whole
  // window, which is exactly the case promotion used to brick.
  const initiatedAt = new Date(row.key_rotation_initiated_at + 'Z').getTime();
  const elapsed = (Date.now() - initiatedAt) / 1000;
  if (elapsed > ROTATION_GRACE_PERIOD_SECONDS) {
    cancelPendingKey(agentId);
    return null;
  }

  try {
    return decryptPendingKey(row.pending_api_key_encrypted);
  } catch {
    return null;
  }
}

// ============================================================================
// ONLINE STATUS
// ============================================================================

export function isAgentOnline(lastHeartbeat: string | null): boolean {
  if (!lastHeartbeat) return false;

  const lastTime = new Date(lastHeartbeat).getTime();
  const now = Date.now();
  const diffSeconds = (now - lastTime) / 1000;

  return diffSeconds < HEARTBEAT_TIMEOUT_SECONDS;
}

function computeRuntimeStatus(
  lastHeartbeat: string | null,
  lastHeartbeatData: string | null,
  status: AgentStatus
): AgentRuntimeStatus {
  if (status !== 'active') return 'offline';
  if (!isAgentOnline(lastHeartbeat)) return 'offline';

  if (lastHeartbeatData) {
    try {
      const data = JSON.parse(lastHeartbeatData) as HeartbeatPayload;
      return data.status;
    } catch {
      return 'idle';
    }
  }

  return 'idle';
}

// ============================================================================
// METRICS
// ============================================================================

interface AgentMetrics {
  total: number;
  online: number;
  offline: number;
  by_os: Record<string, number>;
  by_status: Record<string, number>;
  pending_tasks: number;
  task_activity_24h: {
    completed: number;
    failed: number;
    total: number;
    success_rate: number;
    in_progress: number;
  };
  /** Finished tasks in the last 7 days: test runs by outcome (same rules as the task rows), other tasks by success. */
  task_outcomes_7d: TaskOutcomes7d;
  by_version: Record<string, number>;
}

interface TaskOutcomes7d {
  tests: {
    protected: number;
    /** Subset of protected: runs the EDR stopped by killing the agent. */
    edr_stopped: number;
    unprotected: number;
    /** Subset of protected: cyber-hygiene bundles that reported compliant. */
    hygiene_protected: number;
    /** Subset of unprotected: cyber-hygiene bundles that reported not compliant. */
    hygiene_unprotected: number;
    not_run: number;
    run_failed: number;
    test_error: number;
    inconclusive: number;
  };
  /** Commands, agent updates, uninstalls: failed = status failed or a non-zero exit. */
  other: { total: number; failed: number };
  /** The exit codes / failure reasons behind `tests`, most frequent first. */
  breakdown: TaskBreakdownRow[];
}

function taskOutcomes7d(db: ReturnType<typeof getDatabase>, taskOrgCondition: string, orgParams: string[]): TaskOutcomes7d {
  const rows = db.prepare(
    `SELECT type, status, ${outcomeResultSql()} AS result FROM tasks WHERE ${outcomeWindowSql()}${taskOrgCondition}`
  ).all(...orgParams) as { type: TaskType; status: TaskStatus; result: string | null }[];

  const tests = { protected: 0, edr_stopped: 0, unprotected: 0, hygiene_protected: 0, hygiene_unprotected: 0, not_run: 0, run_failed: 0, test_error: 0, inconclusive: 0 };
  const other = { total: 0, failed: 0 };
  const key = { protected: 'protected', unprotected: 'unprotected', 'not-run': 'not_run', 'run-failed': 'run_failed', 'test-error': 'test_error', inconclusive: 'inconclusive' } as const;
  const counts = new Map<string, TaskBreakdownRow>();
  for (const row of rows) {
    const result = parseOutcomeResult(row.result);
    const bd = taskBreakdown({ type: row.type, status: row.status, result });
    if (bd) {
      const kind = bd.outcome;
      tests[key[kind]] += 1;
      const existing = counts.get(bd.key);
      if (existing) existing.count += 1;
      else counts.set(bd.key, { key: bd.key, outcome: kind, ...breakdownLabel(bd.key), count: 1 });
      if (kind === 'protected' && result?.edr_terminated) tests.edr_stopped += 1;
      if (bd.key.startsWith('hygiene:')) tests[kind === 'protected' ? 'hygiene_protected' : 'hygiene_unprotected'] += 1;
    } else {
      other.total += 1;
      if (row.status === 'failed' || (result != null && result.exit_code !== 0)) other.failed += 1;
    }
  }
  const breakdown = [...counts.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return { tests, other, breakdown };
}

export function getAgentMetrics(orgId?: string): AgentMetrics {
  const db = getDatabase();

  const cutoff = new Date(Date.now() - HEARTBEAT_TIMEOUT_SECONDS * 1000).toISOString();

  // Base condition
  const orgCondition = orgId ? ' AND org_id = ?' : '';
  const orgParams = orgId ? [orgId] : [];

  // Total agents (excluding decommissioned)
  const totalRow = db.prepare(
    `SELECT COUNT(*) as count FROM agents WHERE status NOT IN ('decommissioned', 'uninstalled')${orgCondition}`
  ).get(...orgParams) as { count: number };

  // Online agents
  const onlineRow = db.prepare(
    `SELECT COUNT(*) as count FROM agents WHERE status = 'active' AND last_heartbeat > ?${orgCondition}`
  ).get(cutoff, ...orgParams) as { count: number };

  // By OS
  const osRows = db.prepare(
    `SELECT os, COUNT(*) as count FROM agents WHERE status NOT IN ('decommissioned', 'uninstalled')${orgCondition} GROUP BY os`
  ).all(...orgParams) as { os: string; count: number }[];

  const by_os: Record<string, number> = {};
  for (const row of osRows) {
    by_os[row.os] = row.count;
  }

  // By status
  const statusRows = db.prepare(
    `SELECT status, COUNT(*) as count FROM agents${orgCondition ? ' WHERE 1=1' + orgCondition : ''} GROUP BY status`
  ).all(...orgParams) as { status: string; count: number }[];

  const by_status: Record<string, number> = {};
  for (const row of statusRows) {
    by_status[row.status] = row.count;
  }

  // Pending tasks
  const pendingRow = db.prepare(
    `SELECT COUNT(*) as count FROM tasks WHERE status = 'pending'${orgCondition.replace('org_id', 'tasks.org_id')}`
  ).get(...orgParams) as { count: number };

  // Task activity — last 24 hours
  const taskOrgCondition = orgCondition.replace('org_id', 'tasks.org_id');

  const completedRow = db.prepare(
    `SELECT COUNT(*) as count FROM tasks WHERE status = 'completed' AND completed_at > datetime('now', '-24 hours')${taskOrgCondition}`
  ).get(...orgParams) as { count: number };

  const failedRow = db.prepare(
    `SELECT COUNT(*) as count FROM tasks WHERE status = 'failed' AND completed_at > datetime('now', '-24 hours')${taskOrgCondition}`
  ).get(...orgParams) as { count: number };

  const inProgressRow = db.prepare(
    `SELECT COUNT(*) as count FROM tasks WHERE status IN ('assigned', 'downloading', 'executing')${taskOrgCondition}`
  ).get(...orgParams) as { count: number };

  const finished24h = completedRow.count + failedRow.count;
  const successRate = finished24h > 0 ? Math.round((completedRow.count / finished24h) * 100) : 0;

  // Agent version distribution (non-decommissioned)
  const versionRows = db.prepare(
    `SELECT agent_version, COUNT(*) as count FROM agents WHERE status NOT IN ('decommissioned', 'uninstalled')${orgCondition} GROUP BY agent_version`
  ).all(...orgParams) as { agent_version: string; count: number }[];

  const by_version: Record<string, number> = {};
  for (const row of versionRows) {
    by_version[row.agent_version] = row.count;
  }

  return {
    total: totalRow.count,
    online: onlineRow.count,
    offline: totalRow.count - onlineRow.count,
    by_os,
    by_status,
    pending_tasks: pendingRow.count,
    task_activity_24h: {
      completed: completedRow.count,
      failed: failedRow.count,
      total: finished24h,
      success_rate: successRate,
      in_progress: inProgressRow.count,
    },
    task_outcomes_7d: taskOutcomes7d(db, taskOrgCondition, orgParams),
    by_version,
  };
}

// ============================================================================
// AGENT LISTING
// ============================================================================

interface ListAgentsResult {
  agents: AgentSummary[];
  total: number;
}

export function listAgents(filters: ListAgentsRequest): ListAgentsResult {
  const db = getDatabase();

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters.org_id) {
    conditions.push('org_id = ?');
    params.push(filters.org_id);
  }

  if (filters.status) {
    conditions.push('status = ?');
    params.push(filters.status);
  } else {
    // By default, exclude decommissioned/uninstalled agents (matches getAgentMetrics behavior)
    conditions.push("status NOT IN ('decommissioned', 'uninstalled')");
  }

  if (filters.os) {
    conditions.push('os = ?');
    params.push(filters.os);
  }

  if (filters.hostname) {
    conditions.push('hostname LIKE ?');
    params.push(`%${filters.hostname}%`);
  }

  if (filters.tag) {
    // Exact match, like the tag counts: LIKE matched prefixes ("s1" found "s1-pilot") and `_` wildcards.
    conditions.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)');
    params.push(filters.tag);
  }

  if (filters.online_only) {
    const cutoff = new Date(Date.now() - HEARTBEAT_TIMEOUT_SECONDS * 1000).toISOString();
    conditions.push("status = 'active' AND last_heartbeat > ?");
    params.push(cutoff);
  }

  if (filters.stale_only) {
    conditions.push(`status = 'active' AND last_heartbeat IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM tasks t WHERE t.agent_id = agents.id AND t.status = 'completed' AND t.completed_at > datetime('now', '-7 days')
    )`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters.limit ?? 50;
  const offset = filters.offset ?? 0;

  // Get total count
  const countRow = db.prepare(
    `SELECT COUNT(*) as count FROM agents ${whereClause}`
  ).get(...params) as { count: number };

  // Get agents
  const rows = db.prepare(
    `SELECT id, hostname, os, arch, agent_version, status, last_heartbeat, last_heartbeat_data, tags, key_rotation_initiated_at
     FROM agents ${whereClause}
     ORDER BY last_heartbeat DESC NULLS LAST
     LIMIT ? OFFSET ?`
  ).all(...params, limit, offset) as {
    id: string;
    hostname: string;
    os: AgentOS;
    arch: AgentArch;
    agent_version: string;
    status: AgentStatus;
    last_heartbeat: string | null;
    last_heartbeat_data: string | null;
    tags: string;
    key_rotation_initiated_at: string | null;
  }[];

  // Compute stale set and health scores for enrichment
  const staleIds = getStaleAgentIds(filters.org_id);
  const agentIds = rows.map(r => r.id);
  const healthScores = computeAgentHealthScores(agentIds);

  const agents: AgentSummary[] = rows.map((row) => ({
    id: row.id,
    hostname: row.hostname,
    os: row.os,
    arch: row.arch,
    agent_version: row.agent_version,
    status: row.status,
    runtime_status: computeRuntimeStatus(row.last_heartbeat, row.last_heartbeat_data, row.status),
    last_heartbeat: row.last_heartbeat ?? '',
    tags: parseTags(row.tags),
    is_online: isAgentOnline(row.last_heartbeat),
    is_stale: staleIds.has(row.id),
    rotation_pending: row.key_rotation_initiated_at != null,
    health_score: healthScores.get(row.id) ?? 0,
  }));

  return { agents, total: countRow.count };
}

// ============================================================================
// SINGLE AGENT
// ============================================================================

export function getAgent(agentId: string): Agent | null {
  const db = getDatabase();

  const row = db.prepare(
    `SELECT * FROM agents WHERE id = ?`
  ).get(agentId) as Record<string, unknown> | undefined;

  if (!row) return null;

  return {
    id: row.id as string,
    org_id: row.org_id as string,
    hostname: row.hostname as string,
    os: row.os as AgentOS,
    arch: row.arch as AgentArch,
    agent_version: row.agent_version as string,
    status: row.status as AgentStatus,
    last_heartbeat: (row.last_heartbeat as string) ?? '',
    last_heartbeat_data: row.last_heartbeat_data
      ? (JSON.parse(row.last_heartbeat_data as string) as HeartbeatPayload)
      : null,
    enrolled_at: row.enrolled_at as string,
    enrolled_by: row.enrolled_by as string,
    tags: parseTags(row.tags as string),
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    rotation_pending: (row.key_rotation_initiated_at as string | null) != null,
    health_score: computeAgentHealthScore(agentId),
  };
}

// ============================================================================
// UPDATE / DELETE
// ============================================================================

export function updateAgent(
  agentId: string,
  updates: { status?: AgentStatus; tags?: string[] }
): void {
  const db = getDatabase();
  const now = new Date().toISOString();

  // Read current status for change detection
  let previousStatus: string | undefined;
  if (updates.status !== undefined) {
    const current = db.prepare('SELECT status FROM agents WHERE id = ?').get(agentId) as { status: string } | undefined;
    previousStatus = current?.status;
  }

  const fields: string[] = ['updated_at = ?'];
  const params: (string)[] = [now];

  if (updates.status !== undefined) {
    fields.push('status = ?');
    params.push(updates.status);
  }

  if (updates.tags !== undefined) {
    fields.push('tags = ?');
    params.push(JSON.stringify(updates.tags));
  }

  params.push(agentId);

  db.prepare(
    `UPDATE agents SET ${fields.join(', ')} WHERE id = ?`
  ).run(...params);

  // Record status change event
  if (updates.status !== undefined && previousStatus !== undefined && updates.status !== previousStatus) {
    recordEvent(agentId, 'status_changed', { from: previousStatus, to: updates.status });
  }

  // Invalidate auth cache so status/tag changes propagate immediately
  invalidateAgentCache(agentId);
}

export function deleteAgent(agentId: string): void {
  const db = getDatabase();
  const now = new Date().toISOString();

  db.prepare(
    `UPDATE agents SET status = 'decommissioned', updated_at = ? WHERE id = ?`
  ).run(now, agentId);

  recordEvent(agentId, 'decommissioned');
  invalidateAgentCache(agentId);
}

// ============================================================================
// TAGS
// ============================================================================

export function addTag(agentId: string, tag: string): string[] {
  const db = getDatabase();
  const now = new Date().toISOString();

  const row = db.prepare(`SELECT tags FROM agents WHERE id = ?`).get(agentId) as
    | { tags: string }
    | undefined;

  if (!row) throw new Error(`Agent ${agentId} not found`);

  const tags = parseTags(row.tags);
  if (!tags.includes(tag)) {
    tags.push(tag);
  }

  db.prepare(`UPDATE agents SET tags = ?, updated_at = ? WHERE id = ?`).run(
    JSON.stringify(tags),
    now,
    agentId
  );

  return tags;
}

export function removeTag(agentId: string, tag: string): string[] {
  const db = getDatabase();
  const now = new Date().toISOString();

  const row = db.prepare(`SELECT tags FROM agents WHERE id = ?`).get(agentId) as
    | { tags: string }
    | undefined;

  if (!row) throw new Error(`Agent ${agentId} not found`);

  const tags = parseTags(row.tags).filter((t) => t !== tag);

  db.prepare(`UPDATE agents SET tags = ?, updated_at = ? WHERE id = ?`).run(
    JSON.stringify(tags),
    now,
    agentId
  );

  return tags;
}

/** Every tag in use with its agent count (fleet-wide, or one org), most used first. Retired agents excluded. */
export function listTagCounts(orgId?: string): { tag: string; count: number }[] {
  const rows = getDatabase().prepare(`
    SELECT j.value AS tag, COUNT(*) AS count
    FROM agents a, json_each(a.tags) j
    WHERE a.status NOT IN ('decommissioned', 'uninstalled')${orgId ? ' AND a.org_id = ?' : ''}
    GROUP BY j.value
    ORDER BY count DESC, tag ASC
  `).all(...(orgId ? [orgId] : [])) as { tag: string; count: number }[];
  return rows;
}

/**
 * Add and/or remove tags on many agents in one transaction. Additions must be
 * normalized already; a removal also drops a legacy tag that normalizes to it
 * ("Finance" for "finance"). With an orgId, every agent must belong to it, or
 * nothing changes. Returns the number of agents updated.
 */
export function bulkUpdateTags(
  agentIds: string[],
  change: { add?: string[]; remove?: string[] },
  orgId?: string,
): number {
  const db = getDatabase();
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return 0;
  const add = [...new Set(change.add ?? [])];
  const remove = new Set(change.remove ?? []);

  const rows = db.prepare(
    `SELECT id, org_id, tags FROM agents WHERE id IN (${ids.map(() => '?').join(', ')})`,
  ).all(...ids) as { id: string; org_id: string; tags: string }[];
  if (rows.length !== ids.length) throw new AppError('Agent not found', 404);
  if (orgId && rows.some((r) => r.org_id !== orgId)) throw new AppError('Agent not found', 404);

  const now = new Date().toISOString();
  const update = db.prepare('UPDATE agents SET tags = ?, updated_at = ? WHERE id = ?');
  db.transaction(() => {
    for (const row of rows) {
      const kept = parseTags(row.tags).filter((t) => !remove.has(t) && !remove.has(normalizeTag(t) ?? t));
      for (const tag of add) if (!kept.includes(tag)) kept.push(tag);
      update.run(JSON.stringify(kept), now, row.id);
    }
  })();
  return rows.length;
}

// ============================================================================
// HELPERS
// ============================================================================

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// ============================================================================
// HEARTBEAT HISTORY
// ============================================================================

/**
 * Record a heartbeat data point in the append-only history table.
 */
export function recordHeartbeatHistory(agentId: string, payload: HeartbeatPayload): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO heartbeat_history (agent_id, cpu_percent, memory_mb, disk_free_mb, uptime_seconds, process_cpu_percent, process_memory_mb, total_memory_mb)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    agentId,
    payload.system.cpu_percent ?? null,
    payload.system.memory_mb ?? null,
    payload.system.disk_free_mb ?? null,
    payload.system.uptime_seconds ?? null,
    payload.system.process_cpu_percent ?? null,
    payload.system.process_memory_mb ?? null,
    payload.system.total_memory_mb ?? null
  );
}

/**
 * Get heartbeat history for an agent over N days.
 */
export function getHeartbeatHistory(agentId: string, days: number = 7): HeartbeatHistoryPoint[] {
  const db = getDatabase();
  const rows = db.prepare(`
    SELECT timestamp, cpu_percent, memory_mb, disk_free_mb, uptime_seconds, process_cpu_percent, process_memory_mb
    FROM heartbeat_history
    WHERE agent_id = ? AND timestamp > datetime('now', ?)
    ORDER BY timestamp ASC
  `).all(agentId, `-${days} days`) as HeartbeatHistoryPoint[];

  return rows;
}

/**
 * Hourly heartbeat counts for the whole fleet in one query, shaped for the
 * agent-list sparklines: `hours` buckets per agent, last index = current
 * hour. Aggregating in SQL keeps the payload at ~`hours` integers per agent
 * instead of one row per heartbeat (~1,440/agent/day at 60s cadence).
 * Agents with no heartbeats in the window are simply absent from the map.
 */
export function getBulkHeartbeatBuckets(hours: number = 24, orgId?: string): Record<string, number[]> {
  const db = getDatabase();

  const params: (string | number)[] = [`-${hours} hours`];
  let orgFilter = '';
  if (orgId) {
    orgFilter = 'AND agent_id IN (SELECT id FROM agents WHERE org_id = ?)';
    params.push(orgId);
  }

  const rows = db.prepare(`
    SELECT agent_id,
           CAST((julianday('now') - julianday(timestamp)) * 24 AS INTEGER) AS age_hours,
           COUNT(*) AS n
    FROM heartbeat_history
    WHERE timestamp > datetime('now', ?)
      ${orgFilter}
    GROUP BY agent_id, age_hours
  `).all(...params) as { agent_id: string; age_hours: number; n: number }[];

  const buckets: Record<string, number[]> = {};
  for (const row of rows) {
    const arr = buckets[row.agent_id] ?? (buckets[row.agent_id] = new Array(hours).fill(0));
    const idx = hours - 1 - row.age_hours;
    if (idx >= 0 && idx < hours) arr[idx] += row.n;
  }
  return buckets;
}

/**
 * Delete heartbeat history rows older than 30 days.
 * Uses batched deletes (1000 rows per iteration) to avoid holding the
 * write lock for seconds when the table has accumulated many rows.
 * Designed to run hourly as a background job.
 */
export function pruneHeartbeatHistory(): number {
  const db = getDatabase();
  let totalPruned = 0;
  const BATCH_SIZE = 1000;
  while (true) {
    const result = db.prepare(`
      DELETE FROM heartbeat_history WHERE id IN (
        SELECT id FROM heartbeat_history WHERE timestamp < datetime('now', '-30 days') LIMIT ?
      )
    `).run(BATCH_SIZE);
    totalPruned += result.changes;
    if (result.changes < BATCH_SIZE) break;
  }
  if (totalPruned > 0) {
    console.log(`[heartbeat] Pruned ${totalPruned} heartbeat history row(s) older than 30 days`);
  }
  return totalPruned;
}

/**
 * Detect agents that have gone offline (last heartbeat > 180s ago)
 * and record went_offline events if not already recorded recently.
 * Designed to run every 60s as a background job.
 */
export function detectOfflineAgents(): number {
  const db = getDatabase();
  const cutoff = new Date(Date.now() - HEARTBEAT_TIMEOUT_SECONDS * 1000).toISOString();

  // Find agents that are active, were online (have a heartbeat), but now exceed timeout.
  // Use datetime() to normalize timestamp formats (ISO 8601 T-separator vs SQLite space-separator).
  const offlineAgents = db.prepare(`
    SELECT a.id, a.last_heartbeat_data FROM agents a
    WHERE a.status = 'active'
      AND a.last_heartbeat IS NOT NULL
      AND datetime(a.last_heartbeat) < datetime(?)
      AND NOT EXISTS (
        SELECT 1 FROM agent_events e
        WHERE e.agent_id = a.id
          AND e.event_type = 'went_offline'
          AND datetime(e.created_at) > datetime(a.last_heartbeat)
      )
  `).all(cutoff) as { id: string; last_heartbeat_data: string | null }[];

  // Batch all event inserts in a single transaction to reduce lock acquisitions
  if (offlineAgents.length > 0) {
    const stmt = db.prepare(
      `INSERT INTO agent_events (agent_id, event_type, details) VALUES (?, 'went_offline', ?)`
    );
    db.transaction(() => {
      for (const agent of offlineAgents) {
        const details = computeOfflineDetails(agent.last_heartbeat_data);
        stmt.run(agent.id, JSON.stringify(details));
      }
    })();
  }

  return offlineAgents.length;
}

function computeOfflineDetails(lastHeartbeatData: string | null): Record<string, unknown> {
  if (!lastHeartbeatData) return {};

  try {
    const data = JSON.parse(lastHeartbeatData) as HeartbeatPayload;
    const metrics: Record<string, unknown> = {
      last_cpu_percent: data.system.cpu_percent,
      last_memory_mb: data.system.memory_mb,
      last_disk_free_mb: data.system.disk_free_mb,
    };

    if (data.system.total_memory_mb) {
      metrics.last_total_memory_mb = data.system.total_memory_mb;
    }

    if (data.system.disk_free_mb < 100) {
      metrics.probable_cause = 'disk_pressure';
    } else if (data.system.total_memory_mb && data.system.total_memory_mb > 0) {
      const memPct = (data.system.memory_mb / data.system.total_memory_mb) * 100;
      if (memPct > 90) {
        metrics.probable_cause = 'memory_pressure';
      }
    } else if (data.system.cpu_percent > 95) {
      metrics.probable_cause = 'cpu_saturation';
    }

    return metrics;
  } catch {
    return {};
  }
}

// ============================================================================
// FLEET HEALTH METRICS
// ============================================================================

/**
 * Compute fleet-wide health metrics from heartbeat history and task data.
 */
export function getFleetHealthMetrics(orgId?: string): FleetHealthMetrics {
  const db = getDatabase();
  const orgCondition = orgId ? " AND a.org_id = ?" : '';
  const orgParams = orgId ? [orgId] : [];

  // Active agent count
  const agentCountRow = db.prepare(
    `SELECT COUNT(*) as count FROM agents a WHERE a.status = 'active'${orgCondition}`
  ).get(...orgParams) as { count: number };
  const agentCount = agentCountRow.count;

  // Fleet uptime % (30d): ratio of actual heartbeats to expected heartbeats.
  // Each heartbeat is ~60s apart, so expected = agent_count * 30 * 24 * 60.
  let fleetUptime = 0;
  if (agentCount > 0) {
    const hbCountRow = db.prepare(`
      SELECT COUNT(*) as count FROM heartbeat_history h
      INNER JOIN agents a ON h.agent_id = a.id
      WHERE h.timestamp > datetime('now', '-30 days') AND a.status = 'active'${orgCondition}
    `).get(...orgParams) as { count: number };

    const expectedHeartbeats = agentCount * 30 * 24 * 60; // one per minute over 30 days
    fleetUptime = Math.min(100, (hbCountRow.count / expectedHeartbeats) * 100);
  }

  // Task success rate (7d)
  const taskOrgCondition = orgId ? " AND t.org_id = ?" : '';
  const completedRow = db.prepare(
    `SELECT COUNT(*) as count FROM tasks t WHERE t.status = 'completed' AND t.completed_at > datetime('now', '-7 days')${taskOrgCondition}`
  ).get(...orgParams) as { count: number };

  // A run the EDR stopped by killing the agent is the EDR working, not the
  // agent failing: it counts as finished (result.edr_terminated, see taskOutcome).
  const failedRow = db.prepare(
    `SELECT COUNT(*) as count FROM tasks t WHERE t.status = 'failed' AND t.completed_at > datetime('now', '-7 days')${taskOrgCondition}
       AND json_extract(t.result, '$.edr_terminated') IS NULL`
  ).get(...orgParams) as { count: number };
  const edrStoppedRow = db.prepare(
    `SELECT COUNT(*) as count FROM tasks t WHERE t.status = 'failed' AND t.completed_at > datetime('now', '-7 days')${taskOrgCondition}
       AND json_extract(t.result, '$.edr_terminated') IS NOT NULL`
  ).get(...orgParams) as { count: number };

  const succeeded7d = completedRow.count + edrStoppedRow.count;
  const finished7d = succeeded7d + failedRow.count;
  const taskSuccessRate = finished7d > 0 ? Math.round((succeeded7d / finished7d) * 100 * 10) / 10 : 100;

  // MTBF: mean time between task failures
  const failureTimestamps = db.prepare(`
    SELECT created_at FROM agent_events
    WHERE event_type = 'task_failed'
      AND created_at > datetime('now', '-30 days')${orgId ? ' AND agent_id IN (SELECT id FROM agents WHERE org_id = ?)' : ''}
    ORDER BY created_at ASC
  `).all(...orgParams) as { created_at: string }[];

  let mtbfHours: number | null = null;
  if (failureTimestamps.length >= 2) {
    let totalGapMs = 0;
    for (let i = 1; i < failureTimestamps.length; i++) {
      const prev = new Date(failureTimestamps[i - 1].created_at + 'Z').getTime();
      const curr = new Date(failureTimestamps[i].created_at + 'Z').getTime();
      totalGapMs += curr - prev;
    }
    mtbfHours = Math.round((totalGapMs / (failureTimestamps.length - 1) / (1000 * 60 * 60)) * 10) / 10;
  }

  // Stale agents: active, online-capable, but 0 completed tasks in 7d
  const staleRows = db.prepare(`
    SELECT a.id FROM agents a
    WHERE a.status = 'active'
      AND a.last_heartbeat IS NOT NULL${orgCondition}
      AND NOT EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.agent_id = a.id
          AND t.status = 'completed'
          AND t.completed_at > datetime('now', '-7 days')
      )
  `).all(...orgParams) as { id: string }[];

  // Average health score across active agents
  const activeAgentIds = db.prepare(
    `SELECT a.id FROM agents a WHERE a.status = 'active'${orgCondition}`
  ).all(...orgParams) as { id: string }[];
  const healthScores = computeAgentHealthScores(activeAgentIds.map(a => a.id));
  const healthValues = [...healthScores.values()];
  const avgHealth = healthValues.length > 0
    ? Math.round(healthValues.reduce((sum, v) => sum + v, 0) / healthValues.length)
    : 0;

  return {
    fleet_uptime_percent_30d: Math.round(fleetUptime * 10) / 10,
    task_success_rate_7d: taskSuccessRate,
    mtbf_hours: mtbfHours,
    stale_agent_count: staleRows.length,
    stale_agent_ids: staleRows.map(r => r.id),
    avg_health_score: avgHealth,
  };
}

// ============================================================================
// STALE AGENT DETECTION (for list enrichment)
// ============================================================================

/**
 * Get the set of agent IDs considered "stale" (active but no completed tasks in 7d).
 */
export function getStaleAgentIds(orgId?: string): Set<string> {
  const db = getDatabase();
  const orgCondition = orgId ? " AND a.org_id = ?" : '';
  const orgParams = orgId ? [orgId] : [];

  const rows = db.prepare(`
    SELECT a.id FROM agents a
    WHERE a.status = 'active'
      AND a.last_heartbeat IS NOT NULL${orgCondition}
      AND NOT EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.agent_id = a.id
          AND t.status = 'completed'
          AND t.completed_at > datetime('now', '-7 days')
      )
  `).all(...orgParams) as { id: string }[];

  return new Set(rows.map(r => r.id));
}
