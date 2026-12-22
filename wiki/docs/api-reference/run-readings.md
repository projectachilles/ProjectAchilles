---
sidebar_position: 12
title: "Run Readings Endpoints"
description: "REST API endpoints for run readings: settings, key test, status, the preview of what is sent, a run's reading, and the review queue for what readings propose."
---

# Run Readings Endpoints

A run reading is a model's explanation of one attack-test run, shown beside the verdict. See the [user guide](../user-guide/integrations/run-readings) for what it is and what it sends.

All routes require authentication: a signed-in session or an [API key](./programmatic-access.md). The settings routes require `integrations:read` or `integrations:write`. A run's reading requires `endpoints:tasks:read` and `analytics:dashboards:read`.

:::info[Docker-style backends only]
Run readings exist only in `backend/` (Docker Compose, the public / on-prem server, Render, Fly.io). `GET /api/capabilities` reports `runReadings: true` there and `runReadings: false` on Vercel, where `backend-serverless/` mounts none of these routes.
:::

A run's reading is the explanation only. A reading's proposal, the result of the console's check of it and the evidence as it was sent are returned by the [proposals](#proposals) endpoints, and only while the install shows proposals to reviewers. No endpoint returns the table of real names.

A person's confirmation of a proposal is a [confirmed override](#confirmed-overrides). An override keeps a copy of the proposal and of the evidence it cites, and its endpoints return that copy whether or not proposals are shown. Creating one needs `RUN_READINGS_CONFIRM=true` in the backend's environment (off by default) and an install that shows proposals.

## Settings

Base path: `/api/integrations/run-readings`

The settings are deployment-wide: one key and one switch for every organization.

### Read the settings

```
GET /api/integrations/run-readings
```

Requires `integrations:read`. The key is never returned.

```json
{
  "configured": true,
  "env_configured": false,
  "enabled": true,
  "provider": "anthropic",
  "model": "claude-opus-5-5",
  "api_key_set": true,
  "batch": true,
  "daily_limit": 300,
  "enabled_at": "2026-12-19T13:40:00.000Z",
  "saved_section": true
}
```

