// Run readings settings routes, mounted at /api/integrations/run-readings.
//
// Permission model (as the EDR integrations):
//   - integrations:read   → masked settings, status, the preview of what is sent
//   - integrations:write  → save, test and remove the provider key
// The settings are deployment-wide: one key and one switch, read by the
// background pass. The preview and the counts are limited to the caller's
// organization. A run's explanation is served beside its verdict, by
// `GET /api/agent/admin/tasks/:id/reading`.
//
// The proposals routes (`/proposals…`) are the review queue: what readings
// propose, for the people who judge whether a proposal is right.
//   - analytics:proposals:read   → the list and one proposal with its evidence
//   - analytics:proposals:write  → record a judgment; a signed-in user's
//     session only, never an API key, a CLI token or a break-glass session
// They answer only while the install has switched the review on, and only for
// the caller's organization. A judgment changes no verdict, result or score.
//
// The confirmed overrides (`/proposals/:id/confirm`, `/overrides…`) are the
// record of a proposal a person confirmed.
//   - analytics:proposals:confirm → confirm a proposal, revoke an override; a
//     signed-in user's session only
//   - analytics:proposals:read    → the list and one override
// Confirming is off unless the deployment sets RUN_READINGS_CONFIRM=true
// (`confirmationAvailable()`). Listing and revoking answer whatever is switched off.
// A confirmed override reaches the verdict rules and the score as fields on
// the run's result documents (services/readings/overrideProjection.ts), which
// those rules read only while confirming is available.

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { getUserId, requireClerkAuth, requirePermission } from '../middleware/clerk.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { callerOrg } from '../middleware/orgScope.js';
import { requireUserSession } from '../middleware/userSession.middleware.js';
import { validate, validateQuery } from '../middleware/validation.js';
import {
  OverrideListQuerySchema, OverrideRevokeSchema, ProposalConfirmSchema, ProposalJudgmentSchema, ProposalListQuerySchema,
  RunReadingsSettingsSchema, RunReadingsTestSchema,
} from '../schemas/readings.schemas.js';
import { sessionRowIsLive } from '../services/auth/sessions.js';
import { getIdentityDirectory } from '../services/identity/directory.js';
import { IntegrationsSettingsService } from '../services/integrations/settings.js';
import { userText } from '../services/readings/anthropicProvider.js';
import { categoryOf, collectReadingInput } from '../services/readings/collector.js';
import { RUN_READINGS_DEFAULT_MODEL, RUN_READINGS_PROVIDER, confirmationAvailable, overridesHonoured } from '../services/readings/config.js';
import type { RunReadingsSettings } from '../services/readings/config.js';
import { buildEvidencePack } from '../services/readings/evidencePack.js';
import { NO_DOCUMENT, applyProjection, clearProjection, liveCheck, readLiveRun } from '../services/readings/overrideProjection.js';
import { confirmable, overrideDetail, overrideSummary, runStillMatches, snapshotOf } from '../services/readings/overrides.js';
import { lastPass } from '../services/readings/pass.js';
import { providerFor } from '../services/readings/provider.js';
import { checkView, proposalDetail, proposalSummary, proposingAnswer, towardMore } from '../services/readings/review.js';
import { JUDGE_VERSION, RUBRIC } from '../services/readings/rubric.js';
import {
  activeOverrideOf, countsSince, evidenceMovedOn, insertOverride, inWriteTransaction, isLatestRead, listOverrides, listProposals, loadRunTask,
  newestFinishedRun, overrideById, proposalCounts, readingById, revokeOverride, saveReview,
} from '../services/readings/store.js';
import type { OverrideFilter, OverrideRow, ProposalFilter, ReadingRow } from '../services/readings/store.js';

const router = Router();
router.use(requireClerkAuth());

const settingsService = () => new IntegrationsSettingsService();

