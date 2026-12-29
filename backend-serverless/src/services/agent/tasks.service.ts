import crypto from 'crypto';
import { getDb } from './database.js';
import { AppError } from '../../middleware/error.middleware.js';
import { blobRead, blobReadText } from '../storage.js';
import { resultCompletedAt, resultHostname } from './resultOrigin.js';
import type {
  Task,
  TaskGroup,
  TaskPayload,
  TaskResult,
  TaskStatus,
  TaskTestMetadata,
  TaskNoteEntry,
  CreateTaskRequest,
  CreateCommandTaskRequest,
  ListTasksRequest,
} from '../../types/agent.js';
import { getTestMetadata } from './test-catalog.service.js';
import { IntegrationsSettingsService } from '../integrations/settings.js';

// ============================================================================
// HELPERS
// ============================================================================

interface TaskRow {
  id: string;
  agent_id: string;
  agent_hostname?: string | null;
  org_id: string;
  type: string;
  priority: number;
  status: string;
  payload: string;
  result: string | null;
  notes: string | null;
  notes_history: string;
  created_at: string;
  assigned_at: string | null;
  completed_at: string | null;
  ttl: number;
  created_by: string;
  target_index: string | null;
  batch_id: string;
  retry_count?: number;
  max_retries?: number;
  original_task_id?: string | null;
  es_ingested?: number;
  ingest_attempts?: number;
  last_ingest_attempt_at?: string | null;
}

function parseTaskRow(row: TaskRow): Task {
  return {
    ...row,
    agent_hostname: row.agent_hostname ?? null,
    payload: JSON.parse(row.payload) as TaskPayload,
    result: row.result ? (JSON.parse(row.result) as TaskResult) : null,
    notes_history: row.notes_history ? (JSON.parse(row.notes_history) as TaskNoteEntry[]) : [],
  } as Task;
}

/**
 * Valid state transitions for task status.
 * Each key maps to the set of statuses it can transition to.
 */
const VALID_TRANSITIONS: Record<string, TaskStatus[]> = {
  pending: ['assigned', 'expired'],
  assigned: ['downloading', 'executing', 'failed', 'expired'],
  downloading: ['executing', 'failed', 'expired'],
  executing: ['completed', 'failed'],
};

/**
 * Signals an idempotent rejection: the task is already in a terminal state
 * (completed/failed/expired) when the agent submitted a result or status
 * update. Routes catch this and return 200 with header `F0-Task-State:
 * terminal-idempotent` so the agent's local result queue stops retrying.
 *
 * Mirrors `backend/src/services/agent/tasks.service.ts`.
 */
export class TerminalStateRejection extends Error {
  constructor(public readonly task: Task) {
    super(`Task ${task.id} is already in terminal state: ${task.status}`);
    this.name = 'TerminalStateRejection';
  }
}

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'expired']);

/**
 * Resolve integration environment variables for cloud-targeted tests.
 * Currently supports Azure/Entra ID via the identity-tenant subcategory.
 */
async function resolveIntegrationEnvVars(metadata: TaskTestMetadata): Promise<Record<string, string> | undefined> {
  const needsAzure = metadata.integrations?.includes('azure')
    || metadata.subcategory === 'identity-tenant';  // backward compat

  if (needsAzure) {
    const service = new IntegrationsSettingsService();
    const creds = await service.getAzureCredentials();
    if (!creds) return undefined;
    if (creds.authMethod === 'certificate') {
      return {
        AZURE_TENANT_ID: creds.tenant_id,
        AZURE_CLIENT_ID: creds.client_id,
        AZURE_CERT_THUMBPRINT: creds.cert_thumbprint,
        AZURE_PRIVATE_KEY_PEM: creds.private_key_pem,
      };
    }
    return {
      AZURE_TENANT_ID: creds.tenant_id,
      AZURE_CLIENT_ID: creds.client_id,
      AZURE_CLIENT_SECRET: creds.client_secret,
    };
  }
  return undefined;
}

/**
 * Strip env_vars from a parsed task before returning to admin endpoints.
 * Prevents credential leakage through the admin API even if strip-after-dispatch
 * hasn't run yet (e.g. the agent hasn't fetched the task).
 */
export function sanitizeTaskForAdmin(task: Task): Task {
  if (task.payload.env_vars) {
    return {
      ...task,
      payload: { ...task.payload, env_vars: undefined },
    };
  }
  return task;
}

// ============================================================================
// SERVICE METHODS
// ============================================================================

/**
 * Create tasks for one or more agents. Looks up binary info from the build
 * directory and inserts a task row per agent.
 */
