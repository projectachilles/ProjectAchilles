import Database from 'better-sqlite3';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { backfillScheduleRuns } from './scheduleRunBackfill.js';

const DATA_DIR = path.join(os.homedir(), '.projectachilles');
const DB_PATH = path.join(DATA_DIR, 'agents.db');

let db: Database.Database | null = null;

/**
 * A set-up that failed is not tried again for this long; calls in between get
 * the same error at once. Without it every request on a database that cannot
 * be set up would run the whole set-up again, up to the 5 s busy timeout each.
 */
const SETUP_RETRY_MS = 5_000;
let setupFailure: { at: number; error: unknown } | null = null;

let walCheckpointTimer: ReturnType<typeof setInterval> | null = null;

export function getDatabase(): Database.Database {
  if (db) return db;
  if (setupFailure && Date.now() - setupFailure.at < SETUP_RETRY_MS) throw setupFailure.error;

  fs.mkdirSync(DATA_DIR, { recursive: true });

  // Kept only once the schema is set up. A handle whose set-up failed is
  // closed and a later call starts again: kept, it would be handed to every
  // later caller with the migrations after the failed one never run.
  const handle = new Database(DB_PATH);
  try {
    handle.pragma('journal_mode = WAL');
    handle.pragma('foreign_keys = ON');
    handle.pragma('busy_timeout = 5000');
    handle.pragma('synchronous = NORMAL');
    handle.pragma('cache_size = -20000');
    handle.pragma('temp_store = MEMORY');

    initializeTables(handle);
  } catch (err) {
    setupFailure = { at: Date.now(), error: err };
    try {
      handle.close();
    } catch {
      // the set-up error is the one to report
    }
    throw err;
  }
  setupFailure = null;
  db = handle;

  // Periodically checkpoint the WAL to prevent unbounded growth.
  // Under sustained load (agent heartbeats + task polling), overlapping
  // read transactions can prevent automatic checkpointing, causing the
  // WAL to grow and degrade read performance.
  if (!walCheckpointTimer) {
    walCheckpointTimer = setInterval(() => {
      try {
        db?.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Non-fatal — checkpoint may fail if readers are active
      }
    }, 5 * 60 * 1000); // every 5 minutes
    walCheckpointTimer.unref(); // don't keep the process alive
  }

  return db;
}

/**
 * Apply the full schema (CREATE TABLEs + every additive ALTER + CHECK-constraint
 * migrations) to the given database. Exported so test helpers can run the same
 * code path tests will exercise in production — schema duplication caused a
 * silent migration-drop incident in PR #181 where 1100+ tests passed against
 * a fabricated test schema while production migration code was missing.
 */
