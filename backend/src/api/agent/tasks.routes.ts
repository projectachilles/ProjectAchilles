import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import type { Request } from 'express';
import { asyncHandler, AppError } from '../../middleware/error.middleware.js';
import { getUserId, hasRequestPermission, requirePermission, validateRequestOrgId } from '../../middleware/clerk.middleware.js';
import { assertAgentsInOrg, assertRowInOrg, callerOrg, listOrgScope, requestOrgOrCaller } from '../../middleware/orgScope.js';
import {
  createTasks,
  createTasksBatch,
  createCommandTasks,
  createUpdateTasks,
  createUninstallTasks,
  getNextTask,
  updateTaskStatus,
  submitResult,
  listTasks,
  listTasksGrouped,
  getTask,
  cancelTask,
  retryTask,
  deleteTask,
  updateTaskNotes,
  sanitizeTaskForAdmin,
  markTaskIngested,
  markIngestionFailed,
  TerminalStateRejection,
} from '../../services/agent/tasks.service.js';
import { summarizeTask } from '../../services/agent/taskResultSummary.js';
import { runWithNotice } from '../../services/notices/notices.service.js';
import { redactNoticeSummaries } from '../../services/notices/redact.js';
import { ingestResult } from '../../services/agent/results.service.js';
import { retryPendingIngestions } from '../../services/agent/ingestionWorker.service.js';
import { alertsService } from '../integrations.routes.js';
import { validate } from '../../middleware/validation.js';
import { uiLimiterKey } from '../../middleware/rateLimitKeys.js';
import { UpdateTaskStatusSchema, TaskResultSchema } from '../../schemas/agent.schemas.js';
import { resolveRequesterLabels, withoutEmail } from '../../services/agent/requesterLabel.js';
import { getAgentRunRecency, getTestRunRecency, MAX_RECENCY_TESTS } from '../../services/agent/testRunHistory.js';
import { TASK_BREAKDOWN_KEY_RE } from '../../services/outcomes/taskOutcome.js';
import { getTaskActivity } from '../../services/agent/taskActivity.service.js';
import { getTaskVerdict } from '../../services/agent/taskVerdict.service.js';
import { runReadingView } from '../../services/readings/view.js';
import { overridesHonoured } from '../../services/readings/config.js';
import { ALREADY_OVERRIDDEN, makeManualOverride, manualOptions, type ManualChange } from '../../services/readings/manualOverride.js';
import { activeOverrideOf, overrideById } from '../../services/readings/store.js';
import { overrideDetail, overrideSummary } from '../../services/readings/overrides.js';
import { applyProjection } from '../../services/readings/overrideProjection.js';
import { ManualOverrideSchema } from '../../schemas/readings.schemas.js';
import { requireUserSession } from '../../middleware/userSession.middleware.js';
import { sessionRowIsLive } from '../../services/auth/sessions.js';
import { getIdentityDirectory } from '../../services/identity/directory.js';
import { IntegrationsSettingsService } from '../../services/integrations/settings.js';
import { parseTimeZone } from '../timeZoneParam.js';
import {
  CreateTaskSchema,
  CreateTaskBatchSchema,
  CreateCommandTaskSchema,
  CreateUpdateTaskSchema,
  CreateUninstallTaskSchema,
  UpdateTaskNotesSchema,
} from '../../schemas/admin.schemas.js';
import type {
  CreateTaskRequest,
  CreateCommandTaskRequest,
  TaskStatus,
  ListTasksRequest,
  TaskType,
  Task,
  TaskResult,
} from '../../types/agent.js';

// ============================================================================
// Agent-facing router (requireAgentAuth applied at mount time)
// ============================================================================

export const agentTasksRouter = Router();

/**
 * GET /tasks
 * Fetch the next pending task for the authenticated agent.
 * Returns 204 if no tasks are available.
 */