export async function createTasks(
  request: CreateTaskRequest,
  orgId: string,
  createdBy: string
): Promise<string[]> {
  const db = await getDb();

  const {
    agent_ids,
    test_uuid,
    test_name,
    binary_name,
    execution_timeout = 300,
    arguments: args = [],
    priority = 1,
    metadata,
    target_index,
  } = request;

  if (!agent_ids || agent_ids.length === 0) {
    throw new AppError('At least one agent_id is required', 400);
  }

  if (!test_uuid || !test_name || !binary_name) {
    throw new AppError('test_uuid, test_name, and binary_name are required', 400);
  }

  // Resolve build metadata and binary from Blob storage
  const metaJson = await blobReadText(`builds/${test_uuid}/build-meta.json`);
  if (!metaJson) {
    throw new AppError(`Build metadata not found for test ${test_uuid}`, 404);
  }

  const buildMeta = JSON.parse(metaJson);

  // Resolve the binary PER AGENT OS (see backend/ tasks.service.ts for the full
  // rationale). A cross-platform build records a per-OS `binaries` map; older
  // single-binary builds have only one `filename`. Shipping one binary to every
  // agent regardless of OS gave Windows agents the Linux orchestrator (no
  // `.exe`), which Windows refuses to launch. Each Blob is read once (memoized).
  const legacyFilename: string = buildMeta.binary_name ?? buildMeta.filename ?? binary_name;
  const hasOsMap = buildMeta.binaries && typeof buildMeta.binaries === 'object';
  const artifactCache = new Map<string, { name: string; sha256: string; size: number }>();

  async function resolveArtifactForOs(agentOs: string): Promise<{ name: string; sha256: string; size: number }> {
    const filename: string | undefined = hasOsMap
      ? buildMeta.binaries[agentOs]?.filename
      : legacyFilename;
    if (!filename) {
      const built = hasOsMap ? Object.keys(buildMeta.binaries).join(', ') : 'none';
      throw new AppError(
        `No binary was built for OS '${agentOs}' (test ${test_uuid}; built for: ${built})`,
        422,
      );
    }
    const cached = artifactCache.get(filename);
    if (cached) return cached;

    const buffer = await blobRead(`builds/${test_uuid}/${filename}`);
    if (!buffer) {
      throw new AppError(`Binary file not found: ${filename}`, 404);
    }
    const artifact = {
      name: filename,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      size: buffer.length,
    };
    artifactCache.set(filename, artifact);
    return artifact;
  }

  // Look up each targeted agent's OS up front (single query).
  const osPlaceholders = agent_ids.map(() => '?').join(', ');
  const agentOsRows = await db.all(
    `SELECT id, os FROM agents WHERE id IN (${osPlaceholders})`,
    agent_ids,
  ) as unknown as Array<{ id: string; os: string }>;
  const osByAgentId = new Map(agentOsRows.map((r) => [r.id, r.os]));
  const fallbackOs: string = buildMeta.platform?.os ?? 'linux';

  // Build payload with metadata enrichment from test catalog
  let enrichedMetadata: TaskTestMetadata = metadata ?? {
    category: '',
    subcategory: '',
    severity: '',
    techniques: [],
    tactics: [],
    threat_actor: '',
    target: [],
    complexity: '',
    tags: [],
    score: null,
    integrations: [],
  };

  // If metadata is empty (no category, no techniques), enrich from the test catalog
  if (!enrichedMetadata.category && enrichedMetadata.techniques.length === 0) {
    const entry = getTestMetadata(test_uuid);
    if (entry) {
      enrichedMetadata = {
        category: entry.category ?? '',
        subcategory: entry.subcategory ?? '',
        severity: entry.severity ?? '',
        techniques: entry.techniques ?? [],
        tactics: entry.tactics ?? [],
        threat_actor: entry.threatActor ?? '',
        target: entry.target ?? [],
        complexity: entry.complexity ?? '',
        tags: entry.tags ?? [],
        score: entry.score ?? null,
        integrations: entry.integrations ?? [],
      };
    }
  }

  // Integration credentials (env_vars) are per-test, not per-agent — resolve once.
  const envVars = await resolveIntegrationEnvVars(enrichedMetadata);

  // Build each agent's payload with the artifact for that agent's OS. Resolution
  // happens before the transaction so an unbuilt OS fails the whole batch
  // cleanly instead of leaving a partial dispatch.
  const payloadByAgentId = new Map<string, string>();
  for (const agentId of agent_ids) {
    const agentOs = osByAgentId.get(agentId) ?? fallbackOs;
    const artifact = await resolveArtifactForOs(agentOs);
    const payload: TaskPayload = {
      test_uuid,
      test_name,
      binary_name: artifact.name,
      binary_sha256: artifact.sha256,
      binary_size: artifact.size,
      execution_timeout,
      arguments: args,
      metadata: enrichedMetadata,
    };
    if (envVars) {
      payload.env_vars = envVars;
    }
    payloadByAgentId.set(agentId, JSON.stringify(payload));
  }

  // Insert tasks inside a transaction
  const batchId = crypto.randomUUID();
  const taskIds: string[] = [];

  await db.transaction(async (tx) => {
    for (const agentId of agent_ids) {
      const taskId = crypto.randomUUID();
      await tx.execute({
        sql: `INSERT INTO tasks (id, agent_id, org_id, type, priority, status, payload, created_at, ttl, created_by, target_index, batch_id)
              VALUES (?, ?, ?, 'execute_test', ?, 'pending', ?, datetime('now'), 604800, ?, ?, ?)`,
        args: [taskId, agentId, orgId, priority, payloadByAgentId.get(agentId)!, createdBy, target_index ?? null, batchId],
      });
      taskIds.push(taskId);
    }
  });

  return taskIds;
}

/**
 * Create command tasks for one or more agents. Unlike createTasks, this
 * does not look up a binary — it stores a shell command in the payload.
 */