export function initializeTables(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      hostname TEXT NOT NULL,
      os TEXT NOT NULL CHECK(os IN ('windows', 'linux', 'darwin')),
      arch TEXT NOT NULL CHECK(arch IN ('amd64', 'arm64')),
      agent_version TEXT NOT NULL,
      api_key_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled', 'decommissioned', 'uninstalled')),
      last_heartbeat TEXT,
      last_heartbeat_data TEXT,
      enrolled_at TEXT NOT NULL,
      enrolled_by TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS enrollment_tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      org_id TEXT NOT NULL,
      created_by TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      max_uses INTEGER NOT NULL DEFAULT 1,
      use_count INTEGER NOT NULL DEFAULT 0,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- 'execute_command' is included in the CHECK so fresh installs don't
    -- trigger migrateExecuteCommandType() table recreation. The migration
    -- still runs on legacy DBs whose CHECK predates this entry (it reads
    -- this definition from sqlite_master to tell).
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      org_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('execute_test', 'update_agent', 'uninstall', 'execute_command')),
      priority INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'assigned', 'downloading', 'executing', 'completed', 'failed', 'expired')),
      payload TEXT NOT NULL,
      result TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      assigned_at TEXT,
      completed_at TEXT,
      ttl INTEGER NOT NULL DEFAULT 604800,
      created_by TEXT,
      FOREIGN KEY (agent_id) REFERENCES agents(id)
    );

    CREATE TABLE IF NOT EXISTS agent_versions (
      version TEXT NOT NULL,
      os TEXT NOT NULL CHECK(os IN ('windows', 'linux', 'darwin')),
      arch TEXT NOT NULL CHECK(arch IN ('amd64', 'arm64')),
      binary_path TEXT NOT NULL,
      binary_sha256 TEXT NOT NULL,
      binary_size INTEGER NOT NULL,
      release_notes TEXT,
      mandatory INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (version, os, arch)
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      name TEXT,
      agent_ids TEXT NOT NULL,
      org_id TEXT NOT NULL,
      test_uuid TEXT NOT NULL,
      test_name TEXT NOT NULL,
      binary_name TEXT NOT NULL,
      execution_timeout INTEGER NOT NULL DEFAULT 300,
      priority INTEGER NOT NULL DEFAULT 1,
      metadata TEXT NOT NULL DEFAULT '{}',
      schedule_type TEXT NOT NULL CHECK(schedule_type IN ('once','daily','weekly','monthly')),
      schedule_config TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      next_run_at TEXT,
      last_run_at TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed','deleted')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      agent_next_runs TEXT DEFAULT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_schedules_status_next_run ON schedules(status, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_schedules_org ON schedules(org_id);

    CREATE INDEX IF NOT EXISTS idx_agents_org ON agents(org_id);
    CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_org ON tasks(org_id);
    CREATE INDEX IF NOT EXISTS idx_enrollment_tokens_org ON enrollment_tokens(org_id);

    CREATE TABLE IF NOT EXISTS heartbeat_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      cpu_percent REAL,
      memory_mb REAL,
      disk_free_mb REAL,
      uptime_seconds INTEGER,
      FOREIGN KEY (agent_id) REFERENCES agents(id)
    );
    CREATE INDEX IF NOT EXISTS idx_hb_hist_agent_ts ON heartbeat_history(agent_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_hb_hist_ts ON heartbeat_history(timestamp);

    CREATE TABLE IF NOT EXISTS agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN (
        'enrolled','went_offline','came_online','task_failed',
        'task_completed','version_updated','key_rotated',
        'key_rotation_cancelled','status_changed','decommissioned'
      )),
      details TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (agent_id) REFERENCES agents(id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_events_agent_ts ON agent_events(agent_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_agent_events_created ON agent_events(created_at);
    -- Each agent's newest went_offline, which retention keeps (retention.service.ts).
    -- Without it pruneAgentEvents walks every event of each agent it checks.
    CREATE INDEX IF NOT EXISTS idx_agent_events_went_offline ON agent_events(agent_id, created_at) WHERE event_type = 'went_offline';

    CREATE TABLE IF NOT EXISTS run_notices (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('run','day')),
      state TEXT NOT NULL CHECK(state IN ('pending','sent','not_delivered','overridden','skipped')),
      source_type TEXT NOT NULL,
      schedule_ids TEXT NOT NULL DEFAULT '[]',
      schedule_id TEXT,
      window_date TEXT,
      timezone TEXT NOT NULL,
      announced_agent_ids TEXT NOT NULL DEFAULT '[]',
      day_window_start TEXT,
      day_window_end TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      recipients TEXT NOT NULL DEFAULT '[]',
      accepted TEXT NOT NULL DEFAULT '[]',
      rejected TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      claim_at TEXT,
      sent_at TEXT,
      release_at TEXT,
      pickup_deadline TEXT,
      window_end TEXT,
      override_by TEXT,
      override_reason TEXT,
      override_at TEXT,
      skip_reason TEXT,
      finished_sent_at TEXT,
      finished_attempts INTEGER NOT NULL DEFAULT 0,
      slack_failure_alerted INTEGER NOT NULL DEFAULT 0,
      slack_not_delivered_alerted INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      org_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_run_notices_state ON run_notices(state);

    CREATE TABLE IF NOT EXISTS notice_digests (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      digest_date TEXT NOT NULL,
      run_date TEXT NOT NULL,
      timezone TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('sending','sent','failed','empty')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      occurrence_count INTEGER NOT NULL DEFAULT 0,
      host_count INTEGER NOT NULL DEFAULT 0,
      recipients TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT,
      claim_at TEXT,
      last_attempt_at TEXT,
      UNIQUE(org_id, digest_date)
    );

    CREATE TABLE IF NOT EXISTS campaigns (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      framework_label TEXT,
      test_uuids TEXT NOT NULL,
      agent_ids TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(org_id, name)
    );
    -- No FK to campaigns: runs (evidence) survive campaign deletion.
    CREATE TABLE IF NOT EXISTS campaign_runs (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      org_id TEXT NOT NULL,
      started_by TEXT NOT NULL,
      started_at TEXT NOT NULL,
      notice_id TEXT,
      snapshot TEXT NOT NULL,
      task_count INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_runs_campaign ON campaign_runs(campaign_id, started_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_run_notices_day ON run_notices(schedule_id, window_date) WHERE kind = 'day';
  `);

  // Migration: run_notices.last_attempt_at (send retry backoff). run_notices is
  // never recreated by a later migration, so a plain ADD COLUMN is enough.
  const noticeCols = new Set(
    (database.prepare(`PRAGMA table_info(run_notices)`).all() as { name: string }[]).map((c) => c.name),
  );
  if (!noticeCols.has('last_attempt_at')) {
    addColumn(database, 'ALTER TABLE run_notices ADD COLUMN last_attempt_at TEXT');
  }
  // Migration: run_notices.org_id, the org of the tasks a notice gates (Ruling
  // R20: notices are per org). NULL for notices created before this column.
  if (!noticeCols.has('org_id')) {
    addColumn(database, 'ALTER TABLE run_notices ADD COLUMN org_id TEXT');
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_run_notices_org_state ON run_notices(org_id, state)');

  // Migration: add process metrics columns to heartbeat_history
  const hbCols = database.prepare(`PRAGMA table_info(heartbeat_history)`).all() as { name: string }[];
  const hbColNames = new Set(hbCols.map((c) => c.name));
  if (!hbColNames.has('process_cpu_percent')) {
    addColumn(database, 'ALTER TABLE heartbeat_history ADD COLUMN process_cpu_percent REAL');
  }
  if (!hbColNames.has('process_memory_mb')) {
    addColumn(database, 'ALTER TABLE heartbeat_history ADD COLUMN process_memory_mb REAL');
  }
  if (!hbColNames.has('total_memory_mb')) {
    addColumn(database, 'ALTER TABLE heartbeat_history ADD COLUMN total_memory_mb REAL');
  }

  // Migration: add notes columns to tasks table
  const columns = database.prepare(`PRAGMA table_info(tasks)`).all() as { name: string }[];
  const colNames = new Set(columns.map((c) => c.name));
  if (!colNames.has('notes')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN notes TEXT DEFAULT NULL`);
  }
  if (!colNames.has('notes_history')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN notes_history TEXT DEFAULT '[]'`);
  }
  if (!colNames.has('target_index')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN target_index TEXT DEFAULT NULL`);
  }
  if (!colNames.has('batch_id')) {
    addColumn(database, "ALTER TABLE tasks ADD COLUMN batch_id TEXT");
    database.exec("UPDATE tasks SET batch_id = id WHERE batch_id IS NULL");
    database.exec("CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id)");
  }
  if (!colNames.has('notice_id')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN notice_id TEXT DEFAULT NULL`);
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_tasks_notice ON tasks(notice_id)');
  if (!colNames.has('campaign_run_id')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN campaign_run_id TEXT DEFAULT NULL`);
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_tasks_campaign_run ON tasks(campaign_run_id)');
  // Retention: marks results whose bulky output was compacted (see retention.service.ts).
  if (!colNames.has('result_compacted_at')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN result_compacted_at TEXT DEFAULT NULL`);
  }
  database.exec(
    'CREATE INDEX IF NOT EXISTS idx_tasks_compactable ON tasks(completed_at) WHERE result_compacted_at IS NULL',
  );
  // Tasks page 7-day scans (outcomeWindowSql: status IN (...) AND completed_at > ...),
  // run on every metrics poll and by the grouped-list breakdown filter.
  database.exec('CREATE INDEX IF NOT EXISTS idx_tasks_outcome_window ON tasks(status, completed_at)');
  // The Tasks activity strip (30 days by creation time) and a day selected on it (the grouped list's from/to).
  database.exec('CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at)');

  // Migration: add api_key_rotated_at column to agents table
  const agentCols = database.prepare(`PRAGMA table_info(agents)`).all() as { name: string }[];
  const agentColNames = new Set(agentCols.map((c) => c.name));
  if (!agentColNames.has('api_key_rotated_at')) {
    addColumn(database, `ALTER TABLE agents ADD COLUMN api_key_rotated_at TEXT DEFAULT NULL`);
  }

  // Migration: add pending key rotation columns for zero-downtime rotation
  if (!agentColNames.has('pending_api_key_hash')) {
    addColumn(database, `ALTER TABLE agents ADD COLUMN pending_api_key_hash TEXT DEFAULT NULL`);
  }
  if (!agentColNames.has('pending_api_key_encrypted')) {
    addColumn(database, `ALTER TABLE agents ADD COLUMN pending_api_key_encrypted TEXT DEFAULT NULL`);
  }
  if (!agentColNames.has('key_rotation_initiated_at')) {
    addColumn(database, `ALTER TABLE agents ADD COLUMN key_rotation_initiated_at TEXT DEFAULT NULL`);
  }

  // Migration: add target_index to schedules table
  const scheduleCols = database.prepare(`PRAGMA table_info(schedules)`).all() as { name: string }[];
  const scheduleColNames = new Set(scheduleCols.map((c) => c.name));
  if (!scheduleColNames.has('target_index')) {
    addColumn(database, `ALTER TABLE schedules ADD COLUMN target_index TEXT DEFAULT NULL`);
  }

  // Migration: add agent_next_runs (per-machine randomization) to schedules table
  if (!scheduleColNames.has('agent_next_runs')) {
    addColumn(database, `ALTER TABLE schedules ADD COLUMN agent_next_runs TEXT DEFAULT NULL`);
  }

  // Migration: add signed column to agent_versions table
  const versionCols = database.prepare(`PRAGMA table_info(agent_versions)`).all() as { name: string }[];
  const versionColNames = new Set(versionCols.map((c) => c.name));
  if (!versionColNames.has('signed')) {
    addColumn(database, `ALTER TABLE agent_versions ADD COLUMN signed INTEGER DEFAULT 0`);
  }
  if (!versionColNames.has('binary_signature')) {
    addColumn(database, `ALTER TABLE agent_versions ADD COLUMN binary_signature TEXT DEFAULT NULL`);
  }
  if (!versionColNames.has('signer_subject')) {
    addColumn(database, `ALTER TABLE agent_versions ADD COLUMN signer_subject TEXT DEFAULT NULL`);
  }
  // SHA-256 fingerprint of the certificate a signed Windows binary carries
  // (the management-tool install script pins it). NULL on older rows is
  // filled in by listVersions().
  if (!versionColNames.has('signer_fingerprint')) {
    addColumn(database, `ALTER TABLE agent_versions ADD COLUMN signer_fingerprint TEXT DEFAULT NULL`);
  }

  // Migrations that widen a CHECK. SQLite has no ALTER COLUMN, so each one
  // recreates its table when the definition lacks a value (recreateIfOutdated).
  // agents: os 'darwin', status 'uninstalled'. agent_versions: os 'darwin'.
  migrateAgentsChecks(database);
  migrateAgentVersionsOs(database);

  // Migration: expand tasks.type CHECK constraint to include 'execute_command'.
  migrateExecuteCommandType(database);

  // Migration: expand agent_events.event_type CHECK to include
  // 'key_rotation_cancelled'.
  migrateKeyRotationCancelledEvent(database);

  // OIDC sign-in: users seen at the provider and their server-side sessions.
  // A session row holds only the SHA-256 of the browser's cookie value.
  database.exec(`
    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      oid TEXT,
      tid TEXT,
      role TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      validated_at TEXT NOT NULL,
      refresh_token_enc TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      refresh_claim_at TEXT,
      refresh_failed_at TEXT,
      UNIQUE(issuer, subject)
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS auth_break_glass_tokens (
      token_hash TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auth_break_glass_expires ON auth_break_glass_tokens(expires_at);
  `);

  // Migration: auth_users.refresh_claim_at and refresh_failed_at, which the
  // hourly check of a user with the provider uses to coordinate (when a check
  // was claimed, when the last one failed). A sign-in clears both.
  const authUserCols = new Set(
    (database.prepare(`PRAGMA table_info(auth_users)`).all() as { name: string }[]).map((c) => c.name),
  );
  if (!authUserCols.has('refresh_claim_at')) {
    addColumn(database, 'ALTER TABLE auth_users ADD COLUMN refresh_claim_at TEXT');
  }
  if (!authUserCols.has('refresh_failed_at')) {
    addColumn(database, 'ALTER TABLE auth_users ADD COLUMN refresh_failed_at TEXT');
  }

  // CLI auth tables — device authorization flow for headless CLI login
  database.exec(`
    CREATE TABLE IF NOT EXISTS cli_auth_codes (
      device_code_hash TEXT PRIMARY KEY,
      user_code TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      verified_at TEXT,
      user_id TEXT,
      org_id TEXT,
      role TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_cli_auth_codes_user_code ON cli_auth_codes(user_code);
    CREATE INDEX IF NOT EXISTS idx_cli_auth_codes_expires ON cli_auth_codes(expires_at);

    CREATE TABLE IF NOT EXISTS cli_refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      org_id TEXT NOT NULL,
      role TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_cli_refresh_expires ON cli_refresh_tokens(expires_at);
    CREATE INDEX IF NOT EXISTS idx_cli_refresh_user ON cli_refresh_tokens(user_id);

    -- When a user's CLI sessions were last ended (user removed, role changed).
    -- CLI access tokens issued at or before revoked_at are refused.
    CREATE TABLE IF NOT EXISTS cli_session_revocations (
      user_id TEXT PRIMARY KEY,
      revoked_at TEXT NOT NULL
    );
  `);

  // When the CLI sign-in a refresh token belongs to ends (JS ISO string), set
  // once at sign-in and carried over unchanged by every refresh. Rows written
  // before this column existed end 7 days after their created_at.
  const cliRefreshCols = new Set(
    (database.prepare('PRAGMA table_info(cli_refresh_tokens)').all() as { name: string }[]).map((c) => c.name),
  );
  if (!cliRefreshCols.has('session_expires_at')) {
    addColumn(database, 'ALTER TABLE cli_refresh_tokens ADD COLUMN session_expires_at TEXT');
  }

  // API keys — direct bearer credentials for programmatic API access
  database.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'read' CHECK(scope IN ('read','read-write','admin')),
      created_by TEXT NOT NULL,
      org_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    );
  `);

  // Persisted agent-key digests (agentKeyDigest.ts): HMAC-SHA256 of an agent's
  // bearer key, bound to the agents.api_key_hash it passed bcrypt against, so
  // a restart doesn't make every agent re-run a cost-12 bcrypt compare.
  // Deliberately a separate table with no FK: the agents table is recreated
  // by CHECK-constraint migrations (with FKs off), and agents.api_key_hash
  // keeps its meaning, so an older build can ignore this table entirely.
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_key_digests (
      agent_id TEXT PRIMARY KEY,
      api_key_hash TEXT NOT NULL,
      key_digest TEXT NOT NULL,
      verified_at TEXT NOT NULL
    );
  `);

  // Deleted tasks (tasks.service.ts deleteTask). A delete moves the row here
  // instead of discarding it: who deleted it and when, plus the full row as
  // JSON, so a column added to `tasks` later is kept without a migration and
  // the tasks-table recreate migrations never touch this table. Rows here are
  // invisible to every task list; the EDR agent-kill pass still reads them,
  // because a run an EDR stopped stays proven after its row is deleted.
  database.exec(`
    CREATE TABLE IF NOT EXISTS deleted_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      org_id TEXT,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      row TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      deleted_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_deleted_tasks_deleted_at ON deleted_tasks(deleted_at);
    CREATE INDEX IF NOT EXISTS idx_deleted_tasks_agent ON deleted_tasks(agent_id);
  `);

  // Run readings (services/readings/store.ts): a model's reading of one test
  // run, beside the rule verdict. Three tables with no FK, like deleted_tasks:
  // the tasks table is recreated by CHECK-constraint migrations, and a reading
  // outlives a deleted task. `run_readings` keeps every reading made (a run is
  // read again when its evidence changes), `run_reading_queue` one row per run
  // still being watched, `run_reading_meta` what the last pass reported.
  // `run_proposal_reviews` holds what a reviewer made of a reading's proposal
  // (one row per reading; it keeps what the proposal was, so the count outlives
  // the reading, which is deleted after 90 days). A review changes no verdict.
  // `run_verdict_overrides` is the record of a proposal a person confirmed
  // (one in effect per run; rows are never deleted; confirming is off in the
  // code, see `confirmationAvailable`).
  // Nothing here is read by the verdict rules or the score.
  database.exec(`
    CREATE TABLE IF NOT EXISTS run_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      org_id TEXT,
      identity TEXT NOT NULL,
      judge_version TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      served_by TEXT,
      status TEXT NOT NULL,
      detail TEXT,
      rule_state TEXT NOT NULL,
      answer TEXT,
      checked TEXT,
      pack TEXT NOT NULL,
      names TEXT NOT NULL,
      evidence TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      batch INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_run_readings_task ON run_readings(task_id, id);
    CREATE INDEX IF NOT EXISTS idx_run_readings_created ON run_readings(created_at);

    CREATE TABLE IF NOT EXISTS run_reading_queue (
      task_id TEXT PRIMARY KEY,
      org_id TEXT,
      finished_at TEXT NOT NULL,
      next_check_at TEXT NOT NULL,
      checks INTEGER NOT NULL DEFAULT 0,
      settled_identity TEXT,
      failures INTEGER NOT NULL DEFAULT 0,
      batch_id TEXT,
      pending_identity TEXT,
      pending_pack TEXT,
      pending_names TEXT,
      pending_evidence TEXT,
      pending_rule_state TEXT,
      pending_model TEXT,
      submitted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_run_reading_queue_due ON run_reading_queue(next_check_at);
    CREATE INDEX IF NOT EXISTS idx_run_reading_queue_batch ON run_reading_queue(batch_id);

    CREATE TABLE IF NOT EXISTS run_reading_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS run_proposal_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reading_id INTEGER NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      org_id TEXT,
      judgment TEXT NOT NULL,
      note TEXT,
      proposal_kind TEXT NOT NULL,
      check_status TEXT NOT NULL,
      check_from TEXT,
      check_to TEXT,
      toward_more INTEGER NOT NULL DEFAULT 0,
      reviewed_by TEXT NOT NULL,
      reviewed_by_name TEXT,
      reviewed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_run_proposal_reviews_task ON run_proposal_reviews(task_id);

    CREATE TABLE IF NOT EXISTS run_verdict_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      org_id TEXT,
      reading_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      stage INTEGER NOT NULL DEFAULT 0,
      control_id TEXT,
      from_state TEXT NOT NULL,
      to_state TEXT NOT NULL,
      reason TEXT NOT NULL,
      test TEXT NOT NULL DEFAULT '',
      host TEXT NOT NULL DEFAULT '',
      snapshot TEXT NOT NULL,
      confirmed_by TEXT NOT NULL,
      confirmed_by_name TEXT,
      confirmed_at TEXT NOT NULL,
      revoked_by TEXT,
      revoked_by_name TEXT,
      revoked_at TEXT,
      revoke_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_run_verdict_overrides_org ON run_verdict_overrides(org_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_run_verdict_overrides_active ON run_verdict_overrides(task_id) WHERE revoked_at IS NULL;
  `);

  // Migration: where an override stands on its run's result documents
  // (readings/overrideProjection.ts). `projection_state` is what was last
  // asked of Elasticsearch, `projection_docs` the documents and exit codes
  // the override was confirmed on, `projection_verified_at` the one look
  // back after the write.
  const overrideCols = new Set((database.prepare('PRAGMA table_info(run_verdict_overrides)').all() as Array<{ name: string }>).map((c) => c.name));
  for (const column of ['projection_state', 'projection_docs', 'projection_at', 'projection_verified_at']) {
    if (!overrideCols.has(column)) addColumn(database, `ALTER TABLE run_verdict_overrides ADD COLUMN ${column} TEXT DEFAULT NULL`);
  }
  // Migration: where an override came from. `reading` (a reading's proposal a
  // person confirmed, every row before this column) or `manual` (a person
  // changed the verdict by hand; its `reading_id` is 0, as no reading has it).
  if (!overrideCols.has('source')) addColumn(database, "ALTER TABLE run_verdict_overrides ADD COLUMN source TEXT NOT NULL DEFAULT 'reading'");

  // Migration: what the EDRs had reported on a run's result documents when a
  // reading was made (readings/evidenceShown.ts). A confirmed proposal that
  // takes protection away covers that list and no more; a reading without it
  // cannot be confirmed that way.
  const readingCols = new Set((database.prepare('PRAGMA table_info(run_readings)').all() as Array<{ name: string }>).map((c) => c.name));
  if (!readingCols.has('evidence')) addColumn(database, 'ALTER TABLE run_readings ADD COLUMN evidence TEXT DEFAULT NULL');
  const queueCols = new Set((database.prepare('PRAGMA table_info(run_reading_queue)').all() as Array<{ name: string }>).map((c) => c.name));
  if (!queueCols.has('pending_evidence')) addColumn(database, 'ALTER TABLE run_reading_queue ADD COLUMN pending_evidence TEXT DEFAULT NULL');

  // Migration: expand api_keys.scope CHECK constraint to include 'admin'.
  // Must run after the CREATE TABLE IF NOT EXISTS api_keys above — on a fresh
  // database the table doesn't exist until that statement runs.
  migrateAdminApiKeyScope(database);

  // Start-up cleanup of the CLI rows nobody can use any more; the hourly tick
  // runs the same function (deleteExpiredCliRows in cliSessions.ts).
  deleteExpiredCliRowsIn(database, new Date());

  // Migration: add retry columns to tasks table for automatic task retry on agent offline
  const taskRetryCheck = database.prepare(`PRAGMA table_info(tasks)`).all() as { name: string }[];
  const taskRetryColNames = new Set(taskRetryCheck.map((c) => c.name));
  if (!taskRetryColNames.has('retry_count')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN retry_count INTEGER DEFAULT 0`);
  }
  if (!taskRetryColNames.has('max_retries')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN max_retries INTEGER DEFAULT 2`);
  }
  if (!taskRetryColNames.has('original_task_id')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN original_task_id TEXT DEFAULT NULL`);
  }

  // Migration: ES ingestion tracking. Result ingestion is async-with-retry —
  // the route stores the result in SQLite (durable), then attempts ES bulk
  // ingestion. On failure we leave es_ingested=0 and let the background
  // worker retry. ingest_attempts caps retries (10) to prevent infinite
  // loops on permanent failures (e.g. ES mapping conflicts).
  if (!taskRetryColNames.has('es_ingested')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN es_ingested INTEGER NOT NULL DEFAULT 0`);
  }
  if (!taskRetryColNames.has('ingest_attempts')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN ingest_attempts INTEGER NOT NULL DEFAULT 0`);
  }
  if (!taskRetryColNames.has('last_ingest_attempt_at')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN last_ingest_attempt_at TEXT DEFAULT NULL`);
  }
  // Hot path for the retry worker: filter by status + ingestion flag.
  database.prepare(`CREATE INDEX IF NOT EXISTS idx_tasks_es_ingested ON tasks(status, es_ingested)`).run();

  // Migration: tasks.schedule_run (which scheduled run created a task). After
  // the retry columns above, which it reads; it never recreates the table.
  migrateTaskScheduleRun(database);

  // Migration: tasks.test_uuid + its triggers and indexes. Keep this last: it
  // needs es_ingested, and restores what a table-recreate migration dropped.
  migrateTaskTestUuid(database);
}

/**
 * Remove the CLI rows nobody can use any more; returns how many were removed.
 * Run at start-up (initializeTables) and once an hour (deleteExpiredCliRows in
 * cliSessions.ts, server.ts). The columns hold JS ISO strings, so they are
 * compared with ISO strings: SQLite's datetime('now') uses a space where ISO
 * has 'T', which made every same-day row compare as "later than now".
 *
 * - device codes one hour past their expiry (a poll of one inside that hour
 *   still gets its "expired" answer);
 * - refresh tokens past their expiry, which is the end of their sign-in;
 * - revocations older than a day: one only matters while an access token
 *   issued before it is still valid, and access tokens live one hour at most.
 *   The refresh tokens of a revoked user are deleted by the revocation itself,
 *   so a 7-day sign-in does not need the record any longer.
 */
export function deleteExpiredCliRowsIn(database: Database.Database, now: Date): number {
  const nowMs = now.getTime();
  return database.transaction(() =>
    database.prepare('DELETE FROM cli_auth_codes WHERE expires_at < ?')
      .run(new Date(nowMs - 60 * 60 * 1000).toISOString()).changes
    + database.prepare('DELETE FROM cli_refresh_tokens WHERE expires_at < ?')
      .run(new Date(nowMs).toISOString()).changes
    + database.prepare('DELETE FROM cli_session_revocations WHERE revoked_at < ?')
      .run(new Date(nowMs - 24 * 60 * 60 * 1000).toISOString()).changes,
  )();
}

/**
 * ALTER TABLE … ADD COLUMN for a column the caller has just found missing.
 *
 * Two processes starting on the same database both find it missing, and the
 * slower one's ALTER fails with "duplicate column name". That error means the
 * column is there, which is all the caller wanted, so it is not an error here.
 */
function addColumn(database: Database.Database, sql: string): void {
  try {
    database.exec(sql);
  } catch (err) {
    if (err instanceof Error && /duplicate column name/i.test(err.message)) return;
    throw err;
  }
}

/** The tables a CHECK change makes this file recreate. */
type RecreatedTable = 'agents' | 'agent_versions' | 'tasks' | 'agent_events' | 'api_keys';

/**
 * True when the table exists and its definition lacks one of the values its
 * CHECKs name today.
 *
 * Read from the table's definition, never tried with a test row. A test row
 * that fails for any other reason reads as "out of date": a foreign key did
 * that for `tasks` on every start, and SQLITE_BUSY under a held write lock
 * does it for any insert. The plain text search needs no knowledge of how the
 * CHECK is spelled, and cannot loop: a recreated table's definition always
 * contains the values.
 *
 * SQLite keeps comments written inside a CREATE TABLE's parentheses as part
 * of the definition. Never name one of these values in such a comment: the
 * search would find it there and the table would read as up to date.
 */
function definitionLacks(database: Database.Database, table: RecreatedTable, values: readonly string[]): boolean {
  const row = database
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${table}'`)
    .get() as { sql: string | null } | undefined;
  const sql = row?.sql;
  if (!sql) return false;
  return values.some((value) => !sql.includes(value));
}

