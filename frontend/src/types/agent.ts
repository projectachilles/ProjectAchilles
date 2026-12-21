// Agent module types

export type AgentStatus = 'active' | 'disabled' | 'decommissioned' | 'uninstalled';
export type AgentOS = 'windows' | 'linux' | 'darwin';
export type AgentArch = 'amd64' | 'arm64';
export type AgentRuntimeStatus = 'idle' | 'executing' | 'updating' | 'error' | 'offline';
export type TaskStatus = 'pending' | 'assigned' | 'downloading' | 'executing' | 'completed' | 'failed' | 'expired';
export type TaskType = 'execute_test' | 'update_agent' | 'uninstall' | 'execute_command';

export interface HeartbeatData {
  timestamp: string;
  status: AgentRuntimeStatus;
  current_task: string | null;
  system: {
    hostname: string;
    os: AgentOS;
    arch: AgentArch;
    uptime_seconds: number;
    cpu_percent: number;
    memory_mb: number;
    disk_free_mb: number;
  };
  agent_version: string;
  last_task_completed: string | null;
}

export interface AgentSummary {
  id: string;
  org_id: string;
  hostname: string;
  os: AgentOS;
  arch: AgentArch;
  agent_version: string;
  status: AgentStatus;
  runtime_status: AgentRuntimeStatus;
  last_heartbeat: string | null;
  tags: string[];
  is_online: boolean;
  is_stale?: boolean;
  rotation_pending?: boolean;
  health_score?: number;
}

export interface Agent {
  id: string;
  org_id: string;
  hostname: string;
  os: AgentOS;
  arch: AgentArch;
  agent_version: string;
  status: AgentStatus;
  last_heartbeat: string | null;
  last_heartbeat_data: HeartbeatData | null;
  enrolled_at: string;
  enrolled_by: string | null;
  tags: string[];
  rotation_pending?: boolean;
  health_score?: number;
}

export interface TaskTestMetadata {
  category: string;
  subcategory: string;
  techniques: string[];
  tactics: string[];
  threat_actor: string;
  target: string[];
  complexity: string;
  tags: string[];
  score: number | null;
  integrations: string[];
}

export interface TaskResult {
  exit_code: number;
  /** Absent from a light result (`summary`); the detail panel fetches the task for it. */
  stdout?: string;
  stderr?: string;
  /**
   * True on a result from the task list (`detail=summary`): only what a list
   * draws. No stdout or stderr, of each stage only what decides a verdict, and
   * for a cyber-hygiene bundle `control_counts` in place of its controls.
   * `GET /tasks/:id` returns the whole result.
   */
  summary?: boolean;
  execution_duration_ms?: number;
  /** Not in a light result. */
  started_at?: string;
  completed_at?: string;
  hostname?: string;
  error?: string;
  /** Set by the EDR reconciliation pass on a watchdog-failed run the EDR killed (counts as Protected). */
  edr_terminated?: { vendors: string[]; alert_ids: string[]; killed_at?: string; reconciled_at?: string; bundle_name?: string };
  /** Per-stage results of a bundle / multi-stage test, as the agent reported them. */
  bundle_results?: {
    bundle_category?: string;
    controls?: Array<{ control_id: string; exit_code: number; skipped?: boolean; compliant?: boolean }>;
    /** A light result's count of a cyber-hygiene bundle's controls, by the rule in testOutcome.ts. */
    control_counts?: { evaluated: number; compliant: number };
  };
  /** ISO time the retention job removed the full output; set only on compacted results. */
  compacted_at?: string;
}

export interface TaskNoteEntry {
  content: string;
  editedBy: string;
  editedAt: string;
}

export interface NoticeSummary {
  id: string;
  run_tag: string;
  state: 'pending' | 'sent' | 'not_delivered' | 'overridden' | 'skipped';
  last_error: string | null;
  release_at: string | null;
  pickup_deadline: string | null;
}

export interface AgentTask {
  id: string;
  agent_id: string;
  agent_hostname: string | null;
  type: TaskType;
  priority: number;
  status: TaskStatus;
  payload: {
    test_uuid: string;
    test_name: string;
    binary_name: string;
    execution_timeout: number;
    command?: string;
  };
  result: TaskResult | null;
  notes: string | null;
  notes_history: TaskNoteEntry[];
  created_at: string;
  assigned_at: string | null;
  completed_at: string | null;
  batch_id: string;
  /** Who requested it ("Name (email)", "API key · name"); backend/ grouped list only. */
  created_by_label?: string | null;
  retry_count?: number;
  max_retries?: number;
  original_task_id?: string | null;
  /** Pre-execution notice gating this task, if any (null for legacy/ungated tasks). */
  notice_id?: string | null;
}