export async function createCommandTasks(
  request: CreateCommandTaskRequest,
  orgId: string,
  createdBy: string
): Promise<string[]> {
  const db = await getDb();

  const {
    agent_ids,
    command,
    execution_timeout = 300,
    priority = 1,
  } = request;

  if (!agent_ids || agent_ids.length === 0) {
    throw new AppError('At least one agent_id is required', 400);
  }

  if (!command || typeof command !== 'string' || command.trim().length === 0) {
    throw new AppError('command is required and must be a non-empty string', 400);
  }

  if (command.length > 10240) {
    throw new AppError('command exceeds maximum length (10 KB)', 400);
  }

  const payload: TaskPayload = {
    test_uuid: '',
    test_name: '',
    binary_name: '',
    binary_sha256: '',
    binary_size: 0,
    execution_timeout,
    arguments: [],
    metadata: {
      category: '',
      subcategory: '',
      severity: '',
      techniques: [],
      tactics: [],
      threat_actor: '',
      target: [],
      complexity: '',
      tags: [],
      score: null,
      integrations: [],
    },
    command,
  };

  const payloadJson = JSON.stringify(payload);

  const batchId = crypto.randomUUID();
  const taskIds: string[] = [];

  await db.transaction(async (tx) => {
    for (const agentId of agent_ids) {
      const taskId = crypto.randomUUID();
      await tx.execute({
        sql: `INSERT INTO tasks (id, agent_id, org_id, type, priority, status, payload, created_at, ttl, created_by, batch_id)
              VALUES (?, ?, ?, 'execute_command', ?, 'pending', ?, datetime('now'), 604800, ?, ?)`,
        args: [taskId, agentId, orgId, priority, payloadJson, createdBy, batchId],
      });
      taskIds.push(taskId);
    }
  });

  return taskIds;
}

/**
 * Create update_agent tasks for one or more agents. Unlike createTasks, this
 * does not look up a binary — it signals the agent to check for updates.
 */
export async function createUpdateTasks(
  agentIds: string[],
  orgId: string,
  createdBy: string
): Promise<string[]> {
  const db = await getDb();

  if (!agentIds || agentIds.length === 0) {
    throw new AppError('At least one agent_id is required', 400);
  }

  const payload: TaskPayload = {
    test_uuid: '',
    test_name: '',
    binary_name: '',
    binary_sha256: '',
    binary_size: 0,
    execution_timeout: 600,
    arguments: [],
    metadata: {
      category: '',
      subcategory: '',
      severity: '',
      techniques: [],
      tactics: [],
      threat_actor: '',
      target: [],
      complexity: '',
      tags: [],
      score: null,
      integrations: [],
    },
  };

  const payloadJson = JSON.stringify(payload);
  const batchId = crypto.randomUUID();
  const taskIds: string[] = [];

  // An agent runs one task at a time, and an update task only asks it to check
  // for the latest version, so a second open one can never do anything the
  // first won't. Reuse it: repeated "Update All" clicks otherwise pile up
  // tasks that sit in the queue for the full 7-day TTL.
  await db.transaction(async (tx) => {
    for (const agentId of agentIds) {
      const open = await tx.execute({
        sql: `SELECT id FROM tasks
              WHERE agent_id = ? AND type = 'update_agent'
                AND status IN ('pending', 'assigned', 'downloading', 'executing')
              ORDER BY created_at ASC
              LIMIT 1`,
        args: [agentId],
      });
      const openId = open.rows[0]?.id as string | undefined;
      if (openId) {
        taskIds.push(openId);
        continue;
      }
      const taskId = crypto.randomUUID();
      await tx.execute({
        sql: `INSERT INTO tasks (id, agent_id, org_id, type, priority, status, payload, created_at, ttl, created_by, batch_id)
              VALUES (?, ?, ?, 'update_agent', 10, 'pending', ?, datetime('now'), 604800, ?, ?)`,
        args: [taskId, agentId, orgId, payloadJson, createdBy, batchId],
      });
      taskIds.push(taskId);
    }
  });

  return taskIds;
}

/**
 * Create uninstall tasks for one or more agents. Validates that each agent
 * is eligible (not already uninstalled/decommissioned). The cleanup flag
 * controls whether the agent deletes its files after stopping the service.
 */
export async function createUninstallTasks(
  agentIds: string[],
  orgId: string,
  createdBy: string,
  cleanup = false
): Promise<string[]> {
  const db = await getDb();

  if (!agentIds || agentIds.length === 0) {
    throw new AppError('At least one agent_id is required', 400);
  }

  // Pre-validate: reject agents that are already uninstalled or decommissioned
  const placeholders = agentIds.map(() => '?').join(', ');
  const ineligible = await db.all(
    `SELECT id, status FROM agents WHERE id IN (${placeholders}) AND status IN ('uninstalled', 'decommissioned')`,
    [...agentIds]
  ) as unknown as { id: string; status: string }[];

  if (ineligible.length > 0) {
    const ids = ineligible.map((a) => `${a.id} (${a.status})`).join(', ');
    throw new AppError(`Agents not eligible for uninstall: ${ids}`, 400);
  }

  const payload: TaskPayload = {
    test_uuid: '',
    test_name: '',
    binary_name: '',
    binary_sha256: '',
    binary_size: 0,
    execution_timeout: 300,
    arguments: [],
    metadata: {
      category: '',
      subcategory: '',
      severity: '',
      techniques: [],
      tactics: [],
      threat_actor: '',
      target: [],
      complexity: '',
      tags: [],
      score: null,
      integrations: [],
    },
    command: cleanup ? 'cleanup' : '',
  };

  const payloadJson = JSON.stringify(payload);
  const batchId = crypto.randomUUID();
  const taskIds: string[] = [];

  await db.transaction(async (tx) => {
    for (const agentId of agentIds) {
      const taskId = crypto.randomUUID();
      await tx.execute({
        sql: `INSERT INTO tasks (id, agent_id, org_id, type, priority, status, payload, created_at, ttl, created_by, batch_id)
              VALUES (?, ?, ?, 'uninstall', 10, 'pending', ?, datetime('now'), 86400, ?, ?)`,
        args: [taskId, agentId, orgId, payloadJson, createdBy, batchId],
      });
      taskIds.push(taskId);
    }
  });

  return taskIds;
}