/**
 * Recreates a table whose definition lacks one of `values`, which is how
 * SQLite widens a CHECK.
 *
 * All or nothing, and one process at a time: the recreation runs in one
 * transaction that takes the write lock first, and looks again once it has
 * the lock. As separate statements, two processes starting together could
 * interleave (one dropping the table the other had just renamed into place)
 * and lose the table, and a failure after the drop lost every row.
 *
 * `recreate` is called inside the transaction, with foreign keys off.
 */
function recreateIfOutdated(
  database: Database.Database,
  table: RecreatedTable,
  values: readonly string[],
  recreate: () => void,
  options: { backUpFirst?: boolean } = {},
): void {
  const outdated = () => definitionLacks(database, table, values);
  if (!outdated()) {
    warnAboutLeftoverCopy(database, table);
    return;
  }

  // Only outside a transaction: SQLite ignores this pragma inside one.
  database.pragma('foreign_keys = OFF');
  try {
    database.transaction(() => {
      // Another process may have done it while this one waited for the lock.
      if (!outdated()) return;
      if (options.backUpFirst) backUpDatabase(database);
      recreate();
    }).immediate();
  } finally {
    database.pragma('foreign_keys = ON');
  }
}

/**
 * Copies the whole database to `<database>.bak`, replacing an earlier copy.
 *
 * Call it holding the write lock, before the first change: only the process
 * that recreates a table makes a copy, and the copy is of the database as it
 * was. VACUUM INTO cannot run inside a transaction, so a second, read-only
 * connection makes it; it reads the last committed state, which no other
 * process can change while this one holds the lock.
 *
 * Never stops the migration: the recreation is one transaction, and a start
 * that cannot make the copy (no disk space, a read-only folder) should not be
 * a start that cannot run. Nothing to copy for an in-memory database.
 */