agentTasksRouter.get( // nosemgrep: semgrep.rules.projectachilles-clerk-auth-missing -- agent device route: mounted behind requireAgentAuth in api/agent/index.ts
  '/tasks',
  asyncHandler(async (req, res) => {
    const agent = req.agent;
    if (!agent) {
      throw new AppError('Agent authentication required', 401);
    }

    const task = getNextTask(agent.id);

    if (!task) {
      res.status(204).send();
      return;
    }

    res.json({ success: true, data: task });
  })
);

/**
 * PATCH /tasks/:id/status
 * Update the status of a task owned by the authenticated agent.
 * Body: { status: TaskStatus }
 */
agentTasksRouter.patch(
  '/tasks/:id/status',
  validate(UpdateTaskStatusSchema),
  asyncHandler(async (req, res) => {
    const agent = req.agent;
    if (!agent) {
      throw new AppError('Agent authentication required', 401);
    }

    const { status, error: errorMsg } = req.body as { status: TaskStatus; error?: string };

    try {
      const task = updateTaskStatus(req.params.id, agent.id, status, errorMsg);
      res.json({ success: true, data: task });
    } catch (err) {
      if (err instanceof TerminalStateRejection) {
        // Idempotent: server already has final outcome. 2xx so the agent's
        // reporter doesn't loop trying to PATCH a terminal task.
        res.setHeader('F0-Task-State', 'terminal-idempotent');
        res.json({ success: true, data: err.task, idempotent: true });
        return;
      }
      throw err;
    }
  })
);

/**
 * POST /tasks/:id/result
 * Submit execution result for a task owned by the authenticated agent.
 * Body: TaskResult
 */
agentTasksRouter.post(
  '/tasks/:id/result',
  validate(TaskResultSchema),
  asyncHandler(async (req, res) => {
    const agent = req.agent;
    if (!agent) {
      throw new AppError('Agent authentication required', 401);
    }

    const result = req.body as TaskResult;

    let task;
    try {
      task = submitResult(req.params.id, agent.id, result);
    } catch (err) {
      if (err instanceof TerminalStateRejection) {
        // Idempotent: server already has a final outcome. Skip ES ingestion
        // and alerts (those ran at the original completion). Returning 2xx
        // signals success so the agent's queue.Drain deletes its file and
        // stops the resubmission storm.
        res.setHeader('F0-Task-State', 'terminal-idempotent');
        res.json({ success: true, data: err.task, idempotent: true });
        return;
      }
      throw err;
    }

    // Result is now durably stored in SQLite (tasks.result column). ES
    // ingestion is best-effort on the fast path: try synchronously, and
    // on failure leave es_ingested=0 for the background retry worker
    // (services/agent/ingestionWorker.service.ts) to drain later. We
    // ALWAYS return 200 to the agent because:
    //   1. The data is durable. No retry from the agent is necessary.
    //   2. Re-submission of terminal tasks is handled idempotently above
    //      (TerminalStateRejection -> 200) so agents won't deadlock.
    const stored = task.result ?? result;
    if (task.type === 'execute_test') {
      try {
        // The stored result, not the request: its host and end were checked (submitResult).
        await ingestResult(task, stored);
        markTaskIngested(task.id);
      } catch (err) {
        markIngestionFailed(task.id);
        console.error(
          '[ES Ingestion] task %s queued for retry (sync attempt failed): %s',
          task.id,
          err instanceof Error ? err.message : err,
        );
      }

      // Alert evaluation is non-critical for ack — let it run async and
      // log on failure. Even if ingestion failed, alerts still evaluate
      // against whatever data IS in ES.
      alertsService.evaluateAndNotify(
        task.payload.test_name,
        stored.hostname ?? 'unknown',
      ).catch((err) => {
        console.error('[Alerts] Evaluation failed for task %s:', task.id,
          err instanceof Error ? err.message : err);
      });
    }

    res.json({ success: true, data: task });
  })
);

// ============================================================================
// Admin router (Clerk auth required)
// ============================================================================