/**
 * Fetch the next pending task for a given agent. Expires old tasks first,
 * then atomically assigns the highest-priority oldest pending task.
 */
export async function getNextTask(agentId: string): Promise<Task | null> {
  const db = await getDb();

  // Expire old tasks, fail stale/overdue executing tasks first
  await expireOldTasks();
  await expireStaleTasks();
  await expireOverdueTasks();

  // Find and assign the next task atomically via transaction
  const result = await db.transaction(async (tx) => {
    const rs = await tx.execute({
      sql: `SELECT * FROM tasks
            WHERE agent_id = ? AND status = 'pending'
            ORDER BY priority DESC, created_at ASC
            LIMIT 1`,
      args: [agentId],
    });
    const row = rs.rows[0] as unknown as TaskRow | undefined;

    if (!row) return null;

    await tx.execute({
      sql: `UPDATE tasks SET status = 'assigned', assigned_at = datetime('now')
            WHERE id = ?`,
      args: [row.id],
    });

    return { ...row, status: 'assigned', assigned_at: new Date().toISOString() } as unknown as TaskRow;
  });

  if (!result) return null;

  const task = parseTaskRow(result);

  // Strip env_vars from stored payload after dispatching to agent.
  // The agent receives the full payload (with credentials) from the row
  // we just read; after this point, credentials are no longer in the DB.
  if (task.payload.env_vars) {
    const storedPayload = JSON.parse(result.payload as string) as TaskPayload;
    delete storedPayload.env_vars;
    await db.run('UPDATE tasks SET payload = ? WHERE id = ?', [JSON.stringify(storedPayload), result.id]);
  }

  return task;
}

/**
 * Update the status of a task. Validates that the agent owns the task and
 * that the state transition is valid.
 */
export async function updateTaskStatus(
  taskId: string,
  agentId: string,
  newStatus: TaskStatus
): Promise<Task> {
  const db = await getDb();

  const row = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow | undefined;

  if (!row) {
    throw new AppError('Task not found', 404);
  }

  if (row.agent_id !== agentId) {
    throw new AppError('Agent does not own this task', 403);
  }

  // Idempotent path for terminal source states — see backend/ counterpart.
  if (TERMINAL_STATUSES.has(row.status as TaskStatus)) {
    throw new TerminalStateRejection(parseTaskRow(row));
  }

  const allowed = VALID_TRANSITIONS[row.status];
  if (!allowed || !allowed.includes(newStatus)) {
    throw new AppError(
      `Invalid state transition: ${row.status} -> ${newStatus}`,
      400
    );
  }

  const updates: string[] = [`status = '${newStatus}'`];

  if (newStatus === 'assigned') {
    updates.push(`assigned_at = datetime('now')`);
  }
  if (newStatus === 'completed' || newStatus === 'failed') {
    updates.push(`completed_at = datetime('now')`);
  }

  await db.run(`UPDATE tasks SET ${updates.join(', ')} WHERE id = ?`, [taskId]);

  const updated = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow;
  return parseTaskRow(updated);
}

/**
 * The result as it is stored: the host and the end of the run are the agent's
 * word, corrected where they can't be true (resultOrigin.ts).
 */
async function withCheckedOrigin(row: TaskRow, result: TaskResult): Promise<TaskResult> {
  const db = await getDb();
  const agent = await db.get('SELECT hostname, org_id FROM agents WHERE id = ?', [row.agent_id]) as unknown as { hostname: string; org_id: string };
  const others = await db.all(
    `SELECT hostname FROM agents WHERE org_id = ? AND status = 'active' AND id != ?`,
    [agent.org_id, row.agent_id],
  ) as unknown as Array<{ hostname: string }>;
  const hostname = resultHostname(result.hostname, agent.hostname, others.map((o) => o.hostname));
  const completed_at = resultCompletedAt(result.completed_at, row.assigned_at, Date.now());
  if (hostname !== result.hostname && result.hostname) {
    console.warn('[tasks] Task %s: agent %s reported the name of another agent\'s host; recorded under its own', row.id, row.agent_id);
  }
  if (completed_at !== result.completed_at && result.completed_at) {
    console.warn('[tasks] Task %s: agent %s reported an end outside the time it held the task; recorded the time of receipt', row.id, row.agent_id);
  }
  return { ...result, hostname, completed_at };
}

/**
 * Submit a result for a task, marking it as completed.
 */