function backUpDatabase(database: Database.Database): void {
  if (database.memory || !database.name) return;
  const backupPath = `${database.name}.bak`;
  const temp = `${backupPath}.tmp`;
  const removeTemp = () => {
    fs.rmSync(temp, { force: true });
    fs.rmSync(`${temp}-journal`, { force: true });
  };
  let reader: Database.Database | null = null;
  try {
    // What a process killed during an earlier copy left. No other process is
    // writing it: this one holds the write lock.
    removeTemp();
    // The copy holds what the database holds (agent key hashes), so it gets
    // the database file's permissions, whatever the umask. VACUUM INTO accepts
    // an empty file.
    fs.closeSync(fs.openSync(temp, 'wx', 0o600));
    fs.chmodSync(temp, fs.statSync(database.name).mode & 0o777);
    reader = new Database(database.name, { readonly: true, fileMustExist: true });
    reader.prepare('VACUUM INTO ?').run(temp);
    reader.close();
    reader = null;
    fs.renameSync(temp, backupPath);
    console.log(`[db] Database backed up to ${backupPath}`);
  } catch (err) {
    console.warn(`[db] Warning: could not back up the database before recreating a table: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try {
      reader?.close();
      removeTemp();
    } catch {
      // the copy is best effort; the warning above has said why
    }
  }
}

/**
 * A `<table>_new` table beside an up-to-date `<table>` is what an interrupted
 * recreation of an earlier release left behind. Those releases recreated
 * tables as separate statements and began by dropping any `<table>_new`; this
 * one never drops it, because after a failure between the DROP and the RENAME
 * it was the only copy of the rows. Say so and leave it for a person to look
 * at.
 */
function warnAboutLeftoverCopy(database: Database.Database, table: RecreatedTable): void {
  const leftover = database
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${table}_new'`)
    .get();
  if (!leftover) return;
  let rows = 'an unknown number of';
  try {
    rows = String((database.prepare(`SELECT COUNT(*) AS n FROM ${table}_new`).get() as { n: number }).n);
  } catch {
    // unreadable: the warning still says the table is there
  }
  console.warn(
    `[Database] A table named ${table}_new with ${rows} row${rows === '1' ? '' : 's'} is left from an interrupted upgrade. ` +
      `It is not used and is not deleted: compare it with the ${table} table before removing it.`,
  );
}

/**
 * Widens the agents table's CHECKs to accept os 'darwin' and status
 * 'uninstalled'. One recreation covers both: the new table always has today's
 * definition. The database is backed up first (`agents.db.bak`): this table
 * holds every agent's identity.
 */
function migrateAgentsChecks(database: Database.Database): void {
  recreateIfOutdated(database, 'agents', ["'darwin'", "'uninstalled'"], () => recreateAgentsTable(database), {
    backUpFirst: true,
  });
}

/** The recreation itself. Call inside a transaction, with foreign keys off. */
function recreateAgentsTable(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(agents)`).all() as { name: string }[];
  const selectCols = cols.map((c) => c.name).join(', ');
  const colSet = new Set(cols.map((c) => c.name));

  // Columns added by ALTER TABLE since the first release. Any new `agents`
  // column must be listed here, or this fails on a database that has it
  // (`table agents_new has no column named …`).
  const optionalCols = [
    colSet.has('api_key_rotated_at') ? 'api_key_rotated_at TEXT DEFAULT NULL' : null,
    colSet.has('pending_api_key_hash') ? 'pending_api_key_hash TEXT DEFAULT NULL' : null,
    colSet.has('pending_api_key_encrypted') ? 'pending_api_key_encrypted TEXT DEFAULT NULL' : null,
    colSet.has('key_rotation_initiated_at') ? 'key_rotation_initiated_at TEXT DEFAULT NULL' : null,
  ].filter(Boolean);

  // A leftover beside an out-of-date table is taken for the unfinished copy of
  // an attempt that failed before its DROP, and dropped, as every release has
  // done. (The backup just made has it too.)
  database.exec(`DROP TABLE IF EXISTS agents_new`);
  database.exec(`
    CREATE TABLE agents_new (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      hostname TEXT NOT NULL,
      os TEXT NOT NULL CHECK(os IN ('windows', 'linux', 'darwin')),
      arch TEXT NOT NULL CHECK(arch IN ('amd64', 'arm64')),
      agent_version TEXT NOT NULL,
      api_key_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled', 'decommissioned', 'uninstalled')),
      last_heartbeat TEXT,
      last_heartbeat_data TEXT,
      enrolled_at TEXT NOT NULL,
      enrolled_by TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      ${optionalCols.length > 0 ? ', ' + optionalCols.join(', ') : ''}
    );
    INSERT INTO agents_new (${selectCols}) SELECT ${selectCols} FROM agents;
    DROP TABLE agents;
    ALTER TABLE agents_new RENAME TO agents;
    CREATE INDEX IF NOT EXISTS idx_agents_org ON agents(org_id);
    CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
  `);
}

/** Widens the agent_versions table's CHECK to accept os 'darwin'. */
function migrateAgentVersionsOs(database: Database.Database): void {
  recreateIfOutdated(database, 'agent_versions', ["'darwin'"], () => recreateAgentVersionsTable(database));
}

/** The recreation itself. Call inside a transaction, with foreign keys off. */
function recreateAgentVersionsTable(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(agent_versions)`).all() as { name: string }[];
  const selectCols = cols.map((c) => c.name).join(', ');
  const colSet = new Set(cols.map((c) => c.name));

  // Columns added by ALTER TABLE since the first release. Any new
  // `agent_versions` column must be listed here.
  const optionalCols = [
    colSet.has('signed') ? 'signed INTEGER DEFAULT 0' : null,
    colSet.has('binary_signature') ? 'binary_signature TEXT DEFAULT NULL' : null,
    colSet.has('signer_subject') ? 'signer_subject TEXT DEFAULT NULL' : null,
    colSet.has('signer_fingerprint') ? 'signer_fingerprint TEXT DEFAULT NULL' : null,
  ].filter(Boolean);

  database.exec(`DROP TABLE IF EXISTS agent_versions_new`);
  database.exec(`
    CREATE TABLE agent_versions_new (
      version TEXT NOT NULL,
      os TEXT NOT NULL CHECK(os IN ('windows', 'linux', 'darwin')),
      arch TEXT NOT NULL CHECK(arch IN ('amd64', 'arm64')),
      binary_path TEXT NOT NULL,
      binary_sha256 TEXT NOT NULL,
      binary_size INTEGER NOT NULL,
      release_notes TEXT,
      mandatory INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
      ${optionalCols.length > 0 ? ', ' + optionalCols.join(', ') : ''}
      , PRIMARY KEY (version, os, arch)
    );
    INSERT INTO agent_versions_new (${selectCols}) SELECT ${selectCols} FROM agent_versions;
    DROP TABLE agent_versions;
    ALTER TABLE agent_versions_new RENAME TO agent_versions;
  `);
}