const ENV_MESSAGE = 'Run readings are set through environment variables (RUN_READINGS_API_KEY) and cannot be changed here. Remove them to configure run readings from the console.';

/**
 * One key and one switch serve every organization of the deployment, so in
 * multi-tenant mode (REQUIRE_ORG_ISOLATION=true) no organization account may
 * change them, as with the EDR integrations. There they are set through the
 * RUN_READINGS_* environment variables.
 */
function requireDeploymentScopeForReadingsWrite(_req: Request, _res: Response, next: NextFunction): void {
  if (process.env.REQUIRE_ORG_ISOLATION === 'true') {
    next(new AppError(
      'Run readings are shared by every organization in this deployment, so they cannot be changed from an organization account when REQUIRE_ORG_ISOLATION=true. Configure them with the RUN_READINGS_* environment variables.',
      403,
    ));
    return;
  }
  next();
}

/** GET /api/integrations/run-readings — masked settings (the key is never returned). */
router.get('/', requirePermission('integrations:read'), (_req, res) => {
  res.json(settingsService().getRunReadingsSettingsMasked());
});

/** POST /api/integrations/run-readings — save settings (partial update). */
router.post('/', requirePermission('integrations:write'), requireDeploymentScopeForReadingsWrite, validate(RunReadingsSettingsSchema), asyncHandler(async (req, res) => {
  const svc = settingsService();
  // The environment outranks a saved section, so a save would change nothing and look as if it had.
  if (svc.isEnvRunReadingsConfigured()) throw new AppError(ENV_MESSAGE, 400);
  try {
    svc.saveRunReadingsSettings(req.body as Partial<Pick<RunReadingsSettings, 'enabled' | 'model' | 'api_key' | 'batch' | 'daily_limit' | 'review'>>);
  } catch (err) {
    throw new AppError(err instanceof Error ? err.message : String(err), 400);
  }
  res.json({ success: true, settings: svc.getRunReadingsSettingsMasked() });
}));

/**
 * DELETE /api/integrations/run-readings — remove the saved key and switch.
 * Stored readings stay. While the environment supplies the key, this removes
 * only a section saved earlier, which is not in use.
 */
router.delete('/', requirePermission('integrations:write'), requireDeploymentScopeForReadingsWrite, asyncHandler(async (_req, res) => {
  try {
    settingsService().deleteRunReadingsSettings();
  } catch (err) {
    throw new AppError(err instanceof Error ? err.message : String(err), 400);
  }
  res.json({ success: true });
}));

/**
 * POST /api/integrations/run-readings/test — prove the key and the model by
 * looking the model up. Asks for no reading and costs nothing.
 */
router.post('/test', requirePermission('integrations:write'), requireDeploymentScopeForReadingsWrite, validate(RunReadingsTestSchema), asyncHandler(async (req, res) => {
  const { api_key, model } = req.body as { api_key?: string; model?: string };
  const stored = settingsService().getRunReadingsSettings();
  const key = api_key || stored?.api_key;
  if (!key) {
    res.json({ success: false, error: 'Enter an API key to test' });
    return;
  }
  const provider = await providerFor({ provider: RUN_READINGS_PROVIDER, model: model ?? stored?.model ?? RUN_READINGS_DEFAULT_MODEL, api_key: key });
  const checked = await provider.check();
  res.json(checked.ok ? { success: true, model: checked.model } : { success: false, error: checked.error });
}));

/** GET /api/integrations/run-readings/status — the last pass and the last 24 hours, for the caller's organization. */
router.get('/status', requirePermission('integrations:read'), (req, res) => {
  const org = callerOrg(req);
  const settings = settingsService().getRunReadingsSettingsMasked();
  const pass = lastPass();
  res.json({
    enabled: settings.enabled && settings.configured,
    daily_limit: settings.daily_limit,
    last_pass_at: pass?.at ?? null,
    last_error: pass?.error ?? null,
    last_24h: countsSince(new Date(Date.now() - 24 * 60 * 60_000).toISOString(), org),
  });
});

