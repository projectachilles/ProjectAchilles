// Run readings in SQLite: every reading made, the runs still being watched,
// and what the last pass reported. All SQL on the three tables is here.
//
// Times in these tables are ISO strings written by this module and compared as
// text. `tasks.completed_at` is SQLite's own `YYYY-MM-DD HH:MM:SS` (UTC), so
// bounds on it are written in that form.

import { getDatabase } from '../agent/database.js';
import { parseTaskRow } from '../agent/tasks.service.js';
import type { TaskRow } from '../agent/tasks.service.js';
import type { Task } from '../../types/agent.js';
import type { Usage } from './provider.js';
import type { RuleState } from './types.js';

const HYGIENE = 'cyber-hygiene';

/** A Date as SQLite's `datetime('now')` writes one. */
export function sqliteSecond(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

export type ReadingStatus = 'read' | 'refused' | 'failed';

export interface ReadingRow {
  id: number;
  task_id: string;
  org_id: string | null;
  identity: string;
  judge_version: string;
  provider: string;
  model: string;
  served_by: string | null;
  status: ReadingStatus;
  detail: string | null;
  rule_state: RuleState;
  /** The answer as JSON, in stand-ins. */
  answer: string | null;
  /** `checkProposal`'s result as JSON. */
  checked: string | null;
  /** The pack as sent, as JSON. */
  pack: string;
  /** Stand-in to real name, as JSON. Stays on the install. */
  names: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  batch: number;
  created_at: string;
}

export interface QueueRow {
  task_id: string;
  org_id: string | null;
  /** When the run finished, ISO. */
  finished_at: string;
  next_check_at: string;
  checks: number;
  /** The evidence (and judge) the run's last settled reading was made on. */
  settled_identity: string | null;
  /** Failed attempts on the evidence as it is now. */
  failures: number;
  batch_id: string | null;
  pending_identity: string | null;
  pending_pack: string | null;
  pending_names: string | null;
  pending_rule_state: string | null;
  pending_model: string | null;
  submitted_at: string | null;
}

export interface NewReading {
  task_id: string;
  org_id: string | null;
  identity: string;
  judge_version: string;
  provider: string;
  model: string;
  served_by: string | null;
  status: ReadingStatus;
  detail: string | null;
  rule_state: RuleState;
  answer: string | null;
  checked: string | null;
  pack: string;
  names: string;
  usage: Usage;
  batch: boolean;
  created_at: string;
}

export function insertReading(r: NewReading): number {
  const info = getDatabase().prepare(`
    INSERT INTO run_readings (task_id, org_id, identity, judge_version, provider, model, served_by, status, detail,
      rule_state, answer, checked, pack, names, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, batch, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(r.task_id, r.org_id, r.identity, r.judge_version, r.provider, r.model, r.served_by, r.status, r.detail,
    r.rule_state, r.answer, r.checked, r.pack, r.names, r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite,
    r.batch ? 1 : 0, r.created_at);
  return Number(info.lastInsertRowid);
}

/** Several writes as one: all of them, or none. */
export function inTransaction<T>(work: () => T): T {
  return getDatabase().transaction(work)();
}

/** Readings and refusals the run already has: what the cap per run counts. A failed request is not one. */
export function answeredCount(taskId: string): number {
  return (getDatabase().prepare("SELECT COUNT(*) AS n FROM run_readings WHERE task_id = ? AND status != 'failed'").get(taskId) as { n: number }).n;
}

/** The run's latest reading, whatever its status. */
export function latestReading(taskId: string): ReadingRow | null {
  return (getDatabase().prepare('SELECT * FROM run_readings WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId) as ReadingRow | undefined) ?? null;
}

/** The run's readings of the given status, newest first, at most `limit`. */
export function latestReadingsWithStatus(taskId: string, status: ReadingStatus, limit: number): ReadingRow[] {
  return getDatabase().prepare('SELECT * FROM run_readings WHERE task_id = ? AND status = ? ORDER BY id DESC LIMIT ?').all(taskId, status, limit) as ReadingRow[];
}

/** When the pass looks at the run next and whether it waits in a batch; null for a run it does not watch. */
export function watchOf(taskId: string): { next_check_at: string; batch_id: string | null } | null {
  return (getDatabase().prepare('SELECT next_check_at, batch_id FROM run_reading_queue WHERE task_id = ?').get(taskId) as
    { next_check_at: string; batch_id: string | null } | undefined) ?? null;
}

export function readingsOf(taskId: string): ReadingRow[] {
  return getDatabase().prepare('SELECT * FROM run_readings WHERE task_id = ? ORDER BY id').all(taskId) as ReadingRow[];
}

/**
 * Add the finished attack-test runs nobody watches yet: finished between
 * `fromMs` and `toMs`, at most `limit`, oldest first. Returns how many.
 */
export function enqueueFinishedRuns(fromMs: number, toMs: number, nowIso: string, limit: number): number {
  const db = getDatabase();
  const rows = db.prepare(`
    SELECT t.id, t.org_id, t.completed_at
    FROM tasks t
    WHERE t.type = 'execute_test'
      AND t.status IN ('completed', 'failed')
      AND t.completed_at >= ? AND t.completed_at <= ?
      AND COALESCE(json_extract(t.payload, '$.metadata.category'), '') != ?
      AND NOT EXISTS (SELECT 1 FROM run_reading_queue q WHERE q.task_id = t.id)
    ORDER BY t.completed_at
    LIMIT ?
  `).all(sqliteSecond(fromMs), sqliteSecond(toMs), HYGIENE, limit) as Array<{ id: string; org_id: string | null; completed_at: string }>;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO run_reading_queue (task_id, org_id, finished_at, next_check_at) VALUES (?, ?, ?, ?)
  `);
  let added = 0;
  for (const r of rows) {
    const finishedAt = `${r.completed_at.replace(' ', 'T')}Z`;
    added += insert.run(r.id, r.org_id, finishedAt, nowIso).changes;
  }
  return added;
}

/** Runs whose evidence is due a look and that wait for no batch. */
export function dueRuns(nowIso: string, limit: number): QueueRow[] {
  return getDatabase().prepare(`
    SELECT * FROM run_reading_queue WHERE batch_id IS NULL AND next_check_at <= ? ORDER BY next_check_at, task_id LIMIT ?
  `).all(nowIso, limit) as QueueRow[];
}

export function pendingBatchIds(): string[] {
  return (getDatabase().prepare('SELECT DISTINCT batch_id FROM run_reading_queue WHERE batch_id IS NOT NULL ORDER BY submitted_at').all() as Array<{ batch_id: string }>)
    .map((r) => r.batch_id);
}

export function runsOfBatch(batchId: string): QueueRow[] {
  return getDatabase().prepare('SELECT * FROM run_reading_queue WHERE batch_id = ? ORDER BY task_id').all(batchId) as QueueRow[];
}

export function forgetRun(taskId: string): void {
  getDatabase().prepare('DELETE FROM run_reading_queue WHERE task_id = ?').run(taskId);
}

/** The run's evidence was looked at and needs nothing: look again at `nextIso`. */
export function scheduleNextCheck(taskId: string, nextIso: string): void {
  getDatabase().prepare('UPDATE run_reading_queue SET next_check_at = ?, checks = checks + 1 WHERE task_id = ?').run(nextIso, taskId);
}

/** Leave the run as it is and come back at `nextIso` (nothing was learned this time). */
export function postpone(taskId: string, nextIso: string): void {
  getDatabase().prepare('UPDATE run_reading_queue SET next_check_at = ? WHERE task_id = ?').run(nextIso, taskId);
}

export interface PendingSend {
  task_id: string;
  identity: string;
  pack: string;
  names: string;
  rule_state: RuleState;
  model: string;
}

/** Record that these runs wait for `batchId`, with what was sent for each. One transaction. */
export function markSubmitted(batchId: string, sends: PendingSend[], nowIso: string): void {
  const db = getDatabase();
  const update = db.prepare(`
    UPDATE run_reading_queue
    SET batch_id = ?, pending_identity = ?, pending_pack = ?, pending_names = ?, pending_rule_state = ?, pending_model = ?, submitted_at = ?
    WHERE task_id = ? AND batch_id IS NULL
  `);
  db.transaction(() => {
    for (const s of sends) update.run(batchId, s.identity, s.pack, s.names, s.rule_state, s.model, nowIso, s.task_id);
  })();
}

/**
 * Close one attempt on a run: the outcome is settled (`settledIdentity` given:
 * the evidence needs no further reading until it changes) or it failed and is
 * tried again. Clears whatever batch the run waited for.
 */
export function closeAttempt(taskId: string, o: { settledIdentity: string | null; failures: number; nextIso: string }): void {
  getDatabase().prepare(`
    UPDATE run_reading_queue
    SET settled_identity = COALESCE(?, settled_identity), failures = ?, next_check_at = ?, checks = checks + 1,
        batch_id = NULL, pending_identity = NULL, pending_pack = NULL, pending_names = NULL,
        pending_rule_state = NULL, pending_model = NULL, submitted_at = NULL
    WHERE task_id = ?
  `).run(o.settledIdentity, o.failures, o.nextIso, taskId);
}

/** A finished `execute_test` task with its agent's host name, or null when it is gone. */
export function loadRunTask(taskId: string): Task | null {
  const row = getDatabase().prepare(`
    SELECT t.*, a.hostname AS agent_hostname FROM tasks t LEFT JOIN agents a ON a.id = t.agent_id WHERE t.id = ?
  `).get(taskId) as TaskRow | undefined;
  return row ? parseTaskRow(row) : null;
}

/** The newest finished attack-test run, for the preview of what a reading sends. */
export function newestFinishedRun(orgId: string | undefined): Task | null {
  const row = getDatabase().prepare(`
    SELECT t.*, a.hostname AS agent_hostname
    FROM tasks t LEFT JOIN agents a ON a.id = t.agent_id
    WHERE t.type = 'execute_test' AND t.status IN ('completed', 'failed')
      AND COALESCE(json_extract(t.payload, '$.metadata.category'), '') != ?
      ${orgId ? 'AND t.org_id = ?' : ''}
    ORDER BY t.completed_at DESC, t.id LIMIT 1
  `).get(...(orgId ? [HYGIENE, orgId] : [HYGIENE])) as TaskRow | undefined;
  return row ? parseTaskRow(row) : null;
}

/** Readings asked for since `sinceIso`, plus those waiting in a batch: what the daily limit counts. */
export function askedSince(sinceIso: string): number {
  const db = getDatabase();
  // A request that never reached the model (a batch that could not be sent, a lost one) used no tokens and
  // is not counted, or a provider outage would use up the day's limit with nothing read.
  const made = (db.prepare(
    "SELECT COUNT(*) AS n FROM run_readings WHERE created_at >= ? AND NOT (status = 'failed' AND input_tokens = 0 AND output_tokens = 0)",
  ).get(sinceIso) as { n: number }).n;
  const waiting = (db.prepare('SELECT COUNT(*) AS n FROM run_reading_queue WHERE batch_id IS NOT NULL').get() as { n: number }).n;
  return made + waiting;
}

export interface ReadingCounts {
  read: number;
  refused: number;
  failed: number;
  /** Runs still watched for new evidence. */
  watched: number;
  /** Runs whose reading is with the provider, in a batch. */
  in_batches: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export function countsSince(sinceIso: string, orgId: string | undefined): ReadingCounts {
  const db = getDatabase();
  const org = orgId ? ' AND org_id = ?' : '';
  const args = orgId ? [orgId] : [];
  const made = db.prepare(`
    SELECT status, COUNT(*) AS n, SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cache_read_tokens) AS cr, SUM(cache_write_tokens) AS cw
    FROM run_readings WHERE created_at >= ?${org} GROUP BY status
  `).all(sinceIso, ...args) as Array<{ status: ReadingStatus; n: number; i: number; o: number; cr: number; cw: number }>;
  const queue = db.prepare(`
    SELECT COUNT(*) AS watched, COALESCE(SUM(batch_id IS NOT NULL), 0) AS in_batches FROM run_reading_queue WHERE 1 = 1${org}
  `).get(...args) as { watched: number; in_batches: number };
  const counts: ReadingCounts = {
    read: 0, refused: 0, failed: 0, watched: queue.watched, in_batches: queue.in_batches,
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
  };
  for (const m of made) {
    counts[m.status] = m.n;
    counts.input_tokens += m.i ?? 0;
    counts.output_tokens += m.o ?? 0;
    counts.cache_read_tokens += m.cr ?? 0;
    counts.cache_write_tokens += m.cw ?? 0;
  }
  return counts;
}

export function pruneReadings(beforeIso: string): number {
  return getDatabase().prepare('DELETE FROM run_readings WHERE created_at < ?').run(beforeIso).changes;
}

export function setMeta(key: string, value: string): void {
  getDatabase().prepare('INSERT INTO run_reading_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

export function getMeta(key: string): string | null {
  return (getDatabase().prepare('SELECT value FROM run_reading_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
}
