import type { TaskTestVersion } from './testVersion.js';
import type { NoticeSummary } from '../services/notices/types.js';
import type { TaskOutcomeKind } from '../services/outcomes/taskOutcome.js';
import type { EdrTermination } from '../services/edr/agent-kill-evidence.js';
/**
 * TypeScript type definitions for the custom agent management system.
 * Replaces LimaCharlie with a self-hosted agent infrastructure.
 */

// ============================================================================
// AGENT ENTITY
// ============================================================================

export type AgentStatus = 'active' | 'disabled' | 'decommissioned' | 'uninstalled';

export type AgentOS = 'windows' | 'linux' | 'darwin';

export type AgentArch = 'amd64' | 'arm64';

export type AgentRuntimeStatus = 'idle' | 'executing' | 'updating' | 'error' | 'offline';

export interface Agent {
  id: string;
  org_id: string;
  hostname: string;
  os: AgentOS;
  arch: AgentArch;
  agent_version: string;
  status: AgentStatus;
  last_heartbeat: string;
  last_heartbeat_data: HeartbeatPayload | null;
  enrolled_at: string;
  enrolled_by: string;
  tags: string[];
  created_at: string;
  updated_at: string;
  rotation_pending?: boolean;
  health_score?: number;
}

export interface AgentSummary {
  id: string;
  hostname: string;
  os: AgentOS;
  arch: AgentArch;
  agent_version: string;
  status: AgentStatus;
  runtime_status: AgentRuntimeStatus;
  last_heartbeat: string;
  tags: string[];
  is_online: boolean;
  is_stale?: boolean;
  rotation_pending?: boolean;
  health_score?: number;
}

// ============================================================================
// ENROLLMENT
// ============================================================================

export interface EnrollmentToken {
  id: string;
  org_id: string;
  token: string;
  expires_at: string;
  max_uses: number;
  use_count: number;
  metadata: Record<string, string>;
  created_at: string;
  created_by: string;
}

export interface EnrollmentRequest {
  token: string;
  hostname: string;
  os: AgentOS;
  arch: AgentArch;
  agent_version: string;
}

export interface EnrollmentResponse {
  agent_id: string;
  agent_key: string;
  org_id: string;
  server_url: string;
  poll_interval: number;
  update_public_key: string;
}

export interface CreateTokenRequest {
  org_id?: string;
  ttl_hours?: number;
  max_uses?: number;
  metadata?: Record<string, string>;
}

export interface CreateTokenResponse {
  token: string;
  id: string;
  expires_at: string;
  max_uses: number;
}

// ============================================================================
// HEARTBEAT
// ============================================================================

export type ReconnectReason =
  | 'service_restart'
  | 'network_recovery'
  | 'machine_reboot'
  | 'update_restart'
  | 'network_adapter_disabled'
  | 'dns_failure'
  | 'server_unreachable'
  | 'network_unreachable'
  | 'connection_timeout'
  | 'connection_reset'
  | 'tls_error'
  | 'disk_pressure_crash'
  | 'memory_pressure_crash'
  | 'unknown';

export interface HeartbeatPayload {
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
    total_memory_mb?: number;
    process_cpu_percent?: number;
    process_memory_mb?: number;
  };
  agent_version: string;
  last_task_completed: string | null;
  reconnect_reason?: ReconnectReason;
  process_start_time?: string;
  reconnect_context?: ReconnectContext;
}

export interface ReconnectContext {
  reason: ReconnectReason;
  detail?: string;
  first_failure_at?: string;
  offline_duration_seconds: number;
  failure_count: number;
  network_state?: string;
  system_at_failure?: {
    disk_free_mb: number;
    memory_mb: number;
    total_memory_mb: number;
    cpu_percent: number;
  };
  process_start_time?: string;
}

// ============================================================================
// TASKS
// ============================================================================

export type TaskType = 'execute_test' | 'update_agent' | 'uninstall' | 'execute_command';

export type TaskStatus =
  | 'pending'
  | 'assigned'
  | 'downloading'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'expired';

export interface TaskPayload {
  test_uuid: string;
  test_name: string;
  binary_name: string;
  binary_sha256: string;
  binary_size: number;
  execution_timeout: number;
  arguments: string[];
  metadata: TaskTestMetadata;
  command?: string;
  env_vars?: Record<string, string>;
  /** Version of the build this task runs (execute_test only). */
  test_version?: TaskTestVersion;
}

export interface TaskTestMetadata {
  category: string;
  subcategory: string;
  /** Deprecated; absent from current frontends. */
  severity?: string;
  techniques: string[];
  tactics: string[];
  threat_actor: string;
  target: string[];
  complexity: string;
  tags: string[];
  score: number | null;
  integrations: string[];
}