| Field | Meaning |
|-------|---------|
| `configured` | A key is in use, saved or from the environment. |
| `env_configured` | The settings come from the `RUN_READINGS_*` environment variables. Writes are then refused. |
| `enabled` | The switch. Readings are made only when `enabled` and `configured` are both true. |
| `api_key_set` | Whether a key is set. |
| `batch` | Readings are sent through the provider's batch interface. |
| `daily_limit` | The most readings asked for in any 24 hours, across the install. |
| `enabled_at` | When readings were last switched on from the console, or `null`. Runs that finished before are not read. |
| `saved_section` | A key saved from the console is on file. With `env_configured` it is not in use. |
| `review` | Proposals are shown to reviewers: the [proposals](#proposals) endpoints answer. |

### Save the settings

```
POST /api/integrations/run-readings
```

Requires `integrations:write`. A partial update: send only what changes.

```json
{
  "enabled": true,
  "model": "claude-opus-5-5",
  "api_key": "<claude-api-key>",
  "batch": true,
  "daily_limit": 300,
  "review": false
}
```

| Field | Rule |
|-------|------|
| `enabled` | Boolean. |
| `model` | A model id: `claude-` followed by lower-case letters, digits, dots and hyphens. |
| `api_key` | 20 to 512 characters, no spaces. Stored AES-256-GCM encrypted. Omit it to keep the saved key. |
| `batch` | Boolean. |
| `daily_limit` | A whole number from 1 to 5000. |
| `review` | Boolean. Shows proposals to reviewers. Needs a saved key; does not need `enabled`. |

The response is `{ "success": true, "settings": { … } }` with the masked settings above.

| Status | When |
|--------|------|
| `400` | The body fails validation (`details` lists the fields), there is no key to save the settings with (`An API key is required to set up run readings`), or the settings come from the environment (`Run readings are set through environment variables …`). |
| `403` | `REQUIRE_ORG_ISOLATION=true`: the shared settings cannot be changed from an organization account. |

### Remove the key

```
DELETE /api/integrations/run-readings
```

Requires `integrations:write`. Removes the saved key and switch and answers `{ "success": true }`. Stored readings are kept. While the environment supplies the key, this removes only the section saved earlier, which is not in use. `403` with `REQUIRE_ORG_ISOLATION=true`.

### Test the key

```
POST /api/integrations/run-readings/test
```

Requires `integrations:write`. Body: `{ "api_key": "…", "model": "…" }`, both optional. Without `api_key` the saved key is tested; without `model`, the saved model or the default.

The test looks the model up at the provider. It proves the key and the model id, asks for no reading and costs nothing.

```json
{ "success": true, "model": "claude-opus-5-5" }
```

A failed test is a `200` with the reason:

```json
{ "success": false, "error": "The provider refused the API key" }
```

Other `error` values: `Enter an API key to test`, `The provider has no model named <model>`, and `Could not check the key: <cause>`, where the cause is a short fixed text (`the provider could not be reached`, `the request timed out`, `the provider answered <status>`). The provider's own error text is never returned. `403` with `REQUIRE_ORG_ISOLATION=true`.

### Status

```
GET /api/integrations/run-readings/status
```

Requires `integrations:read`. The last background pass and the last 24 hours. The counts are limited to the caller's organization; a caller with no organization gets the install's (`403` with `REQUIRE_ORG_ISOLATION=true`).

```json
{
  "enabled": true,
  "daily_limit": 300,
  "last_pass_at": "2026-12-19T14:05:00.000Z",
  "last_error": null,
  "last_24h": {
    "read": 41,
    "refused": 0,
    "failed": 1,
    "watched": 67,
    "in_batches": 3,
    "input_tokens": 96120,
    "output_tokens": 35480,
    "cache_read_tokens": 81200,
    "cache_write_tokens": 2331
  }
}
```

| Field | Meaning |
|-------|---------|
| `enabled` | Readings are on: the switch is on and a key is in use. |
| `last_pass_at`, `last_error` | When the background pass last ran, and the error that stopped it early, if any. Both are `null` until the first pass. The pass runs every 5 minutes. |
| `read`, `refused`, `failed` | Readings stored in the last 24 hours, by outcome. A refusal is the provider declining the request; a failure is a request that gave no reading. |
| `watched` | Runs whose evidence is still followed (now, not over 24 hours). |
| `in_batches` | Runs waiting for a batch's answer (now). |
| `*_tokens` | Tokens of the last 24 hours' requests, as the provider reported them. |

The daily limit counts the whole install, so an organization's `read` can be well under `daily_limit` while the limit is reached.

### Preview what is sent

```
GET /api/integrations/run-readings/preview
```

Requires `integrations:read`. Returns exactly what a reading of the caller organization's newest finished attack-test run would send: the instructions and the evidence text, names already replaced. It sends nothing and works with readings off. A caller with no organization gets the install's newest run (`403` with `REQUIRE_ORG_ISOLATION=true`).

```json
{
  "available": true,
  "judge": "v1",
  "model": "claude-opus-5-5",
  "run": {
    "task_id": "<task id>",
    "test_name": "Tunnel and exfiltration chain",
    "completed_at": "2026-12-19 13:48:02"
  },
  "instructions": "…",
  "evidence": "…",
  "names_replaced": 4
}
```

- `judge` is the version of the instructions and the evidence format.
- `names_replaced` is the number of real names replaced by stand-ins. The table of names is not returned.
- `completed_at` is the task's completion time in UTC, in SQLite's form.

When there is nothing to show:

```json
{ "available": false, "reason": "no_run" }
```

| `reason` | Meaning |
|----------|---------|
| `no_run` | The organization has no finished attack-test run. |
| `not_readable` | The newest finished run is not one a reading weighs. |
| `evidence_unavailable` | The run's evidence could not be read from Elasticsearch. |

## A run's reading \{#a-runs-reading}

```
GET /api/agent/admin/tasks/:id/reading
```

Requires `endpoints:tasks:read` **and** `analytics:dashboards:read` (the explanation draws on EDR alerts). `404` for a task that does not exist or belongs to another organization.

```json
{
  "success": true,
  "enabled": true,
  "data": {
    "state": "read",
    "text": "Stage 1 ran to completion [E3]. Stage 2 opened its tunnel and was cut off before it finished [E5, E7]. Stage 3 was skipped.",
    "cause_established": true,
    "unsupported": false,
    "cited": [
      { "id": "E3", "kind": "stage", "title": "Stage 1 (T1105): download the tool" },
      { "id": "E5", "kind": "stage", "title": "Stage 2 (T1572): tunnel to the relay" },
      { "id": "E7", "kind": "alert", "title": "EDR alert: Connection to a custom network indicator blocked", "in_run": true }
    ],
    "model": "claude-opus-5-5",
    "read_at": "2026-12-19T14:02:11.000Z"
  }
}
```

- `enabled` says whether readings are on, so a client knows whether a reading can still come.
- `data` is `null` when the run has no reading and none is on its way.

`data.state` is one of:

| `state` | Fields | Meaning |
|---------|--------|---------|
| `read` | all of the above | The model's explanation of the run. |
| `refused` | `model`, `read_at` | The provider declined to read this run's evidence. |
| `waiting` | none | No reading yet, and one is on its way: readings are on, and the run waits in a batch or is looked at within about half an hour. |

For a `read` reading:

| Field | Meaning |
|-------|---------|
| `text` | The explanation, in the model's words, with real names put back. References such as `[E3]` cite evidence items. |
| `cause_established` | `false` when the model said it could not tell from the evidence why the run did not complete. |
| `unsupported` | `true` when the reading concludes something that the console's own check of the evidence did not support. It does not say which conclusion. |
| `cited` | The evidence items the text cites, in the order it first cites them: `id`, `kind` (`test`, `stage`, `stdout`, `stderr`, `rule_verdict` or `alert`) and `title`. An id the evidence does not hold is left in the text and listed nowhere. |
| `cited[].in_run` | Alerts only. Whether the alert is inside the run, as the console decided from its times. |
| `cited[].own_mitigation` | Alerts only, present when `true`: the action on the alert was ProjectAchilles' own mitigation. |
| `model` | The model that answered. |
| `read_at` | When the reading was stored. |

Notes:

- `text` is the model's prose. `in_run`, `own_mitigation` and `unsupported` are decided by the console and are what a client should show beside it. The verdict is [`GET /tasks/:id/verdict`](./agent-admin#task-verdict), and no reading changes it.
- The newest reading that holds an explanation is returned. A later request that failed or was refused does not hide it. A failed request is never returned.
- A cyber-hygiene bundle and a run that finished before readings were switched on have no reading (`data: null`).
- A run is read about 15 minutes after it finishes and can be read again, up to 5 times, while its evidence changes in the 72 hours after it. The answer is not cached.

### In the execution report \{#in-the-execution-report}

```
GET /api/reports/executions?readings=true
```

The execution report's payload carries readings only when asked. With `readings=true`, and for a caller who also has `endpoints:tasks:read`, each run in `runs` that has a reading gets a `reading` object, and `meta.readings` says what became of the request:

| `meta.readings` | Meaning |
|-----------------|---------|
| absent | Readings were not asked for, the caller may not see them, or the report has no runs. No run has a `reading`. |
| `included` | The listed runs carry the readings they have. A run without one has none. |
| `not_listed` | The report has no per-run pages, so no reading was read: it has more than 25 runs, or its list does not hold every run in scope. |

```json
{
  "text": "Stage 1 ran to completion [E3]. Stage 2 opened its tunnel and was cut off before it finished [E5, E7].",
  "causeEstablished": true,
  "unsupported": false,
  "cited": [
    { "id": "E5", "kind": "stage", "title": "Stage 2 (T1572): tunnel to the relay" },
    { "id": "E7", "kind": "alert", "title": "EDR alert: Connection to a custom network indicator blocked", "inRun": true }
  ],
  "model": "claude-opus-5-5",
  "readAt": "2026-12-19T14:02:11.000Z"
}
```

The fields are those of a `read` reading above, in the report's spelling (`causeEstablished`, `cited[].inRun`, `cited[].ownMitigation`, `readAt`). It is the same reading the run's own route returns: the newest that holds an explanation, for the caller's organization, and never a proposed verdict. A run whose task was deleted has none, as on that route. When the readings could not be read, `meta.unavailable` lists `readings` and the report is still served. Any other single value of `readings` is the same as leaving it out; a repeated `readings` parameter is a `400`, like every repeated parameter of this route.

## Proposals \{#proposals}

Base path: `/api/integrations/run-readings/proposals`

What readings propose, for the people who judge whether each proposal is right. See [Reviewing proposals](../user-guide/integrations/run-readings#reviewing-proposals).

- Reading needs `analytics:proposals:read`; recording a judgment needs `analytics:proposals:write` **and a signed-in user's session**. On the judgment route a caller without the permission gets `403 Insufficient permissions`, and an API key, a CLI token or a break-glass session that holds it gets `403 This action requires a signed-in user session`.
- A `read`-scope API key holds `analytics:proposals:read`, so it can read the queue, the evidence included.
- Every route is limited to the caller's organization. Another organization's reading is a `404`. A caller with no organization sees the install's (`403` on every route with `REQUIRE_ORG_ISOLATION=true`).
- While the install does not show proposals (`review: false`), the list, the detail and the judgment route answer `409 Proposals are not shown on this install`. The summary answers either way.
- **A judgment changes no verdict, result or score.**

### Summary

```
GET /api/integrations/run-readings/proposals/summary
```

```json
{
  "review": true,
  "counts": {
    "waiting": { "accepted": 3, "dropped": 1 },
    "reviewed": { "right": 12, "wrong": 2 },
    "toward_more": { "right": 9, "wrong": 1 }
  }
}
```

| Field | Meaning |
|-------|---------|
| `review` | The install shows proposals. When `false`, `counts` is `null`. |
| `counts.waiting` | Proposals nobody has judged, by what the console's check made of them. |
| `counts.reviewed` | Judgments recorded, all time. They outlive the readings, so this can be more than the list shows with `state=reviewed`: a judged reading that the run has since replaced, or that was deleted after 90 days, is counted here and no longer listed. |
| `counts.toward_more` | Of the judged, the proposals that passed the check toward more protection. |

### List

```
GET /api/integrations/run-readings/proposals?state=waiting&check=all&limit=25&offset=0
```

| Parameter | Values | Default |
|-----------|--------|---------|
| `state` | `waiting`, `reviewed`, `all` | `waiting` |
| `check` | `accepted`, `dropped`, `all` | `all` |
| `limit` | 1 to 100 | 25 |
| `offset` | 0 to 100000 | 0 |

Listed is each run's latest reading, when it proposes a change, newest first. "Latest" counts readings that were made: a later request that failed or was refused replaces nothing.

```json
{
  "success": true,
  "total": 4,
  "limit": 25,
  "offset": 0,
  "data": [
    {
      "reading_id": 412,
      "task_id": "0f8b6c1e-…",
      "test": "Encrypted tunnel C2",
      "host": "WS-014",
      "read_at": "2026-12-19T10:32:00.000Z",
      "model": "claude-opus-5-5",
      "rule_state": "detected",
      "kind": "stopped_by_control",
      "stage": 2,
      "weaker_to": "not_applicable",
      "check": { "status": "accepted", "from": "detected", "to": "prevented" },
      "toward_more_protection": true,
      "review": null
    }
  ]
}
```

| Field | Meaning |
|-------|---------|
| `rule_state` | The verdict by rule the reading was given: `protected`, `prevented`, `detected`, `unprotected` or `none`. |
| `kind` | `stopped_by_control`, `alert_detected` or `weaker`. |
| `stage` | The stage the proposal is about; `0` for the run as a whole. |
| `weaker_to` | For a `weaker` proposal, what the run should read as: `detected`, `unprotected` or `no_verdict`. `not_applicable` for the other kinds. |
| `check` | `{ "status": "accepted", "from", "to" }`, `{ "status": "dropped", "reason" }` (the reasons are listed in the [guide](../user-guide/integrations/run-readings#the-check)) or `{ "status": "unknown" }`. |
| `toward_more_protection` | The proposal passed the check and would make the run read more protected. |
| `review` | `null`, or `{ "judgment": "right" \| "wrong", "by", "at" }`. `by` is the reviewer's name, empty when it could not be looked up; never a user id. |

### One proposal

```
GET /api/integrations/run-readings/proposals/:id
```

`:id` is a `reading_id`. The answer's `data` holds the list's fields and:

| Field | Meaning |
|-------|---------|
| `latest` | `false` when a later reading of the run was made (a failed or refused request is not one). Such a reading cannot be judged. |
| `run` | `status`, `started_at`, `ended_at`. |
| `rule_reason` | The rules' reason for the verdict. |
| `stages` | Each stage's `number`, `exit_code` and `report` (`ran`, `blocked`, `did_not_complete`, `skipped`). |
| `proposal` | `kind`, `stage`, `weaker_to`, the model's `reason`, and the ids of the `evidence` it cites. |
| `explanation`, `cause_established` | As in [a run's reading](#a-runs-reading). |
| `evidence` | Every item the model was sent: `id`, `kind`, `title`, `text` and `cited`; for an alert also `in_run`, and `own_mitigation` when true. Real names are put back. |
| `review` | `null`, or `{ "judgment", "note", "by", "at" }`. |

`404 Proposal not found`: no such reading, another organization's, or one that proposes nothing.

### Record a judgment

```
POST /api/integrations/run-readings/proposals/:id/review
```

```json
{ "judgment": "right", "note": "The indicator is set to block, and the alert names the stage's process." }
```

| Field | Rule |
|-------|------|
| `judgment` | `right` or `wrong`. |
| `note` | Optional, up to 1,000 characters. |

The answer is the proposal as above, with `review` filled in. A second judgment on the same reading replaces the first, its note and its reviewer included.

| Status | When |
|--------|------|
| `400` | The body fails validation. |
| `403` | No `analytics:proposals:write`, the caller is not a signed-in user's session, or a caller with no organization under `REQUIRE_ORG_ISOLATION=true`. |
| `404` | No such proposal for the caller's organization, or its stored check cannot be read. |
| `409` | The install does not show proposals, or the run has a later reading (`This run has a later reading, made on newer evidence. Judge that one.`). |

## Confirmed overrides \{#confirmed-overrides}

A person's confirmation of a proposal, or a [change by hand](#changes-by-hand), with a written reason. See [Confirming a proposal](../user-guide/integrations/run-readings#confirming-a-proposal) and [Changing a verdict by hand](../user-guide/analytics/changing-a-verdict). Both are the same kind of record, told apart by `source`, and listed, read and revoked through the routes below.

- Reading needs `analytics:proposals:read`. Confirming and revoking need `analytics:proposals:confirm` (administrator and operator) **and a signed-in user's session**: a caller without the permission (a `read`-scope API key, for one) gets `403 Insufficient permissions`, and an API key, a CLI token or a break-glass session that holds it gets `403 This action requires a signed-in user session`.
- Every route is limited to the caller's organization. Another organization's override is a `404`. A caller with no organization sees the install's (`403` on every route with `REQUIRE_ORG_ISOLATION=true`).
- The list and the detail answer whether or not the install shows proposals. A `read`-scope API key can therefore read an override's snapshot, real names included.

### What the summary and the detail add

`GET /proposals/summary` adds three keys, each only when it says something:

| Field | Meaning |
|-------|---------|
| `confirming` | `true` while this install lets a person confirm a proposal (`RUN_READINGS_CONFIRM=true`). Absent otherwise. |
| `counted` | `true` while the install's rules read overrides: confirming or changing a verdict by hand is switched on. Absent otherwise; an override on record then changes no verdict and no score. |
| `overrides` | The number of overrides on record for the caller's organization, from readings and by hand, revoked ones included. Absent when there are none. |

While confirming is available, `GET /proposals/:id` adds `confirm` beside `data`:

```json
{ "confirm": { "ok": true, "from": "detected", "to": "prevented" } }
```

or `{ "ok": false, "why": "This run already has a confirmed override. Revoke it first." }`. It is a hint for the page, decided from the console's database alone. The confirm route decides again, on the run and its results at that moment.

### Confirm a proposal

```
POST /api/integrations/run-readings/proposals/:id/confirm
```

```json
{ "reason": "The alert names the stage binary and the indicator is set to block." }
```

`reason` is at most 1,000 characters, and at least 10 once control and invisible characters are left out. Answers `201` with the override (the shape below).

| Status | When |
|--------|------|
| `409` | Confirming is off on this install (`Confirming proposals is not switched on for this install`: `RUN_READINGS_CONFIRM` is not `true`), the install does not show proposals (`Proposals are not shown on this install`), the proposal does not pass the check today, the run has a later reading or newer evidence, the run's result changed, the run already has an override that was not revoked, the run has no result in the analytics store or the store cannot be reached, the rules no longer give the verdicts the proposal names, or, for a lowering, the reading holds no record of the EDRs' evidence or an EDR has reported more since. The `error` text says which. |
| `404` | No such proposal in the caller's organization. |
| `403` | Missing permission, or not a signed-in session. |
| `400` | The reason is missing, too short or too long. |

### List \{#list-overrides}

```
GET /api/integrations/run-readings/overrides?state=active&limit=25&offset=0
```

| Parameter | Values | Default |
|-----------|--------|---------|
| `state` | `active` (not revoked: those no longer in effect included), `revoked`, `all` | `active` |
| `limit` | 1 to 100 | 25 |
| `offset` | 0 to 100000 | 0 |

```json
{
  "success": true,
  "data": [
    {
      "id": 4,
      "source": "reading",
      "task_id": "6f0c2f0e-7d57-4b61-9a54-0d2f6a8c1e11",
      "test": "Encrypted tunnel C2",
      "host": "WS-014",
      "kind": "stopped_by_control",
      "stage": 2,
      "from": "detected",
      "to": "prevented",
      "reason": "The alert names the stage binary and the indicator is set to block.",
      "confirmed": { "by": "Ana Ruiz", "at": "2026-12-20T14:02:11.000Z" },
      "revoked": null,
      "effect": "in_effect"
    }
  ],
  "total": 1,
  "limit": 25,
  "offset": 0
}
```

| Field | Meaning |
|-------|---------|
| `source` | `reading` (a person confirmed a reading's proposal) or `manual` (a person changed the verdict by hand). |
| `kind` | `stopped_by_control`, `alert_detected` or `weaker` (a lowering). |
| `stage` | The stage the override is about; `0` for the run as a whole. |
| `from`, `to` | The verdict by rule when the reading was made (for a change by hand, when the person made it), and the confirmed one. |
| `confirmed.by`, `revoked.by` | The person's name, else their email address; an empty string when neither could be looked up. Never a user id. |
| `revoked` | `null`, or `{ "by", "at", "reason" }`. |
| `effect` | `in_effect` (written on the run's results), `pending` (confirmed, not written yet), `stale` (the run's result or the EDR evidence on it changed: on record only), `removing` (revoked, not taken off yet), `removed`, `none`. It is as of the last write or check, so it can lag by up to 6 hours. |

### One override

```
GET /api/integrations/run-readings/overrides/:id
```

The list's fields plus `snapshot`: what the person was shown. For a confirmed proposal (`read_at`, `model`, `rule_reason`, `stages` with exit codes, the `proposal` with the model's reason, the `explanation`, and the cited `evidence` items with real names). `snapshot` is `null` when the stored copy cannot be read. It is bounded: at most 40 cited items, the explanation and each item's text cut at 8,000 characters, the two reasons and each item's title at 2,000. For a change by hand, `{ "source": "manual", "rule_reason", "stages", "evidence" }`: the rules' reason, each stage's `number`, `control_id`, `exit_code` and `report`, and what the EDRs had reported on each result document (see `evidence` below).

### Revoke

```
POST /api/integrations/run-readings/overrides/:id/revoke
```

```json
{ "reason": "The indicator was in audit mode on that host." }
```

Answers `200` with the override. `409 This override was already revoked` for a second revocation: the first one stands. The run can be confirmed again afterwards. Revoking is never refused because confirming or the review is switched off.

### Fields on other endpoints

An override in effect is written on the run's result documents, and other endpoints say so. **All of these are absent while the install's rules read no override** (neither `RUN_READINGS_CONFIRM` nor `MANUAL_VERDICT_OVERRIDES` is `true`). While it is available they are absent on a result no confirmation decides, except the two run-level fields noted in the table.

| Endpoint | Field | Meaning |
|----------|-------|---------|
| `GET /api/analytics/defense-score` | `confirmed: { overrides, setAside }` | Overrides in effect on the results of the period and filters; `setAside` counts the lowerings among them. A count of the period, not of the score: on `basis=latest` a run with a later result of its pair is counted here and is not in the score. Above about 3,000 it is an estimate. |
| `GET /api/reports/executions` | `totals.confirmed` (same shape), `runs[].stages[].confirmed` | The count, and per stage `prevented`, `detected`, `not_prevented` or `not_detected` where the confirmation changes that stage's outcome. An alert confirmed as about a multi-stage run changes no stage and is in the count only. |
| `GET /api/analytics/coverage-matrix` | `confirmed: true` on a cell | The cell's state rests on a confirmation. On a `no_verdict` cell it means a person set an EDR's stop aside. |
| `GET /api/campaigns/runs/:runId` | `confirmed` on a cell | `prevented`, `detected`, `not_prevented` or `not_detected`. |
| `GET /api/agent/admin/tasks/:id/verdict` | `confirmed` | The same four values, when the verdict rests on a confirmation. |
| `GET /api/analytics/executions/paginated` | `confirmed_detected`, `confirmed_stage_detected`, `confirmed_prevented`, `confirmed_stage_prevented`, `confirmed_not_prevented`, `confirmed_not_detected` on a row; `confirmedDetected`, `confirmedPrevented`, `confirmedNotDetected`, `confirmedNotPrevented` on a run | The row fields are present only where true, and so are `confirmedNotDetected` and `confirmedNotPrevented`. `confirmedDetected` and `confirmedPrevented` are on every run, `true` or `false`, like the EDRs' own `<vendor>Detected` and `<vendor>Prevented`. |

## Changes by hand \{#changes-by-hand}

A person changes a run's verdict without a reading, on an install with `MANUAL_VERDICT_OVERRIDES=true`. See [Changing a verdict by hand](../user-guide/analytics/changing-a-verdict). `GET /api/capabilities` answers `"manualOverrides": true` there. The routes are on the task, beside its verdict, and limited to the caller's organization like the task routes (another organization's task is a `404`).

### The run's override

```
GET /api/agent/admin/tasks/:id/override
```

Needs `endpoints:tasks:read` and `analytics:proposals:read`. Answers whatever is switched off:

```json
{ "success": true, "data": { "id": 7, "source": "manual", "...": "the list's fields" }, "counted": true }
```

`data` is the override that was not revoked on the run, from a reading or by hand (the [list's fields](#list-overrides)), or `null`. `counted` is whether the install's rules read overrides at all.

### What can be changed

```
GET /api/agent/admin/tasks/:id/override-options
```

Needs `endpoints:tasks:read`, `analytics:dashboards:read` and `analytics:verdicts:override` (administrator and operator).

```json
{
  "success": true,
  "data": {
    "from": "detected",
    "reason": "Stage 2 did not complete. Defender raised an alert naming the run.",
    "stages": [
      { "number": 1, "control_id": "S1", "exit_code": 101, "report": "ran" },
      { "number": 2, "control_id": "S2", "exit_code": 999, "report": "did_not_complete" }
    ],
    "targets": [
      { "to": "prevented", "kind": "stopped_by_control", "stage": 2 },
      { "to": "unprotected", "kind": "weaker", "stage": 0 }
    ],
    "evidence": {
      "6f0c2f0e-7d57-4b61-9a54-0d2f6a8c1e11::S1": ["defender_detected"],
      "6f0c2f0e-7d57-4b61-9a54-0d2f6a8c1e11::S2": ["defender_detected", "defender_stage_detected"]
    }
  }
}
```

| Field | Meaning |
|-------|---------|
| `from`, `reason` | The verdict the rules give the run now, and their reason. |
| `targets` | The changes the rules allow now, each checked on the run's result documents with the change applied. `stage` is the stage marked stopped, `0` for the run as a whole and for every other kind. Empty when none is possible, with `why` saying why. |
| `evidence` | What the EDRs report on each result document now, by document id: each vendor flag that is set (`<vendor>_detected`, `<vendor>_stage_prevented`, …) and each prevention action (`<vendor>_prevention_action=<value>`). Sent back with the change. |

`409` while changing by hand is off (`Changing a verdict by hand is not switched on for this install`), when the run already has an override that was not revoked, when it is not a finished attack test (a cyber-hygiene result has no verdict to change), or when the analytics store cannot be read.

### Change the verdict

```
POST /api/agent/admin/tasks/:id/override
```

```json
{
  "from": "detected",
  "to": "prevented",
  "stage": 2,
  "evidence": { "6f0c2f0e-7d57-4b61-9a54-0d2f6a8c1e11::S1": ["defender_detected"], "...": "as the options gave it" },
  "reason": "The indicator is set to block and the device timeline shows the connection refused."
}
```

The same permissions as the options, and a signed-in user's session (an API key, a CLI token or a break-glass session gets `403 This action requires a signed-in user session`). `from` and `evidence` are what the options answered; `to` and `stage` one of its `targets`. `reason` is at most 1,000 characters, and at least 10 once control and invisible characters are left out. Everything is decided again under one write lock, on the run as it is: the change is never turned into another. Answers `201` with the override (the [detail's](#one-override) shape, `source: "manual"`).

| Status | When |
|--------|------|
| `409` | Changing by hand is off, the run reads otherwise than `from` (`The run reads differently now than when you opened it. Open it again.`), an EDR reported something not in `evidence` (`The EDRs reported something new on this run since you opened it. Open it again to see it.`), the change is not one of the run's targets, the run already has an override that was not revoked, or the analytics store cannot be read. |
| `404` | No such task in the caller's organization. |
| `403` | Missing permission, or not a signed-in session. |
| `400` | The body does not validate (a reason too short or too long, a verdict that does not exist). |

Revoking is the override's own route, [`POST /overrides/:id/revoke`](#revoke), with `analytics:proposals:confirm`.

## Environment variables

`RUN_READINGS_API_KEY`, `RUN_READINGS_ENABLED`, `RUN_READINGS_MODEL`, `RUN_READINGS_BATCH`, `RUN_READINGS_DAILY_LIMIT` and `RUN_READINGS_REVIEW` configure readings without the console. `RUN_READINGS_CONFIRM=true` lets a person confirm a proposal on this install; it is read whether or not the others are set, and nothing else turns it on. They come before anything saved through `POST /`. `MANUAL_VERDICT_OVERRIDES=true` lets a person change a verdict by hand; it does not need any of the others. See [Environment Variables](../deployment/environment-variables#run-readings).
