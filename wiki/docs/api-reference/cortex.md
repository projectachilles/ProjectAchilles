---
sidebar_position: 10
title: "Cortex XDR Endpoints"
description: "REST API endpoints for the Palo Alto Cortex XDR integration: alerts, correlation, endpoint posture, settings, sync and auto-resolve."
---

# Cortex XDR Endpoints

All Cortex XDR endpoints require Clerk authentication. Analytics endpoints
require the `analytics:dashboards:read` permission; integration endpoints require
`integrations:read` or `integrations:write`.

All analytics endpoints return `400 {"success": false, "error": "Cortex XDR integration is not configured"}`
until the integration is configured.

:::info[Docker-style backends only]
The Cortex XDR integration exists only in `backend/` (Docker Compose, the public /
on-prem server, Render, Fly.io). `GET /api/capabilities` reports `cortex: true`
there and `cortex: false` on Vercel, where `backend-serverless/` mounts no Cortex
routes.
:::

:::warning[Not validated on a real tenant yet]
The integration is built from Palo Alto's public documentation. See
[Palo Alto Cortex XDR](../user-guide/integrations/cortex).
:::

## Analytics Endpoints

Base path: `/api/analytics/cortex`

The alert, trend and correlation endpoints run the
[CrowdStrike analytics queries](./crowdstrike#analytics-endpoints) against the
`achilles-cortex` index, so parameters and response shapes match. Only the
differences are listed here.

| Difference from CrowdStrike | Detail |
|-----------------------------|--------|
| Posture score | `/correlation/scores` carries the Achilles protection score in `ztaScore` (the field name is kept for compatibility). It is not a Palo Alto score. |
| Source filter | `GET /alerts` also accepts `sourceType`, and each alert has a `source_type`. |
| Evidence flags | Technique coverage reads `f0rtika.cortex_*`. |
| Posture endpoints | `/posture/*` replaces `/zta-score`. |

### Alerts

```
GET /api/analytics/cortex/alerts/summary
GET /api/analytics/cortex/alerts
GET /api/analytics/cortex/alerts/trend
```

Same parameters and shapes as the [CrowdStrike alert endpoints](./crowdstrike#alerts),
including the [`from` / `to` window](./crowdstrike#window-parameters) and the
[`source` and `severity` filters](./crowdstrike#alert-feed-filters).

| Query param | Description |
|-------------|-------------|
| `sourceType` | `agent` (raised by the Cortex endpoint agent) or `other` (firewall, analytics, correlation rule, third party). Any other value is ignored. Only `GET /alerts` takes it. |

`prevention_action` is `blocked` or `null`. It is `blocked` only on an `agent`
alert whose action is `BLOCKED` or `PROMPT_BLOCK` and which names at most one
stage and one test. An alert's `status` is `new`, `in_progress` or `resolved`, as
Cortex reported it at the last read.

### Technique Coverage and Cross-Correlation

```
GET  /api/analytics/cortex/correlation/scores
GET  /api/analytics/cortex/correlation/techniques
GET  /api/analytics/cortex/correlation/detection-rate
GET  /api/analytics/cortex/correlation/technique-coverage
GET  /api/analytics/cortex/correlation/alerts-for-test
POST /api/analytics/cortex/correlation/alerts-for-tests
```

Same execution set, evidence rule and response shapes as the
[CrowdStrike Technique Coverage](./crowdstrike#technique-coverage) (default window:
last 30 days) and [Cross-Correlation](./crowdstrike#cross-correlation) endpoints.
The host scope is the stored Cortex endpoint list, falling back to hosts that
raised a Cortex alert. `/correlation/alerts-for-test` requires `techniques` and
`timestamp` (`400` otherwise); `windowMinutes` (default 30), `hostname`,
`binaryName` and `bundleName` are optional. `POST /correlation/alerts-for-tests`
answers many executions in one request (same body, limits and response as the
[Defender batch endpoint](./defender#cross-correlation)).

### Posture

```
GET /api/analytics/cortex/posture/status
GET /api/analytics/cortex/posture/endpoint-health?days=<n>
GET /api/analytics/cortex/posture/protection-score?days=<n>
GET /api/analytics/cortex/posture/profiles
GET /api/analytics/cortex/posture/exclusion-gaps?from=<iso>&to=<iso>
```

These endpoints read the local snapshot in `achilles-cortex-posture`; they never
call Cortex XDR. The posture pass writes it with a sync, every 6 hours. `days` is
1-365, default 30.

Four parts are read separately: `endpoints`, `profiles`, `prevention_rules` and
`legacy_exceptions`. **Always read a part's state before its data**: an empty list
of a part that wasn't read well says nothing.

| `state` | Meaning |
|---------|---------|
| `ok` | Read. `count` is the number of stored documents. |
| `not_available` | Cortex answered `404`. Nothing of it is stored. |
| `refused` | Cortex answered `403`. What the last good read stored is kept. |
| `error` | Any other failure. What the last good read stored is kept. |

- **`/posture/status`**: `{ timestamp, parts }`. `parts` maps each part to
  `{ state, count, error?, at }`; `count` is `null` unless the state is `ok`. Both
  are `null` before the first pass.
- **`/posture/endpoint-health`**: `{ latest, trend }`, each point
  `{ timestamp, counts }`. `counts` has `total`, `connected`, `disconnected`,
  `lost`, `partially_protected`, `unprotected`, `content_outdated` and `isolated`.
  A count is `null` when no endpoint reports the field.
- **`/posture/protection-score`**: `{ latest, trend }`. `latest` has `timestamp`,
  `score` (0-100, `null` when no endpoint could be scored), `protected`, `scored`,
  `total` and `checks`: `[ { id, label, evaluated, passed } ]` with the ids
  `reporting`, `operational`, `content_up_to_date` and `prevention_policy`.
  `scored` below `total` means that some endpoints report nothing the checks can
  use. `trend` is `[ { timestamp, score } ]`. See
  [Protection score](../user-guide/analytics/cortex#protection-score).
- **`/posture/profiles`**: `{ state, error?, items }`. `state` is one of the above,
  or `not_read` before the first pass. Each item has `profile_id`, `name`,
  `platform`, `is_default`, `usage_count` and `modified_at`.
- **`/posture/exclusion-gaps`**: `{ critical, gaps, notes }`. `from` / `to` limit
  `gaps` only.

`latest` of endpoint health and score is `null` while the `endpoints` part is
`not_available`. After a refused or failed read it is the last good one, with its
own `timestamp`.

Fields of `/posture/exclusion-gaps`:

| Field | Content |
|-------|---------|
| `critical[]` | `kind` (`certificate_trust`, `folder_exclusion`, `agent_exclusion`), `source` (`prevention_rule`, `legacy_exception`), `name`, `value`, `scope`, `narrowed_by`, `detail`. A `narrowed_by` that isn't empty names further conditions, so the rule covers less than `kind` says. A legacy exception is only a mention, with `value: null`. |
| `gaps[]` | Unprotected runs that a rule without further conditions covers: `testUuid`, `hostname`, `path`, `rule`, `lastRunAt` |
| `notes[]` | What the report could not check. Sentences: one per part that wasn't read well, one that names active prevention rules with conditions Achilles can't read (not those whose readable path covers neither the test folders nor the agent), and one that names legacy exceptions whose text it can't read. Then the codes `cert_unavailable` (Achilles has no active signing certificate to compare) and `cert_thumbprint_unchecked` (a rule names a certificate by a thumbprint that Achilles can't compare). With any of the sentences, an empty `critical` doesn't mean that nothing covers Achilles: check in Cortex XDR. |

## Integration Endpoints

Base path: `/api/integrations/cortex`

### Configuration

```
GET    /api/integrations/cortex
POST   /api/integrations/cortex
DELETE /api/integrations/cortex
POST   /api/integrations/cortex/test
```

- **`GET /cortex`** (`integrations:read`): masked settings. The key is never
  returned, only `api_key_set`. Returns `configured`, `env_configured`, `api_url`,
  `api_key_id`, `key_type`, `permission_mode`, `label`, `poll_interval_minutes`,
  `backfill_days` and `auto_resolve_mode`. Not configured: only `configured` and
  `env_configured`.
- **`POST /cortex`** (`integrations:write`): save settings (partial update).
  `api_url`, `api_key_id` and `api_key` are required on the first save, and a
  changed `api_url` or `api_key_id` requires the `api_key` (`400` otherwise).
  Refused with `400` while the credentials come from `CORTEX_*` environment
  variables. A background sync starts after saving. A new `api_url` clears the
  checkpoints. Saving `permission_mode: "read_only"` turns an `enabled`
  auto-resolve mode into `disabled` (`dry_run` is kept). The response is
  `{ success, elasticsearch }`, with the
  [Elasticsearch readiness](./overview.md#edr-elasticsearch-readiness) of the key.
- **`DELETE /cortex`** (`integrations:write`): remove the stored settings. Refused
  with `400` for env-configured credentials. Data in Elasticsearch is kept.
- **`POST /cortex/test`** (`integrations:write`): read alerts and endpoints with
  the body's `api_url`, `api_key_id`, `api_key` and `key_type`; omitted fields come
  from the stored settings. The stored key is only used with the stored URL and key
  ID. What Cortex answers comes back with HTTP 200, a refused key included:

  ```jsonc
  { "success": true, "message": "Connected to Cortex XDR. Alerts API v2: 12 alert(s) in the last 24 hours",
    "alerts": { "ok": true, "detail": "Alerts API v2: 12 alert(s) in the last 24 hours" },
    "endpoints": { "ok": true, "detail": "40 endpoint(s) visible" } }
  ```

  or `{ "success": false, "error": "...", "alerts": {...}, "endpoints": {...} }`.
  The alerts decide `success`. `400` means the request could not be tested (a bad
  URL, a missing key).

**`POST /cortex` body** (every field optional on an edit):

```jsonc
{
  "api_url": "https://api-<tenant>.xdr.<region>.paloaltonetworks.com",
  "api_key_id": "<key-id>",
  "api_key": "<api-key>",
  "key_type": "advanced",         // or "standard"
  "label": "Production tenant",
  "permission_mode": "read_only", // or "response"
  "poll_interval_minutes": 5,     // 1-1440
  "backfill_days": 30             // 1-90
}
```

| Field | Validation |
|-------|------------|
| `api_url` | `https`, the bare host under `paloaltonetworks.com`, no path or port. A missing `api-` is added. |
| `api_key_id` | 1-64 characters, no spaces |
| `api_key` | 1-4096 characters, no spaces |
| `label` | Up to 120 characters |

Schema failures return `400` with `error` and `details`. Auto-resolve is not part
of this body; use its own route.

With `REQUIRE_ORG_ISOLATION=true`, `POST`, `DELETE`, `/test`, `/sync` and
`PUT /auto-resolve/mode` return `403` (the Cortex XDR configuration is
deployment-wide); use the `CORTEX_*` environment variables.

### Sync

```
POST /api/integrations/cortex/sync
GET  /api/integrations/cortex/sync/status
```

- **`POST /cortex/sync`** (`integrations:write`): start a manual sync. Body
  `{ "reset": true }` (optional) clears the checkpoints first, so the initial
  backfill runs again. Returns **`202`** at once and runs in the background:

  ```json
  { "success": true, "data": { "started": true, "inProgress": true } }
  ```

  If a sync is already running nothing new starts and `reset` isn't applied:
  `202` with `{ "started": false, "inProgress": true }`. `400` when not configured.
- **`GET /cortex/sync/status`** (`integrations:read`):

  | Field | Description |
  |-------|-------------|
  | `inProgress` | A sync is running |
  | `lastAttemptAt` | Start time of the last sync |
  | `lastAlertSync` | Start of the last clean read of this tenant's alerts |
  | `late_alerts_limited` | `true` when the tenant refuses the search by arrival time: an alert that arrives more than 14 days after its creation is missed |
  | `skippedAlerts` | Alerts the last sync skipped because they name neither a host nor an endpoint |
  | `duplicateAlerts`, `duplicateAlertsAt` | Alerts that came twice in one read, and when. Another alert may be missing then. Kept until a reset or another tenant. |
  | `lastError` | `{ stage, message, at }` of the last failure (`setup` or `alerts`), or `null` |
  | `lastSyncResult` | The last run: `alerts` (`fetched`, `synced`, `filtered`, `duplicates`, `errors`), the passes after it, and `posture` when that pass ran |

  `inProgress`, `lastAttemptAt`, `lastError`, `skippedAlerts` and `lastSyncResult`
  are held in memory and reset on restart.

### Auto-Resolve

```
GET /api/integrations/cortex/auto-resolve/status
PUT /api/integrations/cortex/auto-resolve/mode
GET /api/integrations/cortex/auto-resolve/receipts?limit=<n>&offset=<n>
```

- **`/auto-resolve/status`** (`integrations:read`): `{ success, data: { mode,
  permission_mode, counts, dry_run_counts, lastAutoResolve } }`. `counts` are
  resolved alerts and `dry_run_counts` those a dry run would have resolved, both
  without errors, per `last24h` / `last7d` / `last30d`. `lastAutoResolve` is the
  pass of the last sync (`mode`, `candidates`, `patched`, `wouldPatch`, `skipped`, `errors`,
  `leftForNextPass?`, `durationMs`), or `null` when there was no
  sync since the backend started or the last one didn't reach auto-resolve.
- **`/auto-resolve/mode`** (`integrations:write`): body `{ "mode": "disabled" |
  "dry_run" | "enabled" }`; returns `{ success, data: { mode } }`. The mode holds
  for the configured tenant only. `400` when not configured, or for `enabled`
  unless the integration is in Response mode.
- **`/auto-resolve/receipts`** (`integrations:read`): `{ success, data: { items,
  total, limit, offset } }`, newest first, including dry-run receipts, for the
  configured tenant. `limit` defaults to 20 (1-100). Each item has `alert_id`,
  `alert_title`, `severity`, `source_type`, `achilles_test_uuid`,
  `auto_resolved_at`, `auto_resolve_dry_run_at`, `auto_resolve_mode` and
  `auto_resolve_error` (`not_found`, `not_applied`, `unconfirmed`, `invalid_id` or
  `null`). An Elasticsearch failure other than a missing index returns `502`.

:::note[No manual response actions]
No route writes to Cortex XDR. The only write comes from the opt-in auto-resolve
pass and needs Response mode: `update_alerts` with the status
`resolved_security_testing` and a comment. The API client refuses every other
write before it is sent.
:::

See [Cortex XDR Auto-Resolve](../user-guide/integrations/cortex-auto-resolve) for
the feature walkthrough.
