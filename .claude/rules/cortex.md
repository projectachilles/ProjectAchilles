---
paths:
  - "backend/src/services/cortex/**"
  - "backend/src/api/cortex*.ts"
  - "backend/src/types/cortex.ts"
  - "backend/src/schemas/cortex.schemas.ts"
  - "backend/scripts/cortex-capture.ts"
  - "docs/cortex-live-runbook.md"
---

# Palo Alto Cortex XDR

Rules shared with the other EDRs, the rule revision among them, are in `edr-shared.md`.

Pulls alerts from one Cortex XDR tenant into `achilles-cortex`, in the shared normalized alert shape, and judges results from them. **Built from public documentation, not yet seen live**: verdicts are "in validation", fixtures end in `_provisional`, and `docs/cortex-live-runbook.md` lists what to check and what to change for each answer. Don't state live behaviour as fact until a capture shows it.

- **Backend-only.** `backend-serverless/` has only the `CoverageVendor` union in `technique-coverage.ts` (byte-identical) and `cortex: false` in `/api/capabilities`.
- **Three PRs, one release.** This part has settings, sync, verdicts and routes. Posture and auto-resolve come second; run detail (related alerts), the Settings card and the Analytics tab third. Don't release before all three are in: until then an install is configured through the API or `CORTEX_*`, and Cortex shows only as verdicts and badges. On a `deploy-server.sh` install only the API lasts: every deploy rewrites `backend/.env` without `CORTEX_*`.
- **Cortex verdicts count from day one** in the Defense Score, reports and emails (the owner's decision). Doubt therefore falls to Detected or lower, and the rule revision takes back what turns out wrong.

## Client (`cortex-client.ts`)
- **Every Cortex call is a POST, reads included**, so "refuse non-GET" protects nothing. `request()` refuses any path outside the closed `READ_PATHS`. There is no write path; a write must get a closed path list of its own, refused unless `permission_mode` is `response`. That setting is stored today and does nothing.
- Host allow-list `api-*.paloaltonetworks.com`, https, bare host; a console host gains `api-`. No redirects. The key, the signed header and the nonce are redacted from error bodies.
- Anything but an explicit `standard` key type signs (Advanced).
- 3 requests a second per tenant, across all client instances (Cortex allows 10, shared with the organization's other tools).
- 429, 5xx, network errors, timeouts and a body that breaks off share one limit of 3 retries (safe: every call is a read). `Retry-After` is followed for 60 s at most. A final network error is a new, redacted `Error` without `cause`: the original could carry the headers.
- Pacing uses the monotonic clock; only the signature's timestamp is wall-clock time.
- **`acceptedWindow()` is the one place that finds the time field and API version a tenant accepts**, for the sync and Test Connection alike. 404 from both versions says that the tenant has no Alerts API.
- A list reply of another shape is an error, never an empty list: read as empty, the sync would move past alerts it never saw.

## Settings
- In `IntegrationsSettingsService`, deployment-wide (`requireDeploymentScopeForEdrWrite` on every write route, manual sync included). With `REQUIRE_ORG_ISOLATION=true` every write route answers 403, so only `CORTEX_*` works; `POST /` answers 400 while they are set.
- The saved key goes only to the saved host with the saved key id; another host or id needs the key again (`CORTEX_KEY_FOR_NEW_TENANT`), for `POST /test` too.

## Sync (`sync.service.ts`)
- **Two clocks.** Fetch by `server_creation_time` (when the alert reached Cortex), so an alert of a host that was offline is not missed; correlate by `detection_timestamp`, stored as `created_at` **and as `timestamp`**. The shared time window also takes an open alert whose `timestamp` lies in it; with the last change there, as the other EDRs have it, an old alert touched during a later run of the test credits that run. The last change is only in `updated_at` (shown, never correlated), and nothing stands in for a missing detection time. A tenant that answers 400 or 500 to that field but accepts `creation_time` is read by it, plus a daily re-read of 14 days, which also tries the better field again; the status then says `late_alerts_limited`. v2 first, v1 on a 404, and back.
- **No "changed since" filter exists**: once an hour the last 72 h are read again (30 min overlap otherwise), so late actions and status changes arrive.
- A window whose `total_count` is 9,900 or more is split in half; a one-minute window that still is fails the run.
- **The checkpoint moves only after a clean read**, together with the time field, API version and `sync_version`. Of the write failures, **only a 400 (a document Elasticsearch can't take) lets it pass**, and is reported; anything else (403, 404, 429...) holds it, and so do every document refused and no alert with an id.
- **A document's `_id` is `cortexDocId(apiUrl, alertId)`**: `alert-<12 hex of the SHA-256 of the normalized API URL>-<alert id>`, because alert ids are numbered per tenant. Changing it stores every alert twice. Read `alert_id` for the id; never parse the `_id`. Another tenant's alerts stay stored but are no longer re-read, so a correction doesn't reach them.
- **The state belongs to `synced_api_url`**: env credentials can change without a save, so the state of another URL reads as none. A tenant change or a reset during a run discards what the run learned.
- **One `CortexSyncService` per process**, exported by `api/cortex.routes.ts` and used by the tick in `server.ts`: the lock, `isDue()` and the reset count live in the instance. Never construct a second one.
- **Nothing is judged until every stored alert was read by the current `CORTEX_SYNC_VERSION`** (`alertsAreCurrent()`): the enrichment pass and the two reconciliations wait. Raise the version whenever the alert document changes; the re-read starts at the oldest stored alert, at most 90 days back.
- Writes are partial updates, so `f0rtika.*` receipts survive. `transformCortexAlert` therefore always writes every field, `null` when absent.
- Status fields: `skippedAlerts` (neither host nor endpoint: normal for firewall and identity alerts), `duplicateAlerts` and `duplicateAlertsAt` (the last clean read that saw repeats: the list shifted while it was paged and an alert may be missing, so reset and read again). They are in the sync state and last until a reset or another tenant, since a later clean poll doesn't bring the missing alert; the last run's own count is `lastSyncResult.alerts.duplicates`.

## Verdicts (`normalize.ts`)
- **Prevented needs all of**: `source` is `XDR Agent`, `action` is `BLOCKED` or `PROMPT_BLOCK`, and the alert names at most one stage and one test. Everything else, unknown values and the numbered firewall codes (`BLOCKED_12`) included, is Detected at most. An unknown action is logged once per process.
- Where an alert and its events disagree, the value that allows no prevention wins. Never read an action from the title or `action_pretty`.
- Several stages in one alert: the shared correlation would credit the block to each, and an errored stage could read Prevented because of its sibling. So `prevention_action` is `null`.
- All four process roles and the file are evidence: the stage binary is often only the parent (`causality_actor`). Command lines are never read or stored, they can hold secrets. The list is `EVIDENCE_FILE_FIELDS`, which the capture reads too.
- `launchBlockEvidence` and `agentKillEvidence` are **false** (`edr/vendor-settings.ts`) until a real alert of each has been captured: `causality_actor` can name the orchestrator on an alert about something it started, and a run rewritten as Protected stays so.
- **A correction of the parsing** raises `CORTEX_SYNC_VERSION` and, when verdicts already given may be wrong, `CORTEX_RULE_REVISION` (`defaults.ts`) in the same change. A revision raised alone re-judges from alerts parsed the old way; a test in `sync.service.test.ts` pins the pair. See "Rule revision" in `edr-shared.md`.
- **A correction must not simply filter out an alert kind.** Nothing deletes a stored alert, so when `transformCortexAlert` starts to return `null` for one, its document stays as an earlier version wrote it, old action included, and still vouches in the re-check. Keep returning it, with what was wrong corrected (`prevention_action: null`, no evidence files), or delete the old documents in the same change.
- `__tests__/correlation-contract.test.ts` runs a fixture through the real query builders, `alertCredit` and the enrichment pass. When a fixture is replaced by a capture, this is the test that says whether the correlation still finds it.

## Capture (`scripts/cortex-capture.ts`, `capture/`)
- The output leaves the organization, so `redact.ts` keeps only what is positively known to be safe: a field not in `FIELDS` is dropped, a path part not on a list becomes a stand-in, a label with one unknown word is replaced. A name known from an identifier field is checked **before** every such list (a host may be called `LIBRARY`): a standard folder then stays only in its own place (`FOLDERS_IN`), and the server of a network path is always a host. `source` and `action` alone skip that check, the verdict rests on them. To show more, add the exact word, folder or field; never loosen a rule or search for things to hide instead.
- Credentials from `CORTEX_*` only, never arguments; error messages go to the terminal, never into a file. Output directories `cortex-capture-*/` are gitignored; never commit one, and a fixture made from one is read by a person first.