/**
 * Widens the tasks table's CHECK to accept 'execute_command'.
 *
 * Its earlier probe inserted a test row, which always failed on the agent
 * foreign key, so every database looked out of date and the table was
 * recreated on every start.
 */
function migrateExecuteCommandType(database: Database.Database): void {
  recreateIfOutdated(database, 'tasks', ["'execute_command'"], () => recreateTasksTable(database));
}

/** The recreation itself. Call inside a transaction, with foreign keys off. */
function recreateTasksTable(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(tasks)`).all() as { name: string }[];
  const selectCols = cols.map((c) => c.name).join(', ');
  const colSet = new Set(cols.map((c) => c.name));

  // Build optional columns that may have been added by earlier migrations
  const optionalCols = [
    colSet.has('notes') ? 'notes TEXT DEFAULT NULL' : null,
    colSet.has('notes_history') ? "notes_history TEXT DEFAULT '[]'" : null,
    colSet.has('target_index') ? 'target_index TEXT DEFAULT NULL' : null,
    colSet.has('batch_id') ? 'batch_id TEXT' : null,
    colSet.has('retry_count') ? 'retry_count INTEGER DEFAULT 0' : null,
    colSet.has('max_retries') ? 'max_retries INTEGER DEFAULT 2' : null,
    colSet.has('original_task_id') ? 'original_task_id TEXT DEFAULT NULL' : null,
    colSet.has('es_ingested') ? 'es_ingested INTEGER NOT NULL DEFAULT 0' : null,
    colSet.has('ingest_attempts') ? 'ingest_attempts INTEGER NOT NULL DEFAULT 0' : null,
    colSet.has('last_ingest_attempt_at') ? 'last_ingest_attempt_at TEXT DEFAULT NULL' : null,
    colSet.has('notice_id') ? 'notice_id TEXT DEFAULT NULL' : null,
    colSet.has('campaign_run_id') ? 'campaign_run_id TEXT DEFAULT NULL' : null,
    colSet.has('result_compacted_at') ? 'result_compacted_at TEXT DEFAULT NULL' : null,
    colSet.has('test_uuid') ? 'test_uuid TEXT DEFAULT NULL' : null,
    colSet.has('schedule_run') ? 'schedule_run TEXT DEFAULT NULL' : null,
  ].filter(Boolean);

  database.exec(`DROP TABLE IF EXISTS tasks_new`);
  database.exec(`
    CREATE TABLE tasks_new (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      org_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('execute_test', 'update_agent', 'uninstall', 'execute_command')),
      priority INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'assigned', 'downloading', 'executing', 'completed', 'failed', 'expired')),
      payload TEXT NOT NULL,
      result TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      assigned_at TEXT,
      completed_at TEXT,
      ttl INTEGER NOT NULL DEFAULT 604800,
      created_by TEXT
      ${optionalCols.length > 0 ? ', ' + optionalCols.join(', ') : ''}
      , FOREIGN KEY (agent_id) REFERENCES agents(id)
    );
    INSERT INTO tasks_new (${selectCols}) SELECT ${selectCols} FROM tasks;
    DROP TABLE tasks;
    ALTER TABLE tasks_new RENAME TO tasks;
    CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_org ON tasks(org_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_outcome_window ON tasks(status, completed_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);
    ${colSet.has('notice_id') ? 'CREATE INDEX IF NOT EXISTS idx_tasks_notice ON tasks(notice_id);' : ''}
    ${colSet.has('campaign_run_id') ? 'CREATE INDEX IF NOT EXISTS idx_tasks_campaign_run ON tasks(campaign_run_id);' : ''}
    ${colSet.has('result_compacted_at') ? 'CREATE INDEX IF NOT EXISTS idx_tasks_compactable ON tasks(completed_at) WHERE result_compacted_at IS NULL;' : ''}
    ${colSet.has('schedule_run') ? 'CREATE INDEX IF NOT EXISTS idx_tasks_schedule_run ON tasks(schedule_run) WHERE schedule_run IS NOT NULL;' : ''}
  `);
  // DROP TABLE also dropped the test_uuid indexes and triggers; put them back.
  if (colSet.has('test_uuid') && colSet.has('es_ingested')) {
    ensureTaskTestUuidObjects(database);
  }
}

/**
 * `tasks.schedule_run`: the scheduled run that created a task, as
 * "<schedule id>:<local date of the slot>" (see scheduleRun.ts). The scheduler
 * writes it and retries inherit it; the task list groups by it, so a run that
 * reaches its agents one at a time is one entry with or without notices.
 * Listed in recreateTasksTable's optionalCols and index recreation.
 */
function migrateTaskScheduleRun(database: Database.Database): void {
  const hasColumn = () =>
    (database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).some((c) => c.name === 'schedule_run');

  if (!hasColumn()) {
    // The column and the attribution of earlier tasks go in together, in one
    // transaction that takes the write lock first:
    //   - a crash or a kill in between rolls the column back, so the next
    //     start does both again (never the column without the attribution);
    //   - another process writing meanwhile waits its turn. Without the lock,
    //     its commit between this pass's read and its first write ends the
    //     pass with SQLITE_BUSY_SNAPSHOT, and it could never be retried.
    // The attribution runs only here. Run again on a database that already
    // has the column, it would pull tasks started by hand into a recurring
    // schedule's window (see scheduleRunBackfill.ts).
    try {
      database.transaction(() => {
        if (hasColumn()) return; // another process did all of this while we waited for the lock
        database.exec('ALTER TABLE tasks ADD COLUMN schedule_run TEXT DEFAULT NULL');
        const r = backfillScheduleRuns(database);
        if (r.attributed > 0 || r.ambiguous > 0 || r.retries > 0) {
          console.log(`[Schedule-Run-Backfill] attributed=${r.attributed} ambiguous=${r.ambiguous} retries=${r.retries}`);
        }
      }).immediate();
    } catch (err) {
      // The server needs the column whatever happened to the attribution:
      // task creation and the task list both use it. Earlier scheduled runs
      // then stay one entry per agent; nothing else is affected.
      console.warn(
        '[Schedule-Run-Backfill] skipped, earlier scheduled runs stay ungrouped:',
        err instanceof Error ? err.message : String(err),
      );
      try {
        if (!hasColumn()) database.exec('ALTER TABLE tasks ADD COLUMN schedule_run TEXT DEFAULT NULL');
      } catch (alterErr) {
        // Most likely another process is adding it right now; it is checked again below.
        console.warn('[Schedule-Run-Backfill] column not added by this process:', alterErr instanceof Error ? alterErr.message : String(alterErr));
      }
    }
  }

  // Partial: most tasks on most installs have no schedule.
  if (hasColumn()) {
    database.exec(
      'CREATE INDEX IF NOT EXISTS idx_tasks_schedule_run ON tasks(schedule_run) WHERE schedule_run IS NOT NULL',
    );
  }
}

/**
 * `tasks.test_uuid`: the test a task runs, copied out of the JSON payload so
 * the run-recency queries (testRunHistory.ts) read an index instead of
 * parsing every task's payload on each request.
 *
 * Runs last in initializeTables(), on every start: a table-recreate migration
 * (DROP TABLE) silently drops triggers and indexes, and this puts them back.
 */
function migrateTaskTestUuid(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(tasks)`).all() as { name: string }[];
  if (!cols.some((c) => c.name === 'test_uuid')) {
    addColumn(database, `ALTER TABLE tasks ADD COLUMN test_uuid TEXT DEFAULT NULL`);
  }
  ensureTaskTestUuidObjects(database);
  // Backfill rows written before the column (or before the triggers) existed.
  // A no-op seek on idx_tasks_test_recency once every row is filled. Payloads
  // without a string test_uuid get '' so they are not looked at again.
  database.exec(`
    UPDATE tasks
    SET test_uuid = ${TEST_UUID_FROM_PAYLOAD('payload')}
    WHERE type = 'execute_test' AND test_uuid IS NULL
  `);
}