export const adminTasksRouter = Router();

// Clerk auth is applied at mount time in the parent router.

/**
 * POST /admin/tasks
 * Create tasks for one or more agents.
 * Body: CreateTaskRequest + org_id
 */
adminTasksRouter.post(
  '/tasks',
  requirePermission('endpoints:tasks:create'),
  validate(CreateTaskSchema),
  asyncHandler(async (req, res) => {
    const userId = getUserId(req.auth);
    if (!userId) {
      throw new AppError('Unable to determine user identity', 401);
    }

    const { org_id, ...taskRequest } = req.body as CreateTaskRequest & { org_id: string };
    validateRequestOrgId(org_id, req.auth);
    assertAgentsInOrg(taskRequest.agent_ids, callerOrg(req));

    // The notice belongs to the tasks' (validated) org.
    const taskIds = runWithNotice(
      { type: 'run_now', createdBy: userId, orgId: org_id },
      (noticeId) => createTasks(taskRequest, org_id, userId, { noticeId }),
    );

    res.status(201).json({ success: true, data: { task_ids: taskIds } });
  })
);

/**
 * POST /admin/tasks/batch
 * Run several tests at once: every request's tasks are created under ONE
 * pre-execution notice (one email), all-or-nothing like a single Run Now.
 * Body: { org_id, requests: CreateTaskRequest[] } (1..50 requests)
 * Returns: { task_ids: string[][] } in request order.
 */
adminTasksRouter.post(
  '/tasks/batch',
  requirePermission('endpoints:tasks:create'),
  validate(CreateTaskBatchSchema),
  asyncHandler(async (req, res) => {
    const userId = getUserId(req.auth);
    if (!userId) {
      throw new AppError('Unable to determine user identity', 401);
    }

    const { org_id, requests } = req.body as { org_id: string; requests: CreateTaskRequest[] };
    validateRequestOrgId(org_id, req.auth);
    assertAgentsInOrg(requests.flatMap((r) => r.agent_ids), callerOrg(req));

    const taskIds = runWithNotice(
      { type: 'run_now', createdBy: userId, orgId: org_id },
      (noticeId) => createTasksBatch(requests, org_id, userId, { noticeId }),
    );

    res.status(201).json({ success: true, data: { task_ids: taskIds } });
  })
);

/**
 * POST /admin/tasks/command
 * Create command execution tasks for one or more agents.
 * Body: CreateCommandTaskRequest + org_id
 */
adminTasksRouter.post(
  '/tasks/command',
  requirePermission('endpoints:tasks:command'),
  validate(CreateCommandTaskSchema),
  asyncHandler(async (req, res) => {
    const userId = getUserId(req.auth);
    if (!userId) {
      throw new AppError('Unable to determine user identity', 401);
    }

    const { org_id, ...cmdRequest } = req.body as CreateCommandTaskRequest & { org_id: string };
    validateRequestOrgId(org_id, req.auth);
    assertAgentsInOrg(cmdRequest.agent_ids, callerOrg(req));

    const taskIds = createCommandTasks(cmdRequest, org_id, userId);

    res.status(201).json({ success: true, data: { task_ids: taskIds } });
  })
);

/**
 * POST /admin/tasks/update
 * Create update_agent tasks for one or more agents.
 * Body: { org_id?: string, agent_ids: string[] } (org_id defaults to the caller's)
 */
adminTasksRouter.post(
  '/tasks/update',
  requirePermission('endpoints:tasks:create'),
  validate(CreateUpdateTaskSchema),
  asyncHandler(async (req, res) => {
    const userId = getUserId(req.auth);
    if (!userId) {
      throw new AppError('Unable to determine user identity', 401);
    }

    const { org_id, agent_ids } = req.body as { org_id?: string; agent_ids: string[] };
    const orgId = requestOrgOrCaller(req, org_id);
    assertAgentsInOrg(agent_ids, callerOrg(req));

    const taskIds = createUpdateTasks(agent_ids, orgId, userId);

    res.status(201).json({ success: true, data: { task_ids: taskIds } });
  })
);