/**
 * GET /api/integrations/run-readings/preview — exactly what a reading of the
 * organization's newest finished run would send: the instructions and the
 * evidence text, names already replaced. Sends nothing; works with readings
 * off, so an administrator can read it before switching them on.
 */
router.get('/preview', requirePermission('integrations:read'), asyncHandler(async (req, res) => {
  const task = newestFinishedRun(callerOrg(req));
  if (!task) {
    res.json({ available: false, reason: 'no_run' });
    return;
  }
  const collected = await collectReadingInput(task);
  if (!collected.ok) {
    res.json({ available: false, reason: collected.reason });
    return;
  }
  const built = buildEvidencePack(collected.input);
  if (!built) {
    res.json({ available: false, reason: 'not_readable' });
    return;
  }
  res.json({
    available: true,
    judge: JUDGE_VERSION,
    model: settingsService().getRunReadingsSettingsMasked().model,
    run: { task_id: task.id, test_name: task.payload?.test_name ?? '', completed_at: task.completed_at ?? null },
    instructions: RUBRIC,
    evidence: userText(built.pack),
    names_replaced: Object.keys(built.names).length,
  });
}));

// ---------------------------------------------------------------------------
// The review queue
// ---------------------------------------------------------------------------

const REVIEW_OFF = 'Proposals are not shown on this install';

const reviewOn = (): boolean => settingsService().getRunReadingsSettingsMasked().review;

/** The reading a proposals route was asked for: the caller's organization's, and one that proposes a change. */
function proposalRow(req: Request): ReadingRow {
  if (!reviewOn()) throw new AppError(REVIEW_OFF, 409);
  const org = callerOrg(req);
  const id = Number(req.params.id);
  const row = Number.isSafeInteger(id) && id > 0 ? readingById(id) : null;
  // Another organization's reading is not found, as its task would be.
  if (!row || (org && row.org_id !== org) || !proposingAnswer(row)) throw new AppError('Proposal not found', 404);
  return row;
}

/**
 * GET /api/integrations/run-readings/proposals/summary — whether the install
 * shows proposals, and how many wait. The console asks this before it draws
 * the Proposals tab, so it answers with the review off too.
 *
 * More keys, each present only when it says something: `confirming` (true
 * while this install lets a person confirm a proposal), `counted` (true while
 * the rules count an override, a confirmed proposal or a change by hand) and `overrides` (how
 * many confirmed overrides the caller's organization has on record, revoked
 * ones included: they stay findable and revocable with everything switched
 * off, so the console must know there is something to show).
 */
router.get('/proposals/summary', requirePermission('analytics:proposals:read'), (req, res) => {
  const org = callerOrg(req);
  const onRecord = listOverrides({ state: 'all', limit: 1, offset: 0, org }).total;
  const more = {
    ...(confirmationAvailable() ? { confirming: true } : {}),
    ...(overridesHonoured() ? { counted: true } : {}),
    ...(onRecord > 0 ? { overrides: onRecord } : {}),
  };
  if (!reviewOn()) {
    res.json({ review: false, counts: null, ...more });
    return;
  }
  res.json({ review: true, counts: proposalCounts(org), ...more });
});

/** GET /api/integrations/run-readings/proposals — each run's latest reading that proposes a change, newest first. */
router.get('/proposals', requirePermission('analytics:proposals:read'), validateQuery(ProposalListQuerySchema), (req, res) => {
  if (!reviewOn()) throw new AppError(REVIEW_OFF, 409);
  const query = req.query as unknown as Pick<ProposalFilter, 'state' | 'check' | 'limit' | 'offset'>;
  const { rows, total } = listProposals({ ...query, org: callerOrg(req) });
  res.json({ success: true, data: rows.map(proposalSummary), total, limit: query.limit, offset: query.offset });
});

