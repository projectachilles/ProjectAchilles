// Run readings in SQLite: every reading made, the runs still being watched,
// what the last pass reported, what reviewers made of the proposals, and the
// proposals a person confirmed. All SQL on the five tables is here.
//
// Times in these tables are ISO strings written by this module and compared as
// text. `tasks.completed_at` is SQLite's own `YYYY-MM-DD HH:MM:SS` (UTC), so
// bounds on it are written in that form.

import { getDatabase } from '../agent/database.js';
import { parseTaskRow } from '../agent/tasks.service.js';
import type { TaskRow } from '../agent/tasks.service.js';
import type { Task } from '../../types/agent.js';
import { confirmationAvailable, manualOverridesAvailable } from './config.js';

/** The refusal of a change by hand on an install that has not switched it on. */
export const MANUAL_OFF = 'Changing a verdict by hand is not switched on for this install';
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
  /** What the EDRs had reported on each result document when the pack was built (`evidenceShown`); null on a reading made before this was kept, or without the EDR's side. */
  evidence: string | null;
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
  pending_evidence: string | null;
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
  evidence?: string | null;
  usage: Usage;
  batch: boolean;
  created_at: string;
}

export function insertReading(r: NewReading): number {
  const info = getDatabase().prepare(`
    INSERT INTO run_readings (task_id, org_id, identity, judge_version, provider, model, served_by, status, detail,
      rule_state, answer, checked, pack, names, evidence, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, batch, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(r.task_id, r.org_id, r.identity, r.judge_version, r.provider, r.model, r.served_by, r.status, r.detail,
    r.rule_state, r.answer, r.checked, r.pack, r.names, r.evidence ?? null, r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite,
    r.batch ? 1 : 0, r.created_at);
  return Number(info.lastInsertRowid);
}

/** Several writes as one: all of them, or none. */
export function inTransaction<T>(work: () => T): T {
  return getDatabase().transaction(work)();
}

/**
 * The same, taking the write lock first. For work that reads and then writes
 * on what it read: in a plain transaction another process's commit between the
 * two ends the write with SQLITE_BUSY_SNAPSHOT.
 */
export function inWriteTransaction<T>(work: () => T): T {
  return getDatabase().transaction(work).immediate();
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

/** The organization of each of these tasks that still has a row: a deleted task has none and is left out. */
export function taskOrgsOf(taskIds: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < taskIds.length; i += 500) {
    const chunk = taskIds.slice(i, i + 500);
    const rows = getDatabase()
      .prepare(`SELECT id, org_id FROM tasks WHERE id IN (${chunk.map(() => '?').join(', ')})`)
      .all(...chunk) as Array<{ id: string; org_id: string }>;
    for (const row of rows) out.set(row.id, row.org_id);
  }
  return out;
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
  evidence: string | null;
  rule_state: RuleState;
  model: string;
}

/** Record that these runs wait for `batchId`, with what was sent for each. One transaction. */
export function markSubmitted(batchId: string, sends: PendingSend[], nowIso: string): void {
  const db = getDatabase();
  const update = db.prepare(`
    UPDATE run_reading_queue
    SET batch_id = ?, pending_identity = ?, pending_pack = ?, pending_names = ?, pending_evidence = ?, pending_rule_state = ?, pending_model = ?, submitted_at = ?
    WHERE task_id = ? AND batch_id IS NULL
  `);
  db.transaction(() => {
    for (const s of sends) update.run(batchId, s.identity, s.pack, s.names, s.evidence, s.rule_state, s.model, nowIso, s.task_id);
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
        batch_id = NULL, pending_identity = NULL, pending_pack = NULL, pending_names = NULL, pending_evidence = NULL,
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

// ---------------------------------------------------------------------------
// Proposals and their reviews (the Proposals tab). A review is a reviewer's
// judgment of what a reading proposes; nothing reads it to decide a verdict.
// ---------------------------------------------------------------------------

export type ProposalJudgment = 'right' | 'wrong';

export interface ReviewRow {
  id: number;
  reading_id: number;
  task_id: string;
  org_id: string | null;
  judgment: ProposalJudgment;
  note: string | null;
  proposal_kind: string;
  check_status: string;
  check_from: string | null;
  check_to: string | null;
  /** 1 when the proposal passed the check and is toward more protection than the rules gave. */
  toward_more: number;
  reviewed_by: string;
  reviewed_by_name: string | null;
  reviewed_at: string;
}

export interface ProposalFilter {
  /** The caller's organization; undefined reads every organization's. */
  org: string | undefined;
  state: 'waiting' | 'reviewed' | 'all';
  check: 'accepted' | 'dropped' | 'all';
  limit: number;
  offset: number;
}

/** What a list of proposals needs of a reading: never the whole pack. Texts are in stand-ins. */
export interface ProposalListRow {
  id: number;
  task_id: string;
  org_id: string | null;
  model: string;
  served_by: string | null;
  rule_state: RuleState;
  created_at: string;
  checked: string | null;
  names: string;
  kind: string | null;
  stage: number | null;
  weaker_to: string | null;
  test: string | null;
  host: string | null;
  judgment: ProposalJudgment | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
}

/**
 * The readings a reviewer looks at: a run's latest reading, when it proposes a
 * change. A reading the run has a later one for was made on earlier evidence
 * and is no longer listed. `checked` is written by this server, so its status
 * is what the filter reads, never the model's own words. Stored JSON is read
 * through `CASE WHEN json_valid(…)`: `json_extract` throws on text that is not
 * JSON, and one damaged row must not take the list down (SQLite promises the
 * order of evaluation inside a CASE, not across an AND).
 */
const PROPOSAL_WHERE = `
  r.status = 'read'
  AND CASE WHEN json_valid(r.checked) THEN json_extract(r.checked, '$.status') END IN (%CHECKS%)
  AND CASE WHEN json_valid(r.answer) THEN json_extract(r.answer, '$.proposal.kind') END IN ('stopped_by_control', 'alert_detected', 'weaker')
  AND r.id = (SELECT MAX(l.id) FROM run_readings l WHERE l.task_id = r.task_id AND l.status = 'read')
`;

function proposalWhere(f: Pick<ProposalFilter, 'org' | 'state' | 'check'>): { sql: string; args: string[] } {
  const checks = f.check === 'all' ? "'accepted', 'dropped'" : `'${f.check === 'accepted' ? 'accepted' : 'dropped'}'`;
  let sql = PROPOSAL_WHERE.replace('%CHECKS%', checks);
  const args: string[] = [];
  if (f.org) {
    sql += ' AND r.org_id = ?';
    args.push(f.org);
  }
  if (f.state === 'waiting') sql += ' AND v.id IS NULL';
  if (f.state === 'reviewed') sql += ' AND v.id IS NOT NULL';
  return { sql, args };
}

export function listProposals(f: ProposalFilter): { rows: ProposalListRow[]; total: number } {
  const db = getDatabase();
  const where = proposalWhere(f);
  const from = 'FROM run_readings r LEFT JOIN run_proposal_reviews v ON v.reading_id = r.id WHERE';
  const total = (db.prepare(`SELECT COUNT(*) AS n ${from} ${where.sql}`).get(...where.args) as { n: number }).n;
  // The pack is read for the rows of this page only: a row holds everything that was sent.
  const rows = db.prepare(`
    SELECT r.id, r.task_id, r.org_id, r.model, r.served_by, r.rule_state, r.created_at, r.checked, r.names,
      CASE WHEN json_valid(r.answer) THEN json_extract(r.answer, '$.proposal.kind') END AS kind,
      CASE WHEN json_valid(r.answer) THEN json_extract(r.answer, '$.proposal.stage') END AS stage,
      CASE WHEN json_valid(r.answer) THEN json_extract(r.answer, '$.proposal.weaker_to') END AS weaker_to,
      CASE WHEN json_valid(r.pack) THEN json_extract(r.pack, '$.run.test') END AS test,
      CASE WHEN json_valid(r.pack) THEN json_extract(r.pack, '$.run.host') END AS host,
      v.judgment, v.reviewed_by_name, v.reviewed_at
    ${from} ${where.sql}
    ORDER BY r.id DESC LIMIT ? OFFSET ?
  `).all(...where.args, f.limit, f.offset) as ProposalListRow[];
  return { rows, total };
}

/** One stored reading by id, whatever its status. */
export function readingById(id: number): ReadingRow | null {
  return (getDatabase().prepare('SELECT * FROM run_readings WHERE id = ?').get(id) as ReadingRow | undefined) ?? null;
}

/** Whether this is its run's latest reading: a later one was made on newer evidence. */
export function isLatestRead(readingId: number, taskId: string): boolean {
  const latest = getDatabase().prepare("SELECT MAX(id) AS id FROM run_readings WHERE task_id = ? AND status = 'read'").get(taskId) as { id: number | null };
  return latest.id === readingId;
}

/**
 * Whether anything was asked about this run on other evidence after this
 * reading: a later reading, a later request that was refused or failed on
 * another identity, or a request waiting in a batch. Stricter than
 * `isLatestRead`, for a confirmation: a refusal on newer evidence leaves this
 * reading the newest one made, and still says the evidence has changed.
 */
export function evidenceMovedOn(row: Pick<ReadingRow, 'id' | 'task_id' | 'identity'>): boolean {
  const db = getDatabase();
  const later = db.prepare(
    "SELECT 1 FROM run_readings WHERE task_id = ? AND id > ? AND (status = 'read' OR identity != ?) LIMIT 1",
  ).get(row.task_id, row.id, row.identity);
  if (later) return true;
  const waiting = db.prepare(
    'SELECT 1 FROM run_reading_queue WHERE task_id = ? AND pending_identity IS NOT NULL AND pending_identity != ?',
  ).get(row.task_id, row.identity);
  return waiting !== undefined;
}

export function reviewOf(readingId: number): ReviewRow | null {
  return (getDatabase().prepare('SELECT * FROM run_proposal_reviews WHERE reading_id = ?').get(readingId) as ReviewRow | undefined) ?? null;
}

export type NewReview = Omit<ReviewRow, 'id'>;

/** Record a judgment. A second one on the same reading replaces the first: the row is what the reviewers think now. */
export function saveReview(r: NewReview): void {
  getDatabase().prepare(`
    INSERT INTO run_proposal_reviews (reading_id, task_id, org_id, judgment, note, proposal_kind, check_status, check_from, check_to,
      toward_more, reviewed_by, reviewed_by_name, reviewed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(reading_id) DO UPDATE SET judgment = excluded.judgment, note = excluded.note,
      reviewed_by = excluded.reviewed_by, reviewed_by_name = excluded.reviewed_by_name, reviewed_at = excluded.reviewed_at
  `).run(r.reading_id, r.task_id, r.org_id, r.judgment, r.note, r.proposal_kind, r.check_status, r.check_from, r.check_to,
    r.toward_more, r.reviewed_by, r.reviewed_by_name, r.reviewed_at);
}

export interface ProposalCounts {
  /** Proposals nobody has judged yet, by what the console's check made of them. */
  waiting: { accepted: number; dropped: number };
  /** Judgments recorded, all time: they outlive the readings. */
  reviewed: { right: number; wrong: number };
  /** Of those, the proposals that passed the check toward more protection: the ones a wrong answer matters most for. */
  toward_more: { right: number; wrong: number };
}

export function proposalCounts(org: string | undefined): ProposalCounts {
  const db = getDatabase();
  const waiting = (check: 'accepted' | 'dropped'): number => {
    const where = proposalWhere({ org, state: 'waiting', check });
    return (db.prepare(`SELECT COUNT(*) AS n FROM run_readings r LEFT JOIN run_proposal_reviews v ON v.reading_id = r.id WHERE ${where.sql}`)
      .get(...where.args) as { n: number }).n;
  };
  const counts: ProposalCounts = {
    waiting: { accepted: waiting('accepted'), dropped: waiting('dropped') },
    reviewed: { right: 0, wrong: 0 },
    toward_more: { right: 0, wrong: 0 },
  };
  const rows = db.prepare(`
    SELECT judgment, toward_more, COUNT(*) AS n FROM run_proposal_reviews ${org ? 'WHERE org_id = ?' : ''} GROUP BY judgment, toward_more
  `).all(...(org ? [org] : [])) as Array<{ judgment: string; toward_more: number; n: number }>;
  for (const r of rows) {
    if (r.judgment !== 'right' && r.judgment !== 'wrong') continue;
    counts.reviewed[r.judgment] += r.n;
    if (r.toward_more === 1) counts.toward_more[r.judgment] += r.n;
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

// ---------------------------------------------------------------------------
// Confirmed overrides: a proposal a person confirmed, with the reason they
// gave and a copy of what they were shown. The row is the record. It is never
// deleted, and never written or removed by anything but a person's action.
// ---------------------------------------------------------------------------

export interface OverrideRow {
  id: number;
  task_id: string;
  org_id: string | null;
  /** Where the override came from: a reading's proposal a person confirmed, or a person's change by hand. */
  source: OverrideSource;
  /** The reading the proposal came from (deleted after 90 days; the snapshot is what stays); 0 for a change by hand. */
  reading_id: number;
  kind: string;
  /** The stage the override is about; 0 for the run as a whole. */
  stage: number;
  /** The stage's control id in the run's result, for a stage override. */
  control_id: string | null;
  from_state: RuleState;
  to_state: RuleState;
  reason: string;
  test: string;
  host: string;
  /** What the person was shown, as JSON, real names put back. */
  snapshot: string;
  confirmed_by: string;
  confirmed_by_name: string | null;
  confirmed_at: string;
  revoked_by: string | null;
  revoked_by_name: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  /** Where the override stands on its run's result documents; null on a row no projection was asked for. */
  projection_state: ProjectionState | null;
  /** The run's result documents and exit codes the override was confirmed on, as JSON. */
  projection_docs: string | null;
  /** When `projection_state` last changed. */
  projection_at: string | null;
  /** When the documents were looked at again after the write; null until then. */
  projection_verified_at: string | null;
}

/**
 * `pending`: confirmed, its fields not yet on the documents. `applied`: on
 * them. `stale`: the run's result is no longer the one confirmed, so the
 * override is on record and not in effect. `removing`: revoked, its fields not
 * yet taken off. `removed`: taken off.
 */
export type ProjectionState = 'pending' | 'applied' | 'stale' | 'removing' | 'removed';

/** `reading`: a reading's proposal a person confirmed. `manual`: a person changed the verdict by hand. */
export type OverrideSource = 'reading' | 'manual';

/** A change by hand has no reading: no reading has this id, as ids start at 1. */
export const NO_READING = 0;

export type NewOverride = Omit<OverrideRow,
  'id' | 'revoked_by' | 'revoked_by_name' | 'revoked_at' | 'revoke_reason' | 'projection_state' | 'projection_at' | 'projection_verified_at'>;

export function insertOverride(o: NewOverride): number {
  // Said here as well as in the routes: no caller writes a row of a source this install has switched off.
  if (o.source === 'manual' ? !manualOverridesAvailable() : !confirmationAvailable()) {
    throw new Error(o.source === 'manual' ? MANUAL_OFF : 'Confirming proposals is not switched on for this install');
  }
  if ((o.source === 'manual') !== (o.reading_id === NO_READING)) throw new Error('An override by hand has no reading, and a confirmed proposal has one');
  const info = getDatabase().prepare(`
    INSERT INTO run_verdict_overrides (source, task_id, org_id, reading_id, kind, stage, control_id, from_state, to_state, reason, test, host,
      snapshot, confirmed_by, confirmed_by_name, confirmed_at, projection_state, projection_docs, projection_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(o.source, o.task_id, o.org_id, o.reading_id, o.kind, o.stage, o.control_id, o.from_state, o.to_state, o.reason, o.test, o.host,
    o.snapshot, o.confirmed_by, o.confirmed_by_name, o.confirmed_at, o.projection_docs, o.confirmed_at);
  return Number(info.lastInsertRowid);
}

/**
 * Record where an override stands on its documents. Only from one of the
 * states in `from`, so a writer that lost a race changes nothing: an override
 * revoked meanwhile is never marked applied. A new state has not been looked
 * back at yet.
 */
export function setProjectionState(id: number, to: ProjectionState, from: readonly ProjectionState[], atIso: string): boolean {
  const info = getDatabase().prepare(`
    UPDATE run_verdict_overrides SET projection_state = ?, projection_at = ?, projection_verified_at = NULL
    WHERE id = ? AND projection_state IN (${from.map(() => '?').join(', ')})
  `).run(to, atIso, id, ...from);
  return info.changes === 1;
}

/**
 * Overrides whose documents still have to be written (`pending`) or cleared
 * (`removing`), the one waiting longest first. One state per call: a queue of
 * writes that keep failing must never hold up a revocation, or the other way.
 */
export function overridesToProject(state: 'pending' | 'removing', limit: number): OverrideRow[] {
  return getDatabase().prepare(`
    SELECT * FROM run_verdict_overrides WHERE projection_state = ? ORDER BY projection_at ASC, id ASC LIMIT ?
  `).all(state, limit) as OverrideRow[];
}

/** Send an override whose write or clearing failed to the back of its queue, so the ones behind it get their turn. */
export function deferProjection(id: number, atIso: string): void {
  getDatabase().prepare(`
    UPDATE run_verdict_overrides SET projection_at = ? WHERE id = ? AND projection_state IN ('pending', 'removing')
  `).run(atIso, id);
}

/**
 * Overrides due a look at their documents: written or cleared before
 * `beforeIso` and not looked at since, and written ones last looked at before
 * `againBeforeIso`. A written lowering (`weaker`) confirmed since
 * `lowering.confirmedSinceIso` is due sooner, when last looked at before
 * `lowering.againBeforeIso`: it sets evidence aside, and an EDR can still add
 * evidence to a run for days. The one not looked at for longest first.
 */
export function overridesToVerify(
  beforeIso: string,
  againBeforeIso: string,
  limit: number,
  lowering: { againBeforeIso: string; confirmedSinceIso: string },
): OverrideRow[] {
  return getDatabase().prepare(`
    SELECT * FROM run_verdict_overrides
    WHERE (projection_state IN ('applied', 'removed') AND projection_verified_at IS NULL AND projection_at <= ?)
       OR (projection_state = 'applied' AND projection_verified_at IS NOT NULL AND projection_verified_at <= ?)
       OR (projection_state = 'applied' AND kind = 'weaker' AND projection_verified_at IS NOT NULL AND projection_verified_at <= ? AND confirmed_at >= ?)
    ORDER BY COALESCE(projection_verified_at, projection_at) ASC, id ASC LIMIT ?
  `).all(beforeIso, againBeforeIso, lowering.againBeforeIso, lowering.confirmedSinceIso, limit) as OverrideRow[];
}

/**
 * Record that an override's documents were looked at and found as its row
 * says. Only while the row is still the one that was looked at: a revocation
 * that landed meanwhile must get its own look.
 */
export function markProjectionVerified(row: Pick<OverrideRow, 'id' | 'projection_state' | 'projection_at'>, atIso: string): boolean {
  const info = getDatabase().prepare(`
    UPDATE run_verdict_overrides SET projection_verified_at = ? WHERE id = ? AND projection_state IS ? AND projection_at IS ?
  `).run(atIso, row.id, row.projection_state, row.projection_at);
  return info.changes === 1;
}

/** Where an override this database has a row for stands. */
export interface OverrideStanding { inEffect: boolean; projection_docs: string | null }

/**
 * Of these override ids, the ones this database has a row for: whether each is
 * in effect (not revoked, and written or about to be; a stale one is not) and
 * the documents it was confirmed on. An id with no row is not in the answer.
 */
export function overrideStanding(ids: readonly number[]): Map<number, OverrideStanding> {
  const out = new Map<number, OverrideStanding>();
  const db = getDatabase();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = db.prepare(`
      SELECT id, revoked_at, projection_state, projection_docs FROM run_verdict_overrides WHERE id IN (${chunk.map(() => '?').join(', ')})
    `).all(...chunk) as Array<Pick<OverrideRow, 'id' | 'revoked_at' | 'projection_state' | 'projection_docs'>>;
    for (const r of rows) {
      const inEffect = r.revoked_at === null && (r.projection_state === 'pending' || r.projection_state === 'applied');
      out.set(r.id, { inEffect, projection_docs: r.projection_docs });
    }
  }
  return out;
}

/** Of these override ids, the ones in effect. An id that names no row is not one, nor is a stale override. */
export function overridesInEffect(ids: readonly number[]): Set<number> {
  return new Set([...overrideStanding(ids)].filter(([, s]) => s.inEffect).map(([id]) => id));
}

export function overrideById(id: number): OverrideRow | null {
  return (getDatabase().prepare('SELECT * FROM run_verdict_overrides WHERE id = ?').get(id) as OverrideRow | undefined) ?? null;
}

/** The run's override in effect: at most one, held by a unique index. */
export function activeOverrideOf(taskId: string): OverrideRow | null {
  return (getDatabase().prepare('SELECT * FROM run_verdict_overrides WHERE task_id = ? AND revoked_at IS NULL').get(taskId) as OverrideRow | undefined) ?? null;
}

/** Revoke an override that is still in effect. False when it was revoked already: the first revocation stands. */
export function revokeOverride(id: number, by: { userId: string; name: string | null; atIso: string; reason: string }): boolean {
  const info = getDatabase().prepare(`
    UPDATE run_verdict_overrides SET revoked_by = ?, revoked_by_name = ?, revoked_at = ?, revoke_reason = ?,
      projection_state = 'removing', projection_at = ?, projection_verified_at = NULL
    WHERE id = ? AND revoked_at IS NULL
  `).run(by.userId, by.name, by.atIso, by.reason, by.atIso, id);
  return info.changes === 1;
}

export interface OverrideFilter {
  /** The caller's organization; undefined reads every organization's. */
  org: string | undefined;
  state: 'active' | 'revoked' | 'all';
  limit: number;
  offset: number;
}

/** Everything of an override but the snapshot and the documents it was confirmed on, which only one override's own work reads. */
export type OverrideListRow = Omit<OverrideRow, 'snapshot' | 'projection_docs'>;

export function listOverrides(f: OverrideFilter): { rows: OverrideListRow[]; total: number } {
  const db = getDatabase();
  const conditions: string[] = [];
  const args: string[] = [];
  if (f.org) {
    conditions.push('org_id = ?');
    args.push(f.org);
  }
  if (f.state === 'active') conditions.push('revoked_at IS NULL');
  if (f.state === 'revoked') conditions.push('revoked_at IS NOT NULL');
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM run_verdict_overrides ${where}`).get(...args) as { n: number }).n;
  const rows = db.prepare(`
    SELECT id, source, task_id, org_id, reading_id, kind, stage, control_id, from_state, to_state, reason, test, host,
      confirmed_by, confirmed_by_name, confirmed_at, revoked_by, revoked_by_name, revoked_at, revoke_reason,
      projection_state, projection_at, projection_verified_at
    FROM run_verdict_overrides ${where} ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(...args, f.limit, f.offset) as OverrideListRow[];
  return { rows, total };
}