export interface TaskNoteEntry {
  content: string;
  editedBy: string;
  editedAt: string;
}

export interface Task {
  id: string;
  agent_id: string;
  agent_hostname: string | null;
  org_id: string;
  type: TaskType;
  priority: number;
  status: TaskStatus;
  payload: TaskPayload;
  result: TaskResult | null;
  notes: string | null;
  notes_history: TaskNoteEntry[];
  created_at: string;
  assigned_at: string | null;
  completed_at: string | null;
  ttl: number;
  created_by: string;
  target_index: string | null;
  batch_id: string;
  retry_count: number;
  max_retries: number;
  original_task_id: string | null;
  /** ES ingestion tracking: 1 = ingested, 0 = pending or failed */
  es_ingested: number;
  /** Attempts made by route + retry worker; capped at MAX_INGEST_ATTEMPTS */
  ingest_attempts: number;
  last_ingest_attempt_at: string | null;
  /** Pre-execution notice gating this task; null for ungated (legacy) tasks */
  notice_id: string | null;
  /** The scheduled run that created the task (`<schedule id>:<local date of the slot>`), or null/absent when no schedule did. */
  schedule_run?: string | null;
  /** Admin views: who requested it ("Name (email)", "API key · name"); set by the grouped list route. */
  created_by_label?: string | null;
}

export interface TaskGroup {
  /**
   * The run this group is, an opaque id: `s:…` for a scheduled run, `n:…` for
   * the batches of one announced run of one test, `b:<batch id>` for a batch.
   */
  run_id: string;
  /** The run's batch, or its newest batch when the run spans several. */
  batch_id: string;
  /** Every batch with a task in this run, newest first. */
  batch_ids: string[];
  type: TaskType;
  payload: TaskPayload;
  created_at: string;
  created_by: string | null;
  agent_count: number;
  status_counts: Partial<Record<TaskStatus, number>>;
  tasks: Task[];
  notices?: Record<string, NoticeSummary>;
}

export interface TaskResult {
  error?: string;
  /** Stamped by the agent-kill reconciliation pass on watchdog-failed tasks. */
  edr_terminated?: EdrTermination;
  task_id: string;
  test_uuid: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  started_at: string;
  completed_at: string;
  execution_duration_ms: number;
  binary_sha256: string;
  hostname: string;
  os: AgentOS;
  arch: AgentArch;
  bundle_results?: BundleResults;
  /** ISO time the retention job removed stdout/stderr/control details; set only on compacted results. */
  compacted_at?: string;
}

export interface BenchmarkReference {
  framework: string;
  product: string;
  version: string;
  profile: string;
  recommendation_id?: string;
  source?: string;
}

export interface EndpointContext {
  hostname: string;
  os_family: string;
  os_product: string;
  os_version: string;
  os_build?: string;
  architecture: string;
  os_role: string;
  role_source: string;
  domain_joined: boolean;
  entra_joined?: boolean;
}

export interface BundleControlResult {
  control_id: string;
  control_name: string;
  validator: string;
  exit_code: number;
  compliant: boolean;
  status?: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'UNKNOWN' | 'ERROR' | 'SKIPPED' | 'NOT_EVALUATED';
  severity: string;
  category: string;
  subcategory: string;
  techniques: string[];
  tactics: string[];
  expected: string;
  actual: string;
  details: string;
  skipped: boolean;
  error_message: string;
  /** Optional human-readable summary of what this stage does. */
  description?: string;
  applicability?: string;
  benchmark?: BenchmarkReference;
  evidence_source?: string;
  observed_at?: string;
  remediation?: string;
  evidence?: Record<string, unknown>;
}

export interface BundleResults {
  schema_version: string;
  bundle_id: string;
  bundle_name: string;
  bundle_category: string;
  bundle_subcategory: string;
  execution_id: string;
  started_at: string;
  completed_at: string;
  overall_exit_code: number;
  execution_status?: string;
  compliance_status?: string;
  assessment_complete?: boolean;
  context_error?: string;
  endpoint_context?: EndpointContext;
  benchmark?: BenchmarkReference;
  total_controls: number;
  passed_controls: number;
  failed_controls: number;
  skipped_controls?: number;
  unknown_controls?: number;
  error_controls?: number;
  not_applicable_controls?: number;
  not_evaluated_controls?: number;
  controls: BundleControlResult[];
}