const MOVED_ON = 'This run was looked at again on newer evidence after this reading. Look at its latest reading.';
const ALREADY_OVERRIDDEN = 'This run already has a confirmed override. Revoke it first.';

/**
 * Whether the console should offer to confirm this proposal: every refusal
 * the confirm route gives from the database alone, in the route's own words
 * (an override in effect, the stored check, a later reading, a run that is
 * gone, has no result or is no longer the run the reading was given). What is
 * left to the route is the analytics store: the run's result documents, and
 * what the rules make of them. It is a hint for the page, read outside any
 * lock: the route decides.
 */
function confirmHint(row: ReadingRow): { ok: true; from: string; to: string } | { ok: false; why: string } {
  if (activeOverrideOf(row.task_id)) return { ok: false, why: ALREADY_OVERRIDDEN };
  const can = confirmable(row);
  if (!can.ok) return { ok: false, why: can.why };
  if (!isLatestRead(row.id, row.task_id) || evidenceMovedOn(row)) return { ok: false, why: MOVED_ON };
  const task = loadRunTask(row.task_id);
  const run = runStillMatches(task, row, can.pack, can.proposal);
  if (!run.ok) return { ok: false, why: run.why };
  // A run that failed with no result has no document for a confirmation to change.
  if (!task?.result) return { ok: false, why: NO_DOCUMENT };
  return { ok: true, from: can.proposal.from, to: can.proposal.to };
}

/**
 * GET /api/integrations/run-readings/proposals/:id — one proposal with the
 * evidence the model was sent. While this release lets a person confirm a
 * proposal, `confirm` beside it says whether this one can be (`confirmHint`).
 */
router.get('/proposals/:id', requirePermission('analytics:proposals:read'), (req, res) => {
  const row = proposalRow(req);
  res.json({ success: true, data: proposalDetail(row), ...(confirmationAvailable() ? { confirm: confirmHint(row) } : {}) });
});

/** The name shown beside a person's action. A lookup that fails is not a reason to lose the action. */
async function nameOf(userId: string): Promise<string | null> {
  try {
    const user = await getIdentityDirectory().getUser(userId);
    return user.name || user.email || null;
  } catch {
    return null;
  }
}

/**
 * POST /api/integrations/run-readings/proposals/:id/review — record whether
 * the proposal is right. It is a record of what a person made of it and
 * nothing more: the run's verdict, its results and the score stay as the rules
 * gave them. A second judgment replaces the first.
 */
router.post(
  '/proposals/:id/review',
  requirePermission('analytics:proposals:write'),
  requireUserSession(),
  validate(ProposalJudgmentSchema),
  asyncHandler(async (req, res) => {
    const row = proposalRow(req);
    const userId = getUserId(req.auth);
    if (!userId) throw new AppError('Authentication required', 401);
    const answer = proposingAnswer(row);
    const check = checkView(row.checked);
    // A proposal whose stored check cannot be read back is not listed, and is not judged.
    if (!answer || check.status === 'unknown') throw new AppError('Proposal not found', 404);
    const { judgment, note } = req.body as { judgment: 'right' | 'wrong'; note?: string };

    const name = await nameOf(userId);

    // The write lock first: the look and the write must see the same readings.
    inWriteTransaction(() => {
      // Looked at inside the write: the pass may have stored a later reading of the run meanwhile.
      if (!isLatestRead(row.id, row.task_id)) {
        throw new AppError('This run has a later reading, made on newer evidence. Judge that one.', 409);
      }
      saveReview({
        reading_id: row.id,
        task_id: row.task_id,
        org_id: row.org_id,
        judgment,
        note: note || null,
        proposal_kind: answer.proposal.kind,
        check_status: check.status,
        check_from: check.status === 'accepted' ? check.from : null,
        check_to: check.status === 'accepted' ? check.to : null,
        toward_more: towardMore(row.checked) ? 1 : 0,
        reviewed_by: userId,
        reviewed_by_name: name,
        reviewed_at: new Date().toISOString(),
      });
    });
    res.json({ success: true, data: proposalDetail(row) });
  }),
);