/** A task payload's test_uuid, '' when the payload isn't JSON or has no string test_uuid. */
const TEST_UUID_FROM_PAYLOAD = (col: string): string => `
  CASE WHEN json_valid(${col}) AND json_type(${col}, '$.test_uuid') = 'text'
       THEN json_extract(${col}, '$.test_uuid') ELSE '' END`;

function ensureTaskTestUuidObjects(database: Database.Database): void {
  database.exec(`
    -- The column is kept by triggers, not by each INSERT statement, so a new
    -- insert path (or a raw insert in a test) can't forget it.
    CREATE TRIGGER IF NOT EXISTS trg_tasks_test_uuid_insert
    AFTER INSERT ON tasks
    WHEN NEW.type = 'execute_test'
    BEGIN
      UPDATE tasks SET test_uuid = ${TEST_UUID_FROM_PAYLOAD('NEW.payload')} WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_tasks_test_uuid_update
    AFTER UPDATE OF payload, type ON tasks
    WHEN NEW.type = 'execute_test'
    BEGIN
      UPDATE tasks SET test_uuid = ${TEST_UUID_FROM_PAYLOAD('NEW.payload')} WHERE id = NEW.id;
    END;
    -- Covering indexes: both recency queries are answered from the index
    -- alone (no task row, no payload JSON). Per test x agent, and per agent.
    CREATE INDEX IF NOT EXISTS idx_tasks_test_recency
      ON tasks(type, test_uuid, agent_id, org_id, status, es_ingested, completed_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_agent_recency
      ON tasks(type, agent_id, org_id, status, es_ingested, completed_at);
  `);
}

