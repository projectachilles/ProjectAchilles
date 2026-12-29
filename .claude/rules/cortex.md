---
paths:
  - "backend/src/services/cortex/**"
  - "backend/src/api/cortex*.ts"
  - "backend/src/types/cortex.ts"
  - "backend/src/schemas/cortex.schemas.ts"
  - "backend/scripts/cortex-capture.ts"
  - "docs/cortex-live-runbook.md"
  - "frontend/src/pages/settings/components/Cortex*"
  - "frontend/src/pages/settings/components/cortexApiUrl.ts"
  - "frontend/src/pages/analytics/components/Cortex*"
  - "frontend/src/pages/analytics/components/cortexPostureState.ts"
  - "frontend/src/services/api/cortex*.ts"
  - "frontend/src/hooks/useCortexConfig.ts"
---

# Palo Alto Cortex XDR

Rules shared with the other EDRs, the rule revision among them, are in `edr-shared.md`.

Pulls alerts from one Cortex XDR tenant into `achilles-cortex`, in the shared normalized alert shape, and judges results from them. A 6-hourly posture pass writes `achilles-cortex-posture`, and an opt-in auto-resolve closes the alerts of tests. **Built from public documentation, not yet seen live**: verdicts are "in validation", fixtures end in `_provisional`, and `docs/cortex-live-runbook.md` lists what to check and what to change for each answer. Don't state live behaviour as fact until a capture shows it.