// ---------------------------------------------------------------------------
// Confirmed overrides
// ---------------------------------------------------------------------------

const CONFIRM_OFF = 'Confirming proposals is not switched on for this install';

/** The index that allows one override in effect per run, answered as the route's own refusal. */
function uniqueOr409<T>(write: () => T): T {
  try {
    return write();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new AppError(ALREADY_OVERRIDDEN, 409);
    throw err;
  }
}

/**
 * POST /api/integrations/run-readings/proposals/:id/confirm — a person
 * confirms what a reading proposes, with a written reason. Refused in this
 * release (`confirmationAvailable()`), and then only: a signed-in session; a
 * proposal the console's check passes today as it did when it was stored, of
 * a kind the verdict rules honour; a run nothing was asked about on newer
 * evidence since; a run whose result is still what the reading was given, in
 * the database and in the analytics store; a run the rules alone still read
 * as the proposal's starting verdict, and read as the proposed one with the
 * confirmation; a run with no override in effect.
 *
 * The override is then written on the run's result documents. When that write
 * fails the override is on record as `pending` and the next pass writes it:
 * the answer's `effect` says which.
 */
router.post(
  '/proposals/:id/confirm',
  requirePermission('analytics:proposals:confirm'),
  requireUserSession(),
  validate(ProposalConfirmSchema),
  asyncHandler(async (req, res) => {
    if (!confirmationAvailable()) throw new AppError(CONFIRM_OFF, 409);
    const asked = proposalRow(req);
    const userId = getUserId(req.auth);
    if (!userId) throw new AppError('Authentication required', 401);
    const { reason } = req.body as { reason: string };
    // The waits come first: the person's name, and the run's result documents. Everything that decides is
    // then read and written under one write lock, so nothing (the run's result, a later reading, the session)
    // can change between the look and the write; the documents read here are held to the run's result there.
    const name = await nameOf(userId);
    const taskBefore = loadRunTask(asked.task_id);
    const live = taskBefore ? await readLiveRun(taskBefore) : null;
    const sessionCookie = (res.locals.oidcSession as { cookieValue?: string } | undefined)?.cookieValue;
    const { id, row, proposal } = uniqueOr409(() => inWriteTransaction(() => {
      if (sessionCookie !== undefined && !sessionRowIsLive(sessionCookie)) throw new AppError('Not signed in', 401);
      const row = readingById(asked.id);
      const detail = row ? proposalDetail(row) : null;
      if (!row || !detail) throw new AppError('Proposal not found', 404);
      const can = confirmable(row);
      if (!can.ok) throw new AppError(can.why, 409);
      const { proposal, pack } = can;
      if (!isLatestRead(row.id, row.task_id) || evidenceMovedOn(row)) {
        throw new AppError(MOVED_ON, 409);
      }
      const task = loadRunTask(row.task_id);
      const run = runStillMatches(task, row, pack, proposal);
      if (!run.ok) throw new AppError(run.why, 409);
      if (activeOverrideOf(row.task_id)) throw new AppError(ALREADY_OVERRIDDEN, 409);
      if (!live) throw new AppError('The run this proposal is about no longer exists', 409);
      if (!live.ok) throw new AppError(live.why, 409);
      // On the run as it is now: its documents are its result, and the rules give the two verdicts the proposal names.
      const checked = liveCheck(task!, categoryOf(task!), proposal, run.controlId, live.run, row.evidence);
      if (!checked.ok) throw new AppError(checked.why, 409);
      const id = insertOverride({
        source: 'reading',
        task_id: row.task_id,
        org_id: row.org_id,
        reading_id: row.id,
        kind: proposal.kind,
        stage: proposal.stage,
        control_id: run.controlId,
        from_state: proposal.from,
        to_state: proposal.to,
        reason,
        test: detail.test,
        host: detail.host,
        snapshot: JSON.stringify(snapshotOf(detail, proposal)),
        confirmed_by: userId,
        confirmed_by_name: name,
        confirmed_at: new Date().toISOString(),
        projection_docs: JSON.stringify(checked.docs),
      });
      return { id, row, proposal };
    }));
    console.log(`[Run readings] Proposal confirmed for task ${row.task_id}: ${proposal.from} to ${proposal.to} (override ${id}, by ${userId})`);
    // The record stands whatever happens next; a write that fails here is finished by the next pass.
    try {
      await applyProjection(id);
    } catch (err) {
      console.warn(`[Run readings] Override ${id}: its result documents could not be updated, will try again: ${err instanceof Error ? err.message : String(err)}`);
    }
    res.status(201).json({ success: true, data: overrideDetail(overrideById(id)!) });
  }),
);