/**
 * POST /admin/tasks/uninstall
 * Create uninstall tasks for one or more agents.
 * Body: { org_id?: string, agent_ids: string[], cleanup?: boolean } (org_id defaults to the caller's)
 */
adminTasksRouter.post(
  '/tasks/uninstall',
  requirePermission('endpoints:agents:delete'),
  validate(CreateUninstallTaskSchema),
  asyncHandler(async (req, res) => {
    const userId = getUserId(req.auth);
    if (!userId) {
      throw new AppError('Unable to determine user identity', 401);
    }

    const { org_id, agent_ids, cleanup } = req.body as { org_id?: string; agent_ids: string[]; cleanup?: boolean };
    const orgId = requestOrgOrCaller(req, org_id);
    assertAgentsInOrg(agent_ids, callerOrg(req));

    const taskIds = createUninstallTasks(agent_ids, orgId, userId, cleanup ?? false);

    res.status(201).json({ success: true, data: { task_ids: taskIds } });
  })
);

/**
 * GET /admin/tasks
 * List tasks with optional filters.
 * Query params: agent_id, org_id, status, type, limit, offset
 */
adminTasksRouter.get(
  '/tasks',
  requirePermission('endpoints:tasks:read'),
  asyncHandler(async (req, res) => {
    const filters: ListTasksRequest = {
      agent_id: req.query.agent_id as string | undefined,
      org_id: listOrgScope(req),
      status: req.query.status as TaskStatus | undefined,
      type: req.query.type as TaskType | undefined,
      search: req.query.search as string | undefined,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      offset: req.query.offset ? parseInt(req.query.offset as string, 10) : undefined,
    };

    const result = listTasks(filters);

    // Strip env_vars from admin responses
    result.tasks = result.tasks.map(sanitizeTaskForAdmin);

    res.json({ success: true, data: result });
  })
);

/**
 * 404 "Task not found" unless the task exists and, for a caller with an
 * organization, belongs to it.
 */
function requireTaskInScope(req: Request): void {
  const org = callerOrg(req);
  const task = getTask(req.params.id);
  assertRowInOrg(task.org_id, org, 'Task');
}

const TEST_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Requests one user may make to the recency endpoint per minute. */
export const TEST_RECENCY_MAX_PER_MINUTE = 30;

/**
 * The recency queries read the whole task history of an organization (from
 * an index, but still every row) and SQLite is synchronous, so the general
 * API budget (1,000 per 15 minutes) is too generous here. The console asks
 * once each time a run dialog opens. Per user, like the general limiter.
 */
const testRecencyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: TEST_RECENCY_MAX_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: uiLimiterKey,
  message: { success: false, error: 'Too many requests, please try again later' },
});

/**
 * GET /admin/tasks/test-recency[?test_uuids=<uuid>[,<uuid>...]]
 * For the host picker's "not run recently" filter: `agents` is when each agent
 * last ran ANY test, `runs` when it last ran each given test (empty without
 * test_uuids). Both say whether a run is queued. Org-scoped like the task lists.
 */
adminTasksRouter.get(
  '/tasks/test-recency',
  requirePermission('endpoints:tasks:read'),
  testRecencyLimiter,
  asyncHandler(async (req, res) => {
    const raw = typeof req.query.test_uuids === 'string' ? req.query.test_uuids : '';
    const testUuids = [...new Set(raw.split(',').map((u) => u.trim()).filter(Boolean))];
    if (testUuids.length > MAX_RECENCY_TESTS) throw new AppError(`At most ${MAX_RECENCY_TESTS} test_uuids`, 400);
    if (testUuids.some((u) => !TEST_UUID_RE.test(u))) throw new AppError('Invalid test_uuids', 400);

    const org = listOrgScope(req);
    res.json({
      success: true,
      data: { runs: getTestRunRecency(testUuids, org), agents: getAgentRunRecency(org) },
    });
  })
);