- **Backend-only.** `backend-serverless/` has only the `CoverageVendor` union in `technique-coverage.ts` (byte-identical) and `cortex: false` in `/api/capabilities`.
- User docs: `wiki/docs/user-guide/integrations/cortex.md`, `cortex-auto-resolve.md`, `wiki/docs/user-guide/analytics/cortex.md`, `wiki/docs/api-reference/cortex.md`, `docs/CORTEX_INTEGRATION.md`; endpoint guide: `wiki/docs/deployment/endpoint-prerequisites.md` (Palo Alto Cortex XDR). A changed default, limit, state or verdict rule changes there too.
- On a `deploy-server.sh` install only saved settings last (console or API): every deploy rewrites `backend/.env` without `CORTEX_*`.
- **Cortex verdicts count from day one** in the Defense Score, reports and emails (the owner's decision). Doubt therefore falls to Detected or lower, and the rule revision takes back what turns out wrong.

## Client (`cortex-client.ts`)
- **Every Cortex call is a POST, reads included**, so "refuse non-GET" protects nothing. `request()` refuses any path outside two closed lists, `READ_PATHS` and `WRITE_PATHS`; a path of one can't be sent as the other.
- **The one write is `update_alerts`** with status `resolved_security_testing` and a comment, both fixed in the client. It is refused unless `permission_mode` is `response`. Never add another status, a severity, an incident path or a response action.
- Host allow-list `api-*.paloaltonetworks.com`, https, bare host; a console host gains `api-`. No redirects. The key, the signed header and the nonce are redacted from error bodies.
- Anything but an explicit `standard` key type signs (Advanced).
- 3 requests a second per tenant, across all client instances (Cortex allows 10, shared with the organization's other tools).
- For reads, 429, 5xx, network errors, timeouts and a body that breaks off share one limit of 3 retries. **A write is never re-sent, not even after a 429**: it may have been applied, and after a wait the alert may no longer be what the caller saw. `Retry-After` is followed for 60 s at most. A final network error is a new, redacted `Error` without `cause`: the original could carry the headers.
- Pacing uses the monotonic clock; only the signature's timestamp is wall-clock time.
- **`acceptedWindow()` is the one place that finds the time field and API version a tenant accepts**, for the sync and Test Connection alike. 404 from both versions says that the tenant has no Alerts API.
- A list reply of another shape is an error, never an empty list: read as empty, the sync would move past alerts it never saw, and posture would show nothing where there is something.
- The endpoint list is asked for without filters, sorted by `endpoint_id` with `ASC` (the alert read uses `asc`), so that its pages don't shift. Test Connection and the capture send the same request.

## Settings
- In `IntegrationsSettingsService`, deployment-wide (`requireDeploymentScopeForEdrWrite` on every write route, manual sync included). With `REQUIRE_ORG_ISOLATION=true` every write route answers 403, so only `CORTEX_*` works, and auto-resolve can't be switched on (its mode has no variable); `POST /` answers 400 while they are set.
- **Isolation doesn't stop auto-resolve**: a mode stored as `enabled` before keeps running, and the route refuses to switch it off (403). With env credentials, `CORTEX_PERMISSION_MODE=read_only` and a restart stop it (masked only). With saved ones no variable does, since saved settings win: switch isolation off, set `disabled`, switch it on again. Taking the right from the key in Cortex stops the writes in both cases.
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

- **Order after the alerts**: enrichment, auto-resolve, agent-kill, launch-block, posture. Auto-resolve needs what enrichment matched. Posture needs no alerts, so it also runs while their read fails or is not current, but not after a tenant change or reset in the same run.

## Auto-resolve (`auto-resolve.service.ts`)
The only code that changes anything in the organization's Cortex XDR. Modes: `disabled` (default), `dry_run`, `enabled`.
- **The mode belongs to a tenant** (`auto_resolve_api_url`): for another it reads as `disabled`, and it comes back with its tenant, for which the opt-in was made, unless another mode was chosen meanwhile. A checkpoint reset keeps it. `enabled` needs Response mode. Saving read-only turns a stored `enabled` into `disabled` for good; `CORTEX_PERMISSION_MODE=read_only` only masks it, so `enabled` returns with `response`.
- **The opt-in is checked before every write**, directly before the send: same mode, same credentials and permission mode, no reset, time left. A pass that asked only once would go on writing after someone switched it off.
- **Candidates**: this tenant (`tenant` on the document, since alert ids are numbered per tenant), matched to a test by enrichment, with that test's UUID in its own `evidence_filenames` or `evidence_filepaths`, stored as `new`, detected in the last 30 days, no mark and no receipt. The age limit is there because old alerts that Cortex no longer holds would fill the oldest-first queue for good.
- **Why the UUID condition: a match is not proof that the alert is ours.** The shared wide query also takes an alert whose path holds the first word of the bundle's name, which can be the name of a real product: a bundle "Tailscale Remote Access" is matched to any alert about `C:\Program Files\Tailscale\`. That is good enough for a verdict, not for closing an alert. The orchestrator and every stage binary of a test have the UUID in their names. The search asks for any UUID, the code for this test's (`alertNamesTest`, both in `edr/auto-resolve-evidence.ts`), once per candidate and again on the fresh document before the mark. Never weaken either.
- **Test alerts that stay open, for a person**: one matched only by a folder or the bundle's name, and some that arrive late, after the test result already has its evidence. Enrichment looks at a result while it lacks the test or the stage flag (a standalone test never gets the stage flag; 90 days back), and for 72 hours while its stage is detected but not prevented (`buildEligibilityQuery`). A late alert found that way is matched and can be closed, so never promise that late alerts stay open.
- **All are read again from Cortex first; only what is `new` there is closed**, so an alert an analyst took stays theirs. One that is missing from the reply gets a `not_found` receipt. When Cortex returns none of the alerts asked for, nothing is written or marked as gone: more likely the question was misread.
- One alert per write; at most 30 alerts a pass, and no new write after 30 s, because the pass holds the sync.
- **Mark before write.** `f0rtika.auto_resolve_attempted_at` is stored before the send, with `if_seq_no`; no mark, no write. An alert with a mark is never sent again:

| Outcome of the write | Mark | Then |
|---|---|---|
| Cortex names the alert as updated | cleared | receipt `auto_resolved: true` |
| Cortex answers without naming it | cleared | receipt with `not_applied` |
| Refused for sure: 400, 401, 403, 404, 429, read-only, or withdrawn by us | cleared | no receipt, the pass stops, a later pass tries again |
| Unclear: timeout, network, 5xx, redirect, another 4xx, a reply of unknown shape | stays | the pass stops; the next `enabled` pass settles it |

- **Settling** reads the alert and never writes to Cortex: `resolved_security_testing` gives a normal receipt, any other status one with `unconfirmed`, a missing alert `not_found`. The last two are left to a person. Marks wait while the mode is not `enabled`.
- A real receipt, also one with an error, is final: an alert that an analyst reopens is not closed again. A dry-run receipt (`auto_resolve_dry_run_at`) never sets `auto_resolved`, so it doesn't stop a later real pass.
- **Marks and receipts live only on the alert document.** Deleting `achilles-cortex` deletes the memory of what was already closed, and an alert that an analyst reopened could be closed again. Receipts never go on test results. The status and receipts routes show those of the configured tenant only.
- Known gap: an alert that alone is refused with 400 stays first in the queue, and each pass stops at it, until it is no longer `new` or is 30 days old. Each pass reports the error.
- The update reply is read as a list of ids or as `{ alerts_ids }`: the documentation and Palo Alto's own connector disagree.

## Posture (`posture.service.ts`, `posture-docs.ts`)
- Four parts: endpoints, prevention profiles, disabled prevention rules, legacy exceptions. **Each stands alone** and has a state in `posture_status`: `ok`; `not_available` (404; its documents are deleted); `refused` (403) and `error`, which keep what the last good read stored.
- **Not available is never shown as empty or zero.** `/posture/profiles` carries the part's `state` beside `items`, and `/posture/exclusion-gaps` names each part that was not read well in `notes`. A new response must do the same.
- Every read and delete is limited to `tenant`; the index can hold two tenants.
- **A list is stored whole or not at all**: an empty page before the end or more than 50,000 items is an error. An id that comes twice means that the list shifted between pages, so others may be missing: it is read once more, and a second repeat is an error. Not noticed: an item removed during the read, which leaves another out without a repeat, until the next pass.
- **After a pass in which every part was refused or failed, the next try waits an hour**, not one poll: a tenant that hangs would hold the sync for minutes each time. The wait is in memory; a reset, another tenant or a restart ends it, a new key doesn't.
- **The pass holds the sync, so it ends after 5 minutes**: the part being read and those not read yet are `error`, and keep what they had. It also ends, and stores nothing more, when the tenant changes or a reset is asked. Both are asked before each request to Cortex (`guarded`), so one request with its retries can still run over.
- Never stored: commands (only `has_command`), the text of a legacy exception (only what of Achilles it `mentions`), user names and e-mail addresses in their own fields, Cortex's reply in an error text. Rule paths are stored as sent, and a home folder in one can name a person; findings mask it.
- **Score (`protection-score.ts`)**: ours, always labelled an Achilles score. The share of endpoints that pass every check: seen within 7 days, `protected`, content `up_to_date`, prevention policy assigned. An absent or unknown value is skipped, not failed, and an unknown status is logged once. So a policy of `null` is skipped and an empty one fails. Isolation is no check, and uninstalled endpoints are left out everywhere. It is the `ztaScore` series.
- `latest` of score and health is null while `endpoints` is `not_available`. After a refused or failed read it is the last good one, with its own time.
- The host list for technique coverage comes from the endpoints; without them from hosts with alerts, which is not limited to the tenant.

## Findings (`posture-findings.ts`)
Rules and exceptions that blind Cortex to Achilles. Agent and Windows tests share one certificate, so trusting it hides every Windows test.
- `critical` lists rules that cover our certificate, working folders or agent. `narrowed_by` names what else the rule asks for, unreadable conditions included. A legacy exception is only a *mention*, for a person to check.
- Paths are matched by `globMatches`, never as a regular expression: a rule with many `*` would block the server for minutes.
- A rule's conditions must match on one system, so `ruleFindings` judges each system the rule applies to and reports, per kind, the systems with the fewest open conditions. Never combine a path of one system with the certificate, which only Windows builds carry.
- `gaps` lists missed tests only for rules with nothing in `narrowed_by`: a rule that needs more may not explain the miss. Certificate rules count for Windows only, since other builds are not signed with our certificate.
- A disabled rule and one for a platform we have no tests for are left out; a missing or unrecognized platform counts for all.
- A thumbprint is compared only as SHA-256; otherwise `notes` has `cert_thumbprint_unchecked`, and without an active certificate `cert_unavailable`.
- **Known gaps, where a rule is missed**: device paths (`\Device\HarddiskVolumeN\…`), doubled separators, quoted paths, `%HOMEDRIVE%`, signers with wildcards, and rules for other file types in our folder (`C:\F0\*.ps1`, `*.dll`). An empty `critical` therefore doesn't prove that no rule exists. The runbook asks which forms Cortex uses.

## Verdicts (`normalize.ts`)
- **Prevented needs all of**: `source` is `XDR Agent`, `action` is `BLOCKED` or `PROMPT_BLOCK`, and the alert names at most one stage and one test. Everything else, unknown values and the numbered firewall codes (`BLOCKED_12`) included, is Detected at most. An unknown action is logged once per process.
- Where an alert and its events disagree, the value that allows no prevention wins. Never read an action from the title or `action_pretty`.
- Several stages in one alert: the shared correlation would credit the block to each, and an errored stage could read Prevented because of its sibling. So `prevention_action` is `null`.
- All four process roles and the file are evidence: the stage binary is often only the parent (`causality_actor`). Command lines are never read or stored, they can hold secrets. The list is `EVIDENCE_FILE_FIELDS`, which the capture reads too.
- `launchBlockEvidence` and `agentKillEvidence` are **false** (`edr/vendor-settings.ts`) until a real alert of each has been captured: `causality_actor` can name the orchestrator on an alert about something it started, and a run rewritten as Protected stays so.
- **A correction of the parsing** raises `CORTEX_SYNC_VERSION` and, when verdicts already given may be wrong, `CORTEX_RULE_REVISION` (`defaults.ts`) in the same change. A revision raised alone re-judges from alerts parsed the old way; a test in `sync.service.test.ts` pins the pair. See "Rule revision" in `edr-shared.md`.
- **A correction must not simply filter out an alert kind.** Nothing deletes a stored alert, so when `transformCortexAlert` starts to return `null` for one, its document stays as an earlier version wrote it, old action included, and still vouches in the re-check. Keep returning it, with what was wrong corrected (`prevention_action: null`, no evidence files), or delete the old documents in the same change.
- `__tests__/correlation-contract.test.ts` runs a fixture through the real query builders, `alertCredit` and the enrichment pass. When a fixture is replaced by a capture, this is the test that says whether the correlation still finds it.

## Console
- The Settings card needs the `cortex` capability; the Analytics tab and the dashboard tile need a configured integration too, and the tile a score.
- **A failed read is not "not configured".** `getSettings` throws, and the card shows the error with "Try again": an empty form would invite someone to overwrite saved settings.
- **Every posture part goes through `cortexPostureState.ts`** (Analytics tab and Settings card; the dashboard tile uses only `unscoredText` and the score's own time): a part that was not read well says so, and data from an earlier read shows its time. Never render a zero or an empty list alone. The state comes from `/posture/status`, not from the last sync, which is in memory and gone after a restart.
- **Endpoints without a score are named** (`unscoredText`): 100% of 8 endpoints means little when 32 more report nothing. The score is always labelled as Achilles' own.
- **A note that names rules or exceptions Achilles can't read** (or a part not read) keeps the findings card from saying that nothing was recognized; only the coded notes (`NOTE_CODES`) allow it.
- The card tests before a save only when URL, key id, key or key type changed. Otherwise an expired key would stop someone from going back to read-only, which also switches auto-resolve off.
- After a save the auto-resolve mode is read back from the server, since a save in read-only mode or for another tenant changes it.
- `EdrAutoResolveSection` is shared with Sophos. Its off switch stays usable when a refresh fails.
- The typed key is dropped from the form's state after a save.
- What differs per vendor in the shared components goes into `vendorConfig.ts` (`sourceMarks` for "Not the endpoint agent"), never into a check on the vendor's id.

## Capture (`scripts/cortex-capture.ts`, `capture/`)
- The output leaves the organization, so `redact.ts` keeps only what is positively known to be safe: a field not in `FIELDS` is dropped, a path part not on a list becomes a stand-in, a label with one unknown word is replaced. A name known from an identifier field is checked **before** every such list (a host may be called `LIBRARY`): a standard folder then stays only in its own place (`FOLDERS_IN`), and the server of a network path is always a host. `source` and `action` alone skip that check, the verdict rests on them. To show more, add the exact word, folder or field; never loosen a rule or search for things to hide instead.
- `posture.json` (`capture/posture.ts`) shows per read its answer, the kind of value in each listed field (never the value), and the values of the status, scope and platform fields made of `POSTURE_WORDS`. A field that is not listed is counted there and named only in the terminal.
- The capture's client is always `read_only`, so it can't write whatever the install is set to.
- Credentials from `CORTEX_*` only, never arguments; error messages go to the terminal, never into a file. Output directories `cortex-capture-*/` are gitignored; never commit one, and a fixture made from one is read by a person first.