/**
 * Expand `agent_events.event_type` to accept 'key_rotation_cancelled'.
 *
 * Written when an armed rotation expires without the agent ever picking the
 * new key up (see `cancelPendingKey`).
 */
function migrateKeyRotationCancelledEvent(database: Database.Database): void {
  recreateIfOutdated(database, 'agent_events', ["'key_rotation_cancelled'"], () => recreateAgentEventsTable(database));
}

/** The recreation itself. Call inside a transaction, with foreign keys off. */
function recreateAgentEventsTable(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(agent_events)`).all() as { name: string }[];
  const selectCols = cols.map((c) => c.name).join(', ');

  database.exec(`DROP TABLE IF EXISTS agent_events_new`);
  database.exec(`
    CREATE TABLE agent_events_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN (
        'enrolled','went_offline','came_online','task_failed',
        'task_completed','version_updated','key_rotated',
        'key_rotation_cancelled','status_changed','decommissioned'
      )),
      details TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (agent_id) REFERENCES agents(id)
    );
    INSERT INTO agent_events_new (${selectCols}) SELECT ${selectCols} FROM agent_events;
    DROP TABLE agent_events;
    ALTER TABLE agent_events_new RENAME TO agent_events;
    CREATE INDEX IF NOT EXISTS idx_agent_events_agent_ts ON agent_events(agent_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_agent_events_created ON agent_events(created_at);
    CREATE INDEX IF NOT EXISTS idx_agent_events_went_offline ON agent_events(agent_id, created_at) WHERE event_type = 'went_offline';
  `);
}

/**
 * Widen api_keys.scope to admit 'admin'. api_keys has no indexes and no
 * foreign keys, so nothing needs restoring after the rename.
 */
export function migrateAdminApiKeyScope(database: Database.Database): void {
  recreateIfOutdated(database, 'api_keys', ["'admin'"], () => recreateApiKeysTable(database));
}

/** The recreation itself. Call inside a transaction. */
function recreateApiKeysTable(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(api_keys)`).all() as { name: string }[];
  const selectCols = cols.map((c) => c.name).join(', ');

  database.exec(`DROP TABLE IF EXISTS api_keys_new`);
  database.exec(`
    CREATE TABLE api_keys_new (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'read' CHECK(scope IN ('read','read-write','admin')),
      created_by TEXT NOT NULL,
      org_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    );
    INSERT INTO api_keys_new (${selectCols}) SELECT ${selectCols} FROM api_keys;
    DROP TABLE api_keys;
    ALTER TABLE api_keys_new RENAME TO api_keys;
  `);
}

export function closeDatabase(): void {
  setupFailure = null;
  if (walCheckpointTimer) {
    clearInterval(walCheckpointTimer);
    walCheckpointTimer = null;
  }
  if (db) {
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    db = null;
  }
}