const GROUPED_TASK_TYPES: ReadonlySet<string> = new Set<TaskType>(['execute_test', 'execute_command', 'update_agent', 'uninstall']);

/** The type pills of the grouped list and its activity strip: `type` may list several ("update_agent,uninstall"). */
function parseTaskTypes(value: unknown): TaskType[] {
  const types = typeof value === 'string' && value ? value.split(',').map((t) => t.trim()).filter(Boolean) : [];
  if (types.some((t) => !GROUPED_TASK_TYPES.has(t))) throw new AppError('Invalid task type', 400);
  return types as TaskType[];
}

/** A day of the activity strip on the grouped list: two ISO instants, both optional, the end not before the start. */
function parseCreatedRange(from: unknown, to: unknown): { created_from?: string; created_to?: string } {
  const instant = (value: unknown): string | undefined => {
    if (value === undefined || value === '') return undefined;
    // An ISO instant with its zone only: a date-only or local form would be read in the server's zone.
    const iso = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value);
    const ms = iso ? Date.parse(value as string) : Number.NaN;
    if (!Number.isFinite(ms)) throw new AppError('Invalid date range', 400);
    return new Date(ms).toISOString();
  };
  const range = { created_from: instant(from), created_to: instant(to) };
  if (range.created_from && range.created_to && range.created_from > range.created_to) throw new AppError('Invalid date range', 400);
  return range;
}

/** Requests one user may make to the task activity endpoint per minute. */
export const TASK_ACTIVITY_MAX_PER_MINUTE = 20;

/**
 * The strip reads every task of the last 30 days and parses each finished
 * one's result, synchronously (better-sqlite3): about 1.3 s on 50,000 bundle
 * tasks, during which the process serves nothing else. The page asks once a
 * minute and after its own actions (a retry, a cancel, a new filter); the
 * general budget (1,000 per 15 minutes) would let one caller keep the server
 * busy. Per user, like the general limiter.
 */
const taskActivityLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: TASK_ACTIVITY_MAX_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: uiLimiterKey,
  message: { success: false, error: 'Too many requests, please try again later' },
});

/**
 * GET /admin/tasks/activity
 * Tasks per local day over the last 30 days, by creation time and by the run
 * timeline's buckets, for the strip above the Tasks list. `tz` is the IANA zone
 * the days are cut in (UTC when absent); `type` and `search` as the grouped list.
 * Not the status filter or an outcome tile: the strip shows the split itself.
 * Declared before /tasks/:id, which would take "activity" for an id.
 */
adminTasksRouter.get(
  '/tasks/activity',
  requirePermission('endpoints:tasks:read'),
  taskActivityLimiter,
  asyncHandler(async (req, res) => {
    const tz = parseTimeZone(req.query.tz);
    const types = parseTaskTypes(req.query.type);
    const search = typeof req.query.search === 'string' && req.query.search ? req.query.search : undefined;
    res.json({ success: true, data: getTaskActivity({ org_id: listOrgScope(req), types, search }, tz) });
  })
);

/**
 * GET /admin/tasks/grouped
 * List tasks grouped by run (a batch, or the batches of one announced run of one
 * test) with server-side pagination. limit, offset and total count runs.
 *
 * `detail=summary` returns each task in its light form: what a list draws of
 * its payload and result, no output and no per-control detail (summarizeTask).
 * GET /tasks/:id has the whole task. Without it the response is unchanged.
 */