export async function submitResult(
  taskId: string,
  agentId: string,
  reported: TaskResult
): Promise<Task> {
  const db = await getDb();

  const row = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow | undefined;

  if (!row) {
    throw new AppError('Task not found', 404);
  }

  if (row.agent_id !== agentId) {
    throw new AppError('Agent does not own this task', 403);
  }
  const result = await withCheckedOrigin(row, reported);

  // A result for a task the offline watchdog already failed is a real result
  // that arrived late. Keep it instead of discarding it — see backend/
  // counterpart.
  const lateCutoff = lateResultCutoff();
  if (isLateResultAfterOfflineFailure(row, lateCutoff)) {
    return acceptLateResult(row, result, lateCutoff);
  }

  // Idempotent path for terminal source states — see backend/ counterpart.
  if (TERMINAL_STATUSES.has(row.status as TaskStatus)) {
    throw new TerminalStateRejection(parseTaskRow(row));
  }

  if (row.status !== 'executing' && row.status !== 'downloading') {
    throw new AppError(
      `Cannot submit result for task in status: ${row.status}`,
      400
    );
  }

  // Guarded on the state read above: of two results sent at once, or a result
  // and an expiry, only the first is recorded and ingested.
  const written = await db.run(
    `UPDATE tasks
     SET result = ?, status = 'completed', completed_at = datetime('now')
     WHERE id = ? AND agent_id = ? AND status IN ('executing', 'downloading')`,
    [JSON.stringify(result), taskId, agentId]
  );
  if (written.changes !== 1) {
    const current = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow | undefined;
    if (!current) throw new AppError('Task not found', 404);
    if (TERMINAL_STATUSES.has(current.status as TaskStatus)) throw new TerminalStateRejection(parseTaskRow(current));
    throw new AppError(`Cannot submit result for task in status: ${current.status}`, 400);
  }

  // Post-completion hook: mark agent as uninstalled when an uninstall task completes
  if (row.type === 'uninstall') {
    await db.run(`UPDATE agents SET status = 'uninstalled', updated_at = datetime('now') WHERE id = ?`, [row.agent_id]);
    console.log(`[tasks] Agent ${row.agent_id} marked as uninstalled (task ${taskId})`);
  }

  const updated = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow;
  return parseTaskRow(updated);
}

/** Error the offline watchdog (expireStaleTasks) writes into `result`. */
const OFFLINE_ERROR = 'Agent went offline during execution';

/**
 * How long after the offline watchdog failed a task its late result is still
 * accepted. Mirror of backend/ counterpart: past it the answer is the
 * idempotent one (200, nothing stored).
 */
export const LATE_RESULT_WINDOW_DAYS = 30;