export interface CreateTaskOptions {
  /** Pre-execution notice gating these tasks; NULL/absent = ungated. */
  noticeId?: string | null;
  /** Campaign run these tasks belong to; NULL/absent = not part of a campaign. */
  campaignRunId?: string | null;
  /**
   * The scheduled run each agent's task belongs to (see scheduleRunKey), when a
   * schedule creates the tasks. Per agent, because a per-machine schedule can
   * dispatch slots of two days in one tick. Absent = no schedule created them.
   */
  scheduleRunFor?: (agentId: string) => string | null;
}

export interface CreateTaskRequest {
  agent_ids: string[];
  test_uuid: string;
  test_name: string;
  binary_name: string;
  execution_timeout?: number;
  arguments?: string[];
  priority?: number;
  metadata?: TaskTestMetadata;
  target_index?: string;
  max_retries?: number;
}

export interface CreateCommandTaskRequest {
  agent_ids: string[];
  command: string;
  execution_timeout?: number;
  priority?: number;
}

// ============================================================================
// AGENT UPDATES
// ============================================================================

export interface AgentVersion {
  version: string;
  os: AgentOS;
  arch: AgentArch;
  binary_path: string;
  binary_sha256: string;
  binary_size: number;
  release_notes: string;
  mandatory: boolean;
  signed: boolean;
  /** Certificate subject the binary was signed with; 'ad-hoc' for macOS. */
  signer_subject: string | null;
  /** SHA-256 fingerprint (64 upper-case hex) of the certificate a signed Windows binary carries, when it could be read. */
  signer_fingerprint?: string | null;
  binary_signature: string | null;
  created_at: string;
}

export interface VersionCheckResponse {
  version: string;
  sha256: string;
  size: number;
  mandatory: boolean;
  signature?: string;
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

// ============================================================================
// LIST / FILTER
// ============================================================================

export interface ListAgentsRequest {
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

export interface ListTasksRequest {
  agent_id?: string;
  org_id?: string;
  status?: TaskStatus;
  type?: TaskType;
  /** Several types at once (grouped list: "Maintenance" = update_agent + uninstall). */
  types?: TaskType[];
  search?: string;
  /** Grouped list only: a 7-day outcome breakdown key (execute_test tasks finished in the window). */
  breakdown?: string;
  /** Grouped list only: tasks created at or after this instant (ISO; the Tasks activity strip's day). */
  created_from?: string;
  /** Grouped list only: tasks created at or before this instant (ISO, inclusive). */
  created_to?: string;
  limit?: number;
  offset?: number;
}

// ============================================================================
// SCHEDULES
// ============================================================================

export type ScheduleType = 'once' | 'daily' | 'weekly' | 'monthly';
export type ScheduleStatus = 'active' | 'paused' | 'completed' | 'deleted';

/**
 * How the run time is randomized for recurring schedules:
 * - 'fixed'       — run at the configured `time`, whole fleet together (no randomization)
 * - 'fleet'       — one random time-of-day per occurrence, whole fleet together
 * - 'per_machine' — each agent rolls its own random time-of-day independently
 *
 * Legacy rows predate this field and carry only `randomize_time`; resolve via
 * resolveRandomizeMode() (randomize_time === true → 'fleet', else 'fixed').
 */
export type RandomizeMode = 'fixed' | 'fleet' | 'per_machine';

export interface ScheduleConfigOnce { date: string; time: string; randomize_mode?: RandomizeMode; }
export interface ScheduleConfigDaily { time: string; randomize_time?: boolean; randomize_mode?: RandomizeMode; }
export interface ScheduleConfigWeekly { days: number[]; time: string; randomize_time?: boolean; randomize_mode?: RandomizeMode; }   // 0=Sun..6=Sat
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
  target_index: string | null;
  /**
   * Per-agent next-run times for `per_machine` randomization mode, keyed by agent id.
   * `null` for fixed/fleet schedules. `next_run_at` is kept as the minimum of these.
   */
  agent_next_runs: Record<string, string> | null;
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

// ============================================================================
// AGENT EVENTS & HEARTBEAT HISTORY
// ============================================================================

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
  avg_health_score: number;
}

// ============================================================================
// EXPRESS AUGMENTATION
// ============================================================================

export interface AuthenticatedAgent {
  id: string;
  org_id: string;
  hostname: string;
  os: AgentOS;
  arch: AgentArch;
  status: AgentStatus;
}

declare global {
  namespace Express {
    interface Request {
      agent?: AuthenticatedAgent;
    }
  }
}

/** One exit code / failure reason behind the 7-day outcome counts. */
export interface TaskBreakdownRow {
  key: string;
  outcome: TaskOutcomeKind;
  code: number | null;
  name: string;
  count: number;
}