adminTasksRouter.get(
  '/tasks/grouped',
  requirePermission('endpoints:tasks:read'),
  asyncHandler(async (req, res) => {
    const types = parseTaskTypes(req.query.type);
    const createdRange = parseCreatedRange(req.query.from, req.query.to);

    const breakdown = typeof req.query.breakdown === 'string' && req.query.breakdown ? req.query.breakdown : undefined;
    if (breakdown !== undefined && !TASK_BREAKDOWN_KEY_RE.test(breakdown)) throw new AppError('Invalid breakdown', 400);

    const detail = req.query.detail === undefined || req.query.detail === '' ? 'full' : req.query.detail;
    if (detail !== 'full' && detail !== 'summary') throw new AppError('Invalid detail', 400);

    const filters: ListTasksRequest = {
      agent_id: req.query.agent_id as string | undefined,
      org_id: listOrgScope(req),
      status: req.query.status as TaskStatus | undefined,
      types,
      breakdown,
      ...createdRange,
      search: req.query.search as string | undefined,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      offset: req.query.offset ? parseInt(req.query.offset as string, 10) : undefined,
    };

    // An org caller sees only its own org's tasks (filters.org_id) and, per
    // ruling R21, only its own org's notices.
    const org = callerOrg(req);
    const result = listTasksGrouped(filters, org ? { kind: 'org', orgId: org } : { kind: 'all' });

    // Notice errors can name recipients (`not accepted: a@…`); only callers
    // who can read the notice settings see them as-is.
    const fullNoticeErrors = hasRequestPermission(req, 'integrations:read');

    // Who asked for each task, resolved once per distinct creator (Clerk lookups
    // are cached). It is personal data: the rows are already limited to the
    // caller's org, and emails go only to user admins.
    const showEmails = hasRequestPermission(req, 'settings:users:manage');
    const labels = await resolveRequesterLabels(
      result.groups.flatMap((g) => g.tasks.map((t) => t.created_by)),
      org,
    );
    const requesterLabel = (t: { created_by: string }) => {
      const label = labels.get(t.created_by);
      if (!label) return null;
      return showEmails ? label : withoutEmail(label);
    };

    // Strip env_vars from admin responses
    for (const group of result.groups) {
      group.tasks = group.tasks.map((t) => ({
        // A light task is not a Task (no output, a short payload); it only goes out as JSON.
        ...(detail === 'summary' ? (summarizeTask(t) as unknown as Task) : sanitizeTaskForAdmin(t)),
        created_by_label: requesterLabel(t),
      }));
      group.payload = { ...group.payload, env_vars: undefined };
      if (group.notices && !fullNoticeErrors) group.notices = redactNoticeSummaries(group.notices);
    }

    res.json({ success: true, data: result });
  })
);

/**
 * GET /admin/tasks/:id
 * Get a single task by ID.
 */
adminTasksRouter.get(
  '/tasks/:id',
  requirePermission('endpoints:tasks:read'),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    const task = sanitizeTaskForAdmin(getTask(req.params.id));

    res.json({ success: true, data: task });
  })
);

/**
 * GET /admin/tasks/:id/verdict
 * The verdict of a finished test task by the rule Analytics, campaigns and the
 * Finished email share (exit codes plus the EDR flags on its result documents),
 * for the Tasks page's detail panel, which itself shows what the test reported.
 * `data` is null when the task has no verdict (not a test, still running, or
 * failed with no proof an EDR stopped it). It names EDR findings, so it needs
 * the Analytics read permission as well as the task's.
 */
adminTasksRouter.get(
  '/tasks/:id/verdict',
  requirePermission('endpoints:tasks:read'),
  requirePermission('analytics:dashboards:read'),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    res.json({ success: true, data: await getTaskVerdict(getTask(req.params.id)) });
  })
);

/**
 * GET /api/agent/admin/tasks/:id/reading
 * A model's explanation of the run, beside the verdict by rule: the text, the
 * evidence items it cites, the model and the time. `data` is null when the run
 * has no reading and none is on its way; `enabled` says whether readings are
 * on, so a page knows whether one can still come. It never returns what else
 * a reading holds (a proposed verdict, the stage findings, the evidence as
 * sent, the table of real names): see `services/readings/view.ts`. The text
 * draws on the EDR's alerts, so it needs the Analytics read permission as well
 * as the task's.
 */