/** The override a route was asked for: the caller's organization's. */
function overrideRow(req: Request): OverrideRow {
  const org = callerOrg(req);
  const id = Number(req.params.id);
  const row = Number.isSafeInteger(id) && id > 0 ? overrideById(id) : null;
  if (!row || (org && row.org_id !== org)) throw new AppError('Override not found', 404);
  return row;
}

/**
 * GET /api/integrations/run-readings/overrides — the confirmed overrides,
 * those in effect by default (`state=revoked` or `all` for the others). Answers whether or not proposals are shown
 * and whether or not confirming is available: an override that exists has to
 * be findable, and revocable, whatever was switched off since.
 */
router.get('/overrides', requirePermission('analytics:proposals:read'), validateQuery(OverrideListQuerySchema), (req, res) => {
  const query = req.query as unknown as Pick<OverrideFilter, 'state' | 'limit' | 'offset'>;
  const { rows, total } = listOverrides({ ...query, org: callerOrg(req) });
  res.json({ success: true, data: rows.map(overrideSummary), total, limit: query.limit, offset: query.offset });
});

/** GET /api/integrations/run-readings/overrides/:id — one override with what the person was shown. */
router.get('/overrides/:id', requirePermission('analytics:proposals:read'), (req, res) => {
  res.json({ success: true, data: overrideDetail(overrideRow(req)) });
});

/**
 * POST /api/integrations/run-readings/overrides/:id/revoke — take a confirmed
 * override out of effect, with a written reason. The row stays, as history.
 * Never refused for a switch: revoking must work when confirming does not.
 * Its fields are then taken off the run's result documents; when that write
 * fails the next pass does it, and the answer's `effect` is `removing`.
 */
router.post(
  '/overrides/:id/revoke',
  requirePermission('analytics:proposals:confirm'),
  requireUserSession(),
  validate(OverrideRevokeSchema),
  asyncHandler(async (req, res) => {
    const row = overrideRow(req);
    const userId = getUserId(req.auth);
    if (!userId) throw new AppError('Authentication required', 401);
    const { reason } = req.body as { reason: string };
    const name = await nameOf(userId);
    const sessionCookie = (res.locals.oidcSession as { cookieValue?: string } | undefined)?.cookieValue;
    inWriteTransaction(() => {
      if (sessionCookie !== undefined && !sessionRowIsLive(sessionCookie)) throw new AppError('Not signed in', 401);
      if (!revokeOverride(row.id, { userId, name, atIso: new Date().toISOString(), reason })) {
        throw new AppError('This override was already revoked', 409);
      }
    });
    console.log(`[Run readings] Override ${row.id} revoked for task ${row.task_id} (by ${userId})`);
    try {
      await clearProjection(row.id);
    } catch (err) {
      console.warn(`[Run readings] Override ${row.id}: its result documents could not be updated, will try again: ${err instanceof Error ? err.message : String(err)}`);
    }
    res.json({ success: true, data: overrideDetail(overrideById(row.id)!) });
  }),
);

export default router;
