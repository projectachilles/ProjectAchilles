---
paths:
  - "frontend/src/components/endpoints/tasks/**"
  - "frontend/src/pages/endpoints/TasksPage.tsx"
  - "frontend/src/pages/campaigns/**"
  - "frontend/src/utils/testOutcome.ts"
  - "backend/src/services/outcomes/**"
  - "backend/src/services/campaigns/**"
  - "backend/src/services/agent/{taskVerdict,taskActivity,tasks}.service.ts"
  - "backend/src/services/consoleIdentity/**"
  - "backend/src/api/{campaigns,consoleIdentity}.routes.ts"
  - "backend/src/api/agent/tasks.routes.ts"
---

# Tasks page words and campaigns

### Tasks page words
The Tasks page (rows, run entries, 7-day line, breakdown menus, 30-day strip, agent task history) says what the **test reported**, never a verdict: Blocked, Ran unblocked, Did not complete, Not run, Run failed, Inconclusive, No result; a cyber-hygiene bundle is Compliant / Not compliant. It reads exit codes only (`frontend/src/utils/testOutcome.ts`, backend twin `services/outcomes/taskOutcome.ts`, golden table `taskBucketGolden.json`). **Never label anything there Protected, Prevented, Detected or Unprotected**: those are verdict words, and a verdict also weighs EDR alerts (`testOutcome.test.ts` asserts it for the outcome labels). The bucket ids and API field names (`protected`, `unprotected`, `noVerdict`, `test_error`) are older than the words and stay. Hygiene bundles are counted inside `protected` / `unprotected` and again as a subset (`hygiene_protected` / `hygiene_unprotected` in `task_outcomes_7d.tests`, `hygieneProtected` / `hygieneUnprotected` per activity bucket, breakdown keys `hygiene:<code>`), so the page can draw them apart. The verdict is shown in one place, the detail panel's `TaskVerdictLine` (`useTaskVerdict`), from `GET /api/agent/admin/tasks/:id/verdict` (`services/agent/taskVerdict.service.ts`: `judgeTask` on the task's result documents by exact id; capability `taskVerdict`, backend-only; needs `endpoints:tasks:read` and `analytics:dashboards:read`). It must stay on `judgeTask`, never a rule of its own. `runKeyOf` mirrors `RUN_GROUP_KEY_SCRIPT` for the Open in Analytics link: change both.

### Campaigns
Saved test plans (tests x agents) with one-click runs and an evidence matrix (`services/campaigns/`, `api/campaigns.routes.ts`, `frontend/src/pages/campaigns/`). User docs: `wiki/docs/user-guide/agent-management/campaigns.md`, `wiki/docs/api-reference/campaigns.md`.
- **Snapshot immutability**: `campaign_runs` has no FK to `campaigns`; a run stores a JSON snapshot (name, label, tests, agents, skipped pairs, `started_by_name`). Editing or deleting a campaign never changes a past run, and `GET /api/campaigns/runs` still lists runs of deleted campaigns.
- **`tasks.campaign_run_id`**: any new `tasks` column must also go in `recreateTasksTable`'s `optionalCols` (and its index in the index recreation), or that recreation fails on a database that has it. `campaign_run_id` is there.
- **Shared `resolveTestArtifact`** (`services/agent/testArtifacts.js`): preflight and `createTasks` must both resolve binaries through it so a dry run can never disagree with the real dispatch. Preflight calls it with `hash: false`.
- **Launch is one transaction** (run row + all tasks + notice) whether or not pre-execution notices are on. Partial runs (skipped pairs) throw `PartialRunError` (409 with `skipped`) until `confirm_partial: true`. Limits: 100 tests, 5,000 tasks per run.
- **Org**: the run always uses the campaign's org; a mismatched `org_id` is 403; agents are re-checked against the caller's org at launch (400). `REQUIRE_ORG_ISOLATION` makes no-org callers 403 on every route.
- **Console identity** (`/api/settings/identity`, Settings → General) is backend-only too: `backend-serverless/` reports `consoleIdentity: false`; the frontend hides the General tab and `ConsoleIdentityProvider` skips the fetch.
- **Backend-only**: `backend-serverless/` reports `campaigns: false` in `/api/capabilities` and mounts nothing; the frontend hides the nav entry and routes on that flag.
- **Cell verdicts match Analytics** (`services/outcomes/verdict.ts`, shared with the notice Finished email): Protected > Prevented > Detected > Unprotected > Error, per-stage via `reports/stageOutcome.ts` `classifyStage`. EDR flags come from ES by exact `_id` (`<task_id>` or `<task_id>::<control_id>`, `outcomes/edr.ts`); ES down → exit codes only, `edr.status: 'unavailable'`. `percent_protected` counts prevented + detected as protected (Defense Score basis). If you change the Analytics label rule, change this too. The matrix is async (one ES query per run, chunked by 1,000 ids).
- **Print**: no named `@page` (it adds a blank portrait page after the app shell); `CampaignRunPage` injects `@page { size: landscape }` while mounted, like the Analytics report.