function readingsAreOn(): boolean {
  try {
    const settings = new IntegrationsSettingsService().getRunReadingsSettings();
    return !!settings && settings.enabled && settings.configured;
  } catch {
    return false;
  }
}

adminTasksRouter.get(
  '/tasks/:id/reading',
  requirePermission('endpoints:tasks:read'),
  requirePermission('analytics:dashboards:read'),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    const enabled = readingsAreOn();
    res.json({ success: true, data: runReadingView(req.params.id, { enabled, nowMs: Date.now() }), enabled });
  })
);

/**
 * GET /api/agent/admin/tasks/:id/override
 * The override in effect on this run, if any: a reading's proposal a person
 * confirmed or a change by hand, with who made it, when and why. Answers
 * whatever is switched off, as the overrides list does: an override that
 * exists has to stay findable and revocable. `counted` beside it says whether
 * this install's rules read an override at all, so the console never calls
 * one the run's verdict where nothing counts it.
 */
adminTasksRouter.get(
  '/tasks/:id/override',
  requirePermission('endpoints:tasks:read'),
  requirePermission('analytics:proposals:read'),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    const row = activeOverrideOf(req.params.id);
    res.json({ success: true, data: row ? overrideSummary(row) : null, counted: overridesHonoured() });
  })
);

/**
 * GET /api/agent/admin/tasks/:id/override-options
 * What a person may change this run's verdict to by hand, now: the verdict the
 * rules give it, the changes the rules allow (each proved on the run's
 * documents), and the EDR evidence on them, which the change sends back.
 * 409 while the install has changing by hand off (`MANUAL_VERDICT_OVERRIDES`).
 */
adminTasksRouter.get(
  '/tasks/:id/override-options',
  requirePermission('endpoints:tasks:read'),
  requirePermission('analytics:dashboards:read'),
  requirePermission('analytics:verdicts:override'),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    res.json({ success: true, data: await manualOptions(req.params.id, callerOrg(req)) });
  })
);

/** The name shown beside a person's change. A lookup that fails is not a reason to lose the change. */
async function nameOf(userId: string): Promise<string | null> {
  try {
    const user = await getIdentityDirectory().getUser(userId);
    return user.name || user.email || null;
  } catch {
    return null;
  }
}

/**
 * POST /api/agent/admin/tasks/:id/override
 * A person changes the run's verdict by hand, with a written reason: a
 * signed-in session only (no API key, CLI token or break-glass session). The
 * same moves a reading's proposal can make, refused when the run reads
 * otherwise, or carries other EDR evidence, than the person was shown. The
 * override is then written on the run's result documents; when that write
 * fails it is on record as pending and the next pass writes it.
 */
adminTasksRouter.post(
  '/tasks/:id/override',
  requirePermission('endpoints:tasks:read'),
  requirePermission('analytics:dashboards:read'),
  requirePermission('analytics:verdicts:override'),
  requireUserSession(),
  validate(ManualOverrideSchema),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    const userId = getUserId(req.auth);
    if (!userId) throw new AppError('Authentication required', 401);
    const change = req.body as ManualChange;
    const name = await nameOf(userId);
    const cookie = (res.locals.oidcSession as { cookieValue?: string } | undefined)?.cookieValue;
    let id: number;
    try {
      id = await makeManualOverride(req.params.id, callerOrg(req), change, {
        userId,
        name,
        sessionLive: () => cookie === undefined || sessionRowIsLive(cookie),
      });
    } catch (err) {
      // The index that allows one override in effect per run, answered as the route's own refusal.
      if ((err as { code?: unknown } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new AppError(ALREADY_OVERRIDDEN, 409);
      throw err;
    }
    console.log(`[Overrides] Verdict changed by hand for task ${req.params.id}: ${change.from} to ${change.to} (override ${id}, by ${userId})`);
    // The record stands whatever happens next; a write that fails here is finished by the next pass.
    try {
      await applyProjection(id);
    } catch (err) {
      console.warn(`[Overrides] Override ${id}: its result documents could not be updated, will try again: ${err instanceof Error ? err.message : String(err)}`);
    }
    res.status(201).json({ success: true, data: overrideDetail(overrideById(id)!) });
  })
);