/** The oldest failure time (as `datetime('now')` writes it: UTC, whole seconds) still inside the window. */
function lateResultCutoff(): string {
  return new Date(Date.now() - LATE_RESULT_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * True when `row` was failed by expireStaleTasks at or after `cutoff` and
 * nothing has recorded a final outcome for it since. Mirror of backend/
 * counterpart (which also skips EDR-reconciled tasks; the same check is kept
 * here for parity). acceptLateResult repeats every condition, same cutoff.
 */
function isLateResultAfterOfflineFailure(row: TaskRow, cutoff: string): boolean {
  if (row.status !== 'failed' || !row.result) return false;
  if (!row.completed_at || row.completed_at < cutoff) return false;
  try {
    const stored = JSON.parse(row.result) as { error?: unknown; edr_terminated?: unknown };
    return stored.error === OFFLINE_ERROR && stored.edr_terminated == null;
  } catch {
    return false;
  }
}

/**
 * Store a late result for an offline-failed task as its real outcome, then
 * expire the watchdog's own retry if it hasn't been picked up yet, so the
 * test doesn't run twice. Same rule as backend/: only a pending retry of this
 * chain with the next retry_count created at the failure's timestamp. This
 * fork's watchdog creates no retry, so here that is a guard for parity; a
 * retry an operator asked for always stays.
 */
async function acceptLateResult(row: TaskRow, result: TaskResult, cutoff: string): Promise<Task> {
  const db = await getDb();

  // Guarded on the failed state we just read, so a writer that recorded
  // another outcome in between wins and this falls back to the idempotent
  // terminal path. The result and the retry expiry are one transaction.
  const supersededRetries = await db.transaction(async (tx) => {
    const updated = await tx.execute({
      sql: `UPDATE tasks
       SET result = ?, status = 'completed', completed_at = datetime('now'),
           es_ingested = 0, ingest_attempts = 0
       WHERE id = ? AND status = 'failed'
         AND completed_at >= ?
         AND json_extract(result, '$.error') = ?
         AND json_extract(result, '$.edr_terminated') IS NULL`,
      args: [JSON.stringify(result), row.id, cutoff, OFFLINE_ERROR],
    });
    if (updated.rowsAffected === 0) return null;
    const superseded = await tx.execute({
      sql: `UPDATE tasks
       SET status = 'expired', completed_at = datetime('now')
       WHERE original_task_id = ? AND status = 'pending'
         AND retry_count = ? AND created_at = ?`,
      args: [row.original_task_id || row.id, (row.retry_count ?? 0) + 1, row.completed_at],
    });
    return superseded.rowsAffected;
  });
  if (supersededRetries === null) {
    const current = await db.get('SELECT * FROM tasks WHERE id = ?', [row.id]) as unknown as TaskRow;
    throw new TerminalStateRejection(parseTaskRow(current));
  }
  console.log(`[tasks] Accepted late result for task ${row.id} after offline failure; ${supersededRetries} pending retry/retries expired`);

  if (row.type === 'uninstall') {
    await db.run(`UPDATE agents SET status = 'uninstalled', updated_at = datetime('now') WHERE id = ?`, [row.agent_id]);
    console.log(`[tasks] Agent ${row.agent_id} marked as uninstalled (task ${row.id})`);
  }

  const after = await db.get('SELECT * FROM tasks WHERE id = ?', [row.id]) as unknown as TaskRow;
  return parseTaskRow(after);
}

// ────────────────────────────────────────────────────────────────────────
// ES INGESTION TRACKING (serverless parity with backend/)
// ────────────────────────────────────────────────────────────────────────
//
// Result ingestion is async-with-retry: the route stores the result via
// submitResult() (durable in Turso), then attempts ES bulk ingestion. On
// failure the task is left at es_ingested=0 and the /api/cron/retry-ingestion
// Vercel Cron drains the backlog every 5 minutes.

/** Cap on retry attempts before a task is left for manual investigation. */
export const MAX_INGEST_ATTEMPTS = 10;

export async function markTaskIngested(taskId: string): Promise<void> {
  const db = await getDb();
  await db.run(
    `UPDATE tasks
     SET es_ingested = 1,
         ingest_attempts = ingest_attempts + 1,
         last_ingest_attempt_at = datetime('now')
     WHERE id = ?`,
    [taskId],
  );
}

export async function markIngestionFailed(taskId: string): Promise<void> {
  const db = await getDb();
  await db.run(
    `UPDATE tasks
     SET ingest_attempts = ingest_attempts + 1,
         last_ingest_attempt_at = datetime('now')
     WHERE id = ?`,
    [taskId],
  );
}

export async function getPendingIngestionTasks(limit = 50): Promise<Task[]> {
  const db = await getDb();
  const rows = await db.all(
    `SELECT * FROM tasks
     WHERE status = 'completed'
       AND type = 'execute_test'
       AND es_ingested = 0
       AND ingest_attempts < ?
       AND result IS NOT NULL
     ORDER BY completed_at ASC
     LIMIT ?`,
    [MAX_INGEST_ATTEMPTS, limit],
  );
  return rows.map((r) => parseTaskRow(r as unknown as TaskRow));
}

export async function countPermanentlyFailedIngestions(): Promise<number> {
  const db = await getDb();
  const row = await db.get(
    `SELECT COUNT(*) as cnt FROM tasks
     WHERE status = 'completed'
       AND type = 'execute_test'
       AND es_ingested = 0
       AND ingest_attempts >= ?`,
    [MAX_INGEST_ATTEMPTS],
  );
  return Number((row as { cnt?: unknown })?.cnt ?? 0);
}

/**
 * List tasks with optional filters and pagination.
 */
export async function listTasks(
  filters: ListTasksRequest
): Promise<{ tasks: Task[]; total: number }> {
  const db = await getDb();

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters.agent_id) {
    conditions.push('t.agent_id = ?');
    params.push(filters.agent_id);
  }
  if (filters.org_id) {
    conditions.push('t.org_id = ?');
    params.push(filters.org_id);
  }
  if (filters.status) {
    conditions.push('t.status = ?');
    params.push(filters.status);
  }
  if (filters.type) {
    conditions.push('t.type = ?');
    params.push(filters.type);
  }
  if (filters.search) {
    const searchPattern = `%${filters.search}%`;
    conditions.push(`(
      json_extract(t.payload, '$.test_name') LIKE ?
      OR json_extract(t.payload, '$.command') LIKE ?
      OR a.hostname LIKE ?
    )`);
    params.push(searchPattern, searchPattern, searchPattern);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters.limit ?? 50;
  const offset = filters.offset ?? 0;

  const countRow = await db.get(
    `SELECT COUNT(*) as total FROM tasks t LEFT JOIN agents a ON t.agent_id = a.id ${whereClause}`,
    [...params]
  ) as unknown as { total: number };

  const rows = await db.all(
    `SELECT t.*, a.hostname AS agent_hostname FROM tasks t LEFT JOIN agents a ON t.agent_id = a.id ${whereClause} ORDER BY t.created_at DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  ) as unknown as TaskRow[];

  return {
    tasks: rows.map(parseTaskRow),
    total: countRow.total,
  };
}

/**
 * List tasks grouped by batch_id with server-side pagination.
 * A group is included if ANY task within it matches the filter conditions.
 */
export async function listTasksGrouped(
  filters: ListTasksRequest
): Promise<{ groups: TaskGroup[]; total: number }> {
  const db = await getDb();

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters.agent_id) {
    conditions.push('t.agent_id = ?');
    params.push(filters.agent_id);
  }
  if (filters.org_id) {
    conditions.push('t.org_id = ?');
    params.push(filters.org_id);
  }
  if (filters.status) {
    conditions.push('t.status = ?');
    params.push(filters.status);
  }
  const types = filters.types?.length ? filters.types : filters.type ? [filters.type] : [];
  if (types.length > 0) {
    conditions.push(`t.type IN (${types.map(() => '?').join(', ')})`);
    params.push(...types);
  }
  if (filters.search) {
    const searchPattern = `%${filters.search}%`;
    conditions.push(`(
      json_extract(t.payload, '$.test_name') LIKE ?
      OR json_extract(t.payload, '$.command') LIKE ?
      OR a.hostname LIKE ?
    )`);
    params.push(searchPattern, searchPattern, searchPattern);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters.limit ?? 50;
  const offset = filters.offset ?? 0;

  // 1. Get paginated batch_ids
  const batchRows = await db.all(
    `SELECT t.batch_id, MAX(t.created_at) as latest_created
     FROM tasks t LEFT JOIN agents a ON t.agent_id = a.id
     ${whereClause}
     GROUP BY t.batch_id
     ORDER BY latest_created DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  ) as unknown as { batch_id: string; latest_created: string }[];

  // 2. Get total group count
  const countRow = await db.get(
    `SELECT COUNT(*) as total FROM (
       SELECT DISTINCT t.batch_id FROM tasks t
       LEFT JOIN agents a ON t.agent_id = a.id
       ${whereClause}
     )`,
    [...params]
  ) as unknown as { total: number };

  if (batchRows.length === 0) {
    return { groups: [], total: countRow.total };
  }

  // 3. Fetch full task details for matched batches
  const placeholders = batchRows.map(() => '?').join(', ');
  const batchIds = batchRows.map((r) => r.batch_id);

  const taskRows = await db.all(
    `SELECT t.*, a.hostname AS agent_hostname
     FROM tasks t LEFT JOIN agents a ON t.agent_id = a.id
     WHERE t.batch_id IN (${placeholders})
     ORDER BY t.batch_id, a.hostname`,
    [...batchIds]
  ) as unknown as TaskRow[];

  // Group tasks by batch_id
  const tasksByBatch = new Map<string, Task[]>();
  for (const row of taskRows) {
    const task = parseTaskRow(row);
    const existing = tasksByBatch.get(row.batch_id);
    if (existing) {
      existing.push(task);
    } else {
      tasksByBatch.set(row.batch_id, [task]);
    }
  }

  // Build TaskGroup objects in the order returned by the batch query
  const groups: TaskGroup[] = batchRows.map((batchRow) => {
    const tasks = tasksByBatch.get(batchRow.batch_id) ?? [];
    const first = tasks[0];

    const statusCounts: Partial<Record<TaskStatus, number>> = {};
    for (const t of tasks) {
      statusCounts[t.status] = (statusCounts[t.status] ?? 0) + 1;
    }

    return {
      batch_id: batchRow.batch_id,
      type: first?.type ?? 'execute_test',
      payload: first?.payload ?? ({} as TaskPayload),
      created_at: first?.created_at ?? batchRow.latest_created,
      created_by: first?.created_by ?? null,
      // Distinct agents: offline retries join the batch as extra tasks for the same agent.
      agent_count: new Set(tasks.map((t) => t.agent_id)).size,
      status_counts: statusCounts,
      tasks,
    };
  });

  return { groups, total: countRow.total };
}

/**
 * Get a single task by ID.
 */
export async function getTask(taskId: string): Promise<Task> {
  const db = await getDb();

  const row = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow | undefined;

  if (!row) {
    throw new AppError('Task not found', 404);
  }

  return parseTaskRow(row);
}

/**
 * Cancel a task by setting its status to 'expired'.
 */
export async function cancelTask(taskId: string): Promise<Task> {
  const db = await getDb();

  const row = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow | undefined;

  if (!row) {
    throw new AppError('Task not found', 404);
  }

  if (row.status === 'completed' || row.status === 'failed' || row.status === 'expired') {
    throw new AppError(`Cannot cancel task in status: ${row.status}`, 400);
  }

  await db.run(`UPDATE tasks SET status = 'expired' WHERE id = ?`, [taskId]);

  const updated = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow;
  return parseTaskRow(updated);
}

/**
 * Manually retry a terminal task by cloning it as a new pending task:
 * same agent/payload/batch, retry_count+1, original_task_id chain.
 *
 * Restricted to execute_test: re-dispatching an execute_command task must
 * stay behind the stricter endpoints:tasks:command permission, and
 * update/uninstall tasks have their own creation endpoints. A manual retry
 * is NOT gated on max_retries — a human clicking Retry overrides the
 * automatic budget.
 */
export async function retryTask(taskId: string, retriedBy: string): Promise<Task> {
  const db = await getDb();

  const row = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow | undefined;

  if (!row) {
    throw new AppError('Task not found', 404);
  }

  if (row.type !== 'execute_test') {
    throw new AppError('Only test execution tasks can be retried', 400);
  }

  if (row.status !== 'completed' && row.status !== 'failed' && row.status !== 'expired') {
    throw new AppError(`Cannot retry task in status: ${row.status}`, 400);
  }

  const retryId = crypto.randomUUID();
  const originalId = row.original_task_id || row.id;

  await db.run(
    `INSERT INTO tasks (id, agent_id, org_id, type, priority, status, payload,
       created_at, ttl, created_by, target_index, batch_id,
       retry_count, max_retries, original_task_id, notes, notes_history)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, datetime('now'), ?, ?, ?, ?,
       ?, ?, ?, NULL, '[]')`,
    [
      retryId, row.agent_id, row.org_id, row.type,
      row.priority, row.payload, row.ttl, retriedBy,
      row.target_index ?? null, row.batch_id ?? null,
      (row.retry_count ?? 0) + 1, row.max_retries ?? 2, originalId,
    ]
  );

  console.log(`[tasks] Manual retry of task ${taskId} by ${retriedBy} → ${retryId}`);

  const inserted = await db.get('SELECT * FROM tasks WHERE id = ?', [retryId]) as unknown as TaskRow;
  return parseTaskRow(inserted);
}

/**
 * Delete a task in any status. Admin-only action behind Clerk auth.
 */
export async function deleteTask(taskId: string): Promise<void> {
  const db = await getDb();

  const row = await db.get('SELECT status FROM tasks WHERE id = ?', [taskId]) as unknown as { status: string } | undefined;

  if (!row) {
    throw new AppError('Task not found', 404);
  }

  await db.run('DELETE FROM tasks WHERE id = ?', [taskId]);
}

/**
 * Expire tasks that have exceeded their TTL.
 */
export async function expireOldTasks(): Promise<number> {
  const db = await getDb();

  const result = await db.run(
    `UPDATE tasks
     SET status = 'expired'
     WHERE status IN ('pending', 'assigned')
       AND julianday('now') - julianday(created_at) > ttl / 86400.0`
  );

  return result.changes;
}

/**
 * Fail tasks stuck in 'executing' or 'downloading' whose owning agent has
 * been offline for longer than STALE_TASK_THRESHOLD_SECONDS. This prevents
 * tasks from being orphaned forever when an agent crashes or loses network.
 */
const STALE_TASK_THRESHOLD_SECONDS = 360; // 2× heartbeat timeout (180s)

export async function expireStaleTasks(): Promise<number> {
  const db = await getDb();

  const result = await db.run(
    `UPDATE tasks
     SET status = 'failed',
         completed_at = datetime('now'),
         result = json('{"error":"Agent went offline during execution"}')
     WHERE status IN ('executing', 'downloading')
       AND agent_id IN (
         SELECT id FROM agents
         WHERE last_heartbeat IS NULL
            OR (julianday('now') - julianday(last_heartbeat)) * 86400.0 > ?
       )
       -- Picking up a task is contact too: a task assigned within the
       -- threshold is never stale. Mirror of backend/ counterpart.
       AND (assigned_at IS NULL
            OR (julianday('now') - julianday(assigned_at)) * 86400.0 > ?)`,
    [STALE_TASK_THRESHOLD_SECONDS, STALE_TASK_THRESHOLD_SECONDS]
  );

  return result.changes;
}

/**
 * Buffer added to execution_timeout before declaring a task overdue.
 * Accounts for binary download time and result-reporting latency.
 */
const OVERDUE_BUFFER_SECONDS = 120;

/**
 * Fail tasks stuck in 'executing' or 'downloading' longer than their
 * execution_timeout + buffer, even when the agent is still online.
 *
 * This catches the case where the agent-side timeout killed the main
 * process but cmd.Wait() hangs because a child process escaped the
 * Windows Job Object. The heartbeat goroutine keeps running, so
 * expireStaleTasks (which checks agent heartbeat) never fires.
 */
export async function expireOverdueTasks(): Promise<number> {
  const db = await getDb();

  // 'assigned' is included so a task that was handed to an agent but
  // never PATCHed to 'downloading' (e.g. agent crashed between poll and
  // download, or the PATCH failed mid-flight) gets cleaned up. Without
  // this branch the task zombies until TTL (default 7 days). Mirror of
  // backend/ counterpart.
  const result = await db.run(
    `UPDATE tasks
     SET status = 'failed',
         completed_at = datetime('now'),
         result = json('{"error":"Task exceeded execution timeout"}')
     WHERE status IN ('executing', 'downloading', 'assigned')
       AND assigned_at IS NOT NULL
       AND (julianday('now') - julianday(assigned_at)) * 86400.0 >
           COALESCE(json_extract(payload, '$.execution_timeout'), 300) + ?`,
    [OVERDUE_BUFFER_SECONDS]
  );

  return result.changes;
}

/**
 * Update the notes for a task. Appends a versioned entry to `notes_history`.
 */
export async function updateTaskNotes(
  taskId: string,
  content: string,
  editedBy: string
): Promise<Task> {
  const db = await getDb();

  const row = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow | undefined;

  if (!row) {
    throw new AppError('Task not found', 404);
  }

  const history: TaskNoteEntry[] = row.notes_history
    ? (JSON.parse(row.notes_history) as TaskNoteEntry[])
    : [];

  history.push({ content, editedBy, editedAt: new Date().toISOString() });

  await db.run(
    `UPDATE tasks SET notes = ?, notes_history = ? WHERE id = ?`,
    [content, JSON.stringify(history), taskId]
  );

  const updated = await db.get('SELECT * FROM tasks WHERE id = ?', [taskId]) as unknown as TaskRow;
  return parseTaskRow(updated);
}

/**
 * True when the agent has a test task it is entitled to fetch a binary for:
 * handed out to it (assigned), being downloaded, or running. The binary
 * download route uses this so an enrolled agent can fetch only the tests it
 * was asked to run, not every build on the server.
 */
export async function agentHasActiveTaskForTest(agentId: string, testUuid: string): Promise<boolean> {
  const db = await getDb();
  const row = await db.get(
    `SELECT 1 FROM tasks
     WHERE agent_id = ?
       AND type = 'execute_test'
       AND status IN ('assigned', 'downloading', 'executing')
       AND json_extract(payload, '$.test_uuid') = ?
     LIMIT 1`,
    [agentId, testUuid],
  );
  return row !== undefined && row !== null;
}