export interface TaskGroup {
  /**
   * The run this group is: a batch, or the batches of one announced run of
   * one test. Absent on backend-serverless and older backends; use runIdOf().
   */
  run_id?: string;
  /** The run's batch, or its newest batch when the run spans several. */
  batch_id: string;
  /** Every batch with a task in this run, newest first. Absent where run_id is. */
  batch_ids?: string[];
  type: TaskType;
  payload: AgentTask['payload'];
  created_at: string;
  created_by: string | null;
  agent_count: number;
  status_counts: Partial<Record<TaskStatus, number>>;
  tasks: AgentTask[];
  /** Notice summaries keyed by notice id. */
  notices?: Record<string, NoticeSummary>;
}

export interface EnrollmentToken {
  id: string;
  token?: string;
  org_id: string;
  expires_at: string;
  max_uses: number;
  use_count: number;
  created_at: string;
}

// Request types

export interface CreateTokenRequest {
  /** Omit to use the caller's organization (the server decides). */
  org_id?: string;
  ttl_hours?: number;
  max_uses?: number;
}

export interface CreateTasksRequest {
  agent_ids: string[];
  org_id: string;
  test_uuid: string;
  test_name: string;
  binary_name: string;
  execution_timeout?: number;
  arguments?: string[];
  priority?: number;
  metadata: TaskTestMetadata;
  target_index?: string;
}

export interface CreateCommandTasksRequest {
  agent_ids: string[];
  org_id: string;
  command: string;
  execution_timeout?: number;
  priority?: number;
}

export interface ListAgentsRequest {
  /** Narrows the list to one organization. A caller that belongs to an organization always gets its own. */
  org_id?: string;
  status?: AgentStatus;
  os?: AgentOS;
  hostname?: string;
  tag?: string;
  online_only?: boolean;
  stale_only?: boolean;
  limit?: number;
  offset?: number;
}

export interface ListAgentsResult {
  agents: AgentSummary[];
  total: number;
}

export interface ListTasksRequest {
  agent_id?: string;
  status?: TaskStatus;
  type?: TaskType;
  /** Several types at once (sent as a comma list in `type`). */
  types?: TaskType[];
  search?: string;
  /** 7-day outcome breakdown key (e.g. `exit:260`); implies execute_test. */
  breakdown?: string;
  /** Tasks created at or after this instant (ISO): a day selected on the activity strip. */
  from?: string;
  /** Tasks created at or before this instant (ISO, inclusive). */
  to?: string;
  limit?: number;
  offset?: number;
}

/** Tasks per local day over the last 30 days (GET /agent/admin/tasks/activity), by the run timeline's buckets. */
export interface TaskActivityResponse {
  interval: 'day';
  /** The IANA zone the days were cut in. */
  timeZone: string;
  /** Oldest first, zero-filled; `from` and `to` are ISO instants, both inclusive. */
  buckets: Array<{
    from: string;
    to: string;
    unprotected: number;
    failed: number;
    noVerdict: number;
    inProgress: number;
    protected: number;
    completed: number;
    /** Subset of `protected`: cyber-hygiene bundles that reported compliant. Absent on older backends. */
    hygieneProtected?: number;
    /** Subset of `unprotected`: cyber-hygiene bundles that reported not compliant. Absent on older backends. */
    hygieneUnprotected?: number;
  }>;
}

/** The verdict of a finished test task by the rule Analytics shares (GET /agent/admin/tasks/:id/verdict). */
export interface TaskVerdict {
  state: 'protected' | 'prevented' | 'detected' | 'unprotected' | 'error';
  reason: string;
  /** "Defender: alert raised", "unavailable", or null when no EDR said anything. */
  edr: string | null;
  /** Anything but `ok` means exit codes alone decided. */
  edr_status: 'ok' | 'unavailable' | 'not_configured';
  /** The result's documents were found, so the EDR's alerts were weighed. */
  in_analytics: boolean;
  /** This run's key in the Executions list, when its documents were found. */
  run_key: string | null;
  hostname: string | null;
  /** Set when the verdict rests on a person's confirmation (of the run's reading or by hand), and not on the rules alone. */
  confirmed?: 'prevented' | 'detected' | 'not_prevented' | 'not_detected';
}

export interface TaskOutcomes7d {
  tests: {
    protected: number;
    /** Subset of protected: runs the EDR stopped by killing the agent. */
    edr_stopped: number;
    unprotected: number;
    /** Subset of protected: cyber-hygiene bundles that reported compliant. Absent on older backends. */
    hygiene_protected?: number;
    /** Subset of unprotected: cyber-hygiene bundles that reported not compliant. Absent on older backends. */
    hygiene_unprotected?: number;
    not_run: number;
    run_failed: number;
    test_error: number;
    inconclusive: number;
  };
  other: { total: number; failed: number };
  /** Exit codes / failure reasons behind `tests`; absent on older backends. */
  breakdown?: TaskBreakdownRow[];
}