/**
 * POST /tasks/:id/cancel
 * Cancel a task (set status to expired).
 */
adminTasksRouter.post(
  '/tasks/:id/cancel',
  requirePermission('endpoints:tasks:cancel'),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    const task = cancelTask(req.params.id);

    res.json({ success: true, data: sanitizeTaskForAdmin(task) });
  })
);

/**
 * POST /tasks/:id/retry
 * Re-dispatch a terminal execute_test task as a new pending task.
 * Requires the task-creation permission (it creates a task); command tasks
 * are rejected by the service so this route can't sidestep the stricter
 * endpoints:tasks:command permission.
 */
adminTasksRouter.post(
  '/tasks/:id/retry',
  requirePermission('endpoints:tasks:create'),
  asyncHandler(async (req, res) => {
    const userId = getUserId(req.auth);
    if (!userId) {
      throw new AppError('Unable to determine user identity', 401);
    }

    // The clone keeps the original task's org, so the notice belongs to it.
    // getTask throws 404 for an unknown or other-org id before any notice is created.
    requireTaskInScope(req);
    const original = getTask(req.params.id);
    // The clone runs on the original task's agent: it must be in the caller's
    // org too, whatever org the old task row was recorded under.
    assertAgentsInOrg([original.agent_id], callerOrg(req));
    const orgId = original.org_id;
    const task = runWithNotice(
      { type: 'manual_retry', createdBy: userId, orgId },
      (noticeId) => retryTask(req.params.id, userId, noticeId),
    );

    res.status(201).json({ success: true, data: sanitizeTaskForAdmin(task) });
  })
);

/**
 * DELETE /tasks/:id
 * Delete a terminal task (completed/failed/expired); 409 for an active one.
 * The row is archived in deleted_tasks with who deleted it, not discarded.
 */
adminTasksRouter.delete(
  '/tasks/:id',
  requirePermission('endpoints:tasks:delete'),
  asyncHandler(async (req, res) => {
    requireTaskInScope(req);
    deleteTask(req.params.id, getUserId(req.auth) ?? null);
    res.json({ success: true, data: null });
  })
);

/**
 * PATCH /tasks/:id/notes
 * Update the notes for a task.
 * Body: { content: string }
 */
adminTasksRouter.patch(
  '/tasks/:id/notes',
  requirePermission('endpoints:tasks:notes'),
  validate(UpdateTaskNotesSchema),
  asyncHandler(async (req, res) => {
    const userId = getUserId(req.auth);
    if (!userId) {
      throw new AppError('Unable to determine user identity', 401);
    }

    const { content } = req.body as { content: string };
    requireTaskInScope(req);

    const task = updateTaskNotes(req.params.id, content, userId);

    res.json({ success: true, data: sanitizeTaskForAdmin(task) });
  })
);

/**
 * POST /admin/ingestion/retry
 * Manually drain the ES ingestion backlog. Mirrors the Vercel cron
 * endpoint /api/cron/retry-ingestion in serverless deployments — gives
 * Docker / Render / Fly.io / Railway operators a uniform "force-drain
 * now" surface alongside the automatic 5-minute setInterval worker.
 *
 * Returns a RetryReport: { attempted, succeeded, failed, permanentlyFailed }.
 * Bounded by MAX_INGEST_ATTEMPTS (10) per task — tasks at the cap are
 * counted in `permanentlyFailed` but not retried until their attempt
 * counter is manually reset.
 */
adminTasksRouter.post(
  '/ingestion/retry',
  requirePermission('endpoints:tasks:create'),
  asyncHandler(async (_req, res) => {
    const report = await retryPendingIngestions();
    res.json({ success: true, data: report });
  })
);
