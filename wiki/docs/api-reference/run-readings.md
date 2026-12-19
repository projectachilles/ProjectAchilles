---
sidebar_position: 12
title: "Run Readings Endpoints"
description: "REST API endpoints for run readings: settings, key test, status, the preview of what is sent, and a run's reading."
---

# Run Readings Endpoints

A run reading is a model's explanation of one attack-test run, shown beside the verdict. See the [user guide](../user-guide/integrations/run-readings) for what it is and what it sends.

All routes require authentication: a signed-in session or an [API key](./programmatic-access.md). The settings routes require `integrations:read` or `integrations:write`. A run's reading requires `endpoints:tasks:read` and `analytics:dashboards:read`.

:::info[Docker-style backends only]
Run readings exist only in `backend/` (Docker Compose, the public / on-prem server, Render, Fly.io). `GET /api/capabilities` reports `runReadings: true` there and `runReadings: false` on Vercel, where `backend-serverless/` mounts none of these routes.
:::

No endpoint returns a reading's proposal, the result of the console's check of it, the stage findings, the evidence as it was sent or the table of real names. A run's reading is the explanation only.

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
  "daily_limit": 300
}
```

| Field | Rule |
|-------|------|
| `enabled` | Boolean. |
| `model` | A model id: `claude-` followed by lower-case letters, digits, dots and hyphens. |
| `api_key` | 20 to 512 characters, no spaces. Stored AES-256-GCM encrypted. Omit it to keep the saved key. |
| `batch` | Boolean. |
| `daily_limit` | A whole number from 1 to 5000. |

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

## Environment variables

`RUN_READINGS_API_KEY`, `RUN_READINGS_ENABLED`, `RUN_READINGS_MODEL`, `RUN_READINGS_BATCH` and `RUN_READINGS_DAILY_LIMIT` configure readings without the console. They come before anything saved through `POST /`. See [Environment Variables](../deployment/environment-variables#run-readings).