export interface TaskBreakdownRow {
  key: string;
  outcome: 'protected' | 'unprotected' | 'not-run' | 'run-failed' | 'test-error' | 'inconclusive';
  code: number | null;
  name: string;
  count: number;
}

export interface AgentMetrics {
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
  /** Finished tasks in the last 7 days by outcome (backend/ only; absent on serverless). */
  task_outcomes_7d?: TaskOutcomes7d;
  by_version: Record<string, number>;
}

// Schedules

export type ScheduleType = 'once' | 'daily' | 'weekly' | 'monthly';
export type ScheduleStatus = 'active' | 'paused' | 'completed' | 'deleted';

/**
 * How the run time is randomized for recurring schedules:
 * - 'fixed'       — run at the configured time, whole fleet together
 * - 'fleet'       — one random time-of-day per occurrence, whole fleet together
 * - 'per_machine' — each agent rolls its own random time-of-day independently
 */
export type RandomizeMode = 'fixed' | 'fleet' | 'per_machine';

export interface ScheduleConfigOnce { date: string; time: string; randomize_mode?: RandomizeMode; }
export interface ScheduleConfigDaily { time: string; randomize_time?: boolean; randomize_mode?: RandomizeMode; }
export interface ScheduleConfigWeekly { days: number[]; time: string; randomize_time?: boolean; randomize_mode?: RandomizeMode; }
export interface ScheduleConfigMonthly { dayOfMonth: number; time: string; randomize_time?: boolean; randomize_mode?: RandomizeMode; }
export type ScheduleConfig =
  | ScheduleConfigOnce
  | ScheduleConfigDaily
  | ScheduleConfigWeekly
  | ScheduleConfigMonthly;

export interface Schedule {
  id: string;
  name: string | null;
  agent_ids: string[];
  org_id: string;
  test_uuid: string;
  test_name: string;
  binary_name: string;
  execution_timeout: number;
  priority: number;
  metadata: TaskTestMetadata;
  schedule_type: ScheduleType;
  schedule_config: ScheduleConfig;
  timezone: string;
  next_run_at: string | null;
  last_run_at: string | null;
  status: ScheduleStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
  target_index?: string | null;
}

export interface CreateScheduleRequest {
  name?: string;
  agent_ids: string[];
  org_id: string;
  test_uuid: string;
  test_name: string;
  binary_name: string;
  execution_timeout?: number;
  priority?: number;
  metadata?: TaskTestMetadata;
  schedule_type: ScheduleType;
  schedule_config: ScheduleConfig;
  timezone?: string;
  target_index?: string;
}

export interface UpdateScheduleRequest {
  name?: string;
  agent_ids?: string[];
  schedule_config?: ScheduleConfig;
  timezone?: string;
  status?: 'active' | 'paused';
  priority?: number;
  execution_timeout?: number;
}

export interface AgentVersion {
  version: string;
  os: AgentOS;
  arch: AgentArch;
  binary_sha256: string;
  binary_size: number;
  release_notes: string;
  mandatory: boolean;
  signed?: boolean;
  /** Certificate subject the binary was signed with; 'ad-hoc' for macOS. */
  signer_subject?: string | null;
  /** SHA-256 fingerprint (64 upper-case hex) of the certificate a signed Windows binary carries, when the server could read it. */
  signer_fingerprint?: string | null;
  created_at: string;
}

/** Why a platform's install command would fail at the download. */
export type BinaryUnavailableReason = 'no version' | 'file missing';

export interface PlatformReadiness {
  os: AgentOS;
  arch: AgentArch;
  ready: boolean;
  /** Newest registered version, also when its file is missing. */
  version: string | null;
  /** null when ready. */
  reason: BinaryUnavailableReason | null;
}

/** One entry per platform the console offers an install command for. */
export interface InstallReadiness {
  any_ready: boolean;
  platforms: PlatformReadiness[];
}

// Agent Events & Heartbeat History

export type AgentEventType =
  | 'enrolled'
  | 'went_offline'
  | 'came_online'
  | 'task_failed'
  | 'task_completed'
  | 'version_updated'
  | 'key_rotated'
  /** A rotation was armed but the agent never picked the key up; the old key was kept. */
  | 'key_rotation_cancelled'
  | 'status_changed'
  | 'decommissioned';

export interface AgentEvent {
  id: number;
  agent_id: string;
  event_type: AgentEventType;
  details: Record<string, unknown>;
  created_at: string;
}

export interface HeartbeatHistoryPoint {
  timestamp: string;
  cpu_percent: number | null;
  memory_mb: number | null;
  disk_free_mb: number | null;
  uptime_seconds: number | null;
  process_cpu_percent: number | null;
  process_memory_mb: number | null;
}

export interface FleetHealthMetrics {
  fleet_uptime_percent_30d: number;
  task_success_rate_7d: number;
  mtbf_hours: number | null;
  stale_agent_count: number;
  stale_agent_ids: string[];
  avg_health_score?: number;
}
