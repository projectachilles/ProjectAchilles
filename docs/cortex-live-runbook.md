# Cortex XDR live validation runbook

The Cortex XDR integration was built from Palo Alto's public documentation. This runbook checks its assumptions against a real installation and says what to change for each answer. Until questions 2 and 3 are answered, Cortex verdicts are **in validation**. The same goes for posture and auto-resolve: nothing below has been seen on a real tenant yet, and what this page says about Cortex comes from its documentation.

The capture script (`backend/scripts/cortex-capture.ts`) is read-only: it reads alerts, endpoints, prevention profiles, disabled prevention rules and legacy exceptions, and its client refuses the one write it knows. It redacts everything before it writes.

## Before you start

- A Cortex XDR API key with the predefined **Viewer** role, type **Advanced**, with an expiry date. Delete the key when the validation is over. Whether Viewer is enough for the posture reads is [one of the questions](#posture-and-auto-resolve).
- For steps 9 and 10, a second key with a role that may change alerts. The documentation doesn't say which role that is: ask the organization's Cortex administrator, and give it no more than that.
- A Windows endpoint with the Cortex XDR agent and an Achilles agent, both online. Don't exempt the tests, their certificate or `C:\F0` in Cortex: that would hide every test from it.
- Node 22, and `npm ci` already run in `backend/`.
- For step 5 and steps 8 to 10, an Achilles install [connected to Cortex](#connecting-an-install), and permission to use its API.

## Connecting an install

Connect in the console, under **Settings → Integrations → Palo Alto Cortex XDR**, or through the API, which does the same. The third way is the `CORTEX_*` variables. The install decides which you can use:

| Install | How |
|---------|-----|
| A server set up with `scripts/deploy-server.sh` or `achilles-installer` | **In the console or through the API.** Every deploy and upgrade rewrites `backend/.env` from a fixed list that has no `CORTEX_*`, so variables added there are lost at the next one, and the sync then stops without an error. What the console or the API saves is in the settings volume (`/root/.projectachilles`, the key encrypted) and stays. |
| Any other install | In the console, through the API, or with the `CORTEX_*` variables of `backend/.env.example` in the environment of the backend. |
| `REQUIRE_ORG_ISOLATION=true` | **Only the variables.** Every change is refused with 403 there, in the console too (save, test, disconnect, manual sync), because the EDR settings belong to the whole deployment; reading the settings and the sync status still works. The auto-resolve mode has no variable, so auto-resolve can't be switched on there, and one that was already `enabled` keeps running: see [Stopping auto-resolve](#stopping-auto-resolve). `deploy-server.sh` doesn't write this variable either. If you added it to `backend/.env` by hand on such a server, add it and `CORTEX_*` again after every deploy, and recreate the backend container. |

For the API you need an Achilles API key with the `admin` scope. Test first, then save; `read -rs` keeps both keys off the screen, and the body goes through standard input so that they are not in the process list:

```bash
export ACHILLES_URL='https://<your-console>'
read -rs ACHILLES_KEY                            # pa_...
read -rs CORTEX_API_KEY && export CORTEX_API_KEY
body() { jq -n '{api_url: "https://api-<tenant>.xdr.<region>.paloaltonetworks.com", api_key_id: "<key-id>", api_key: env.CORTEX_API_KEY, key_type: "advanced"}'; }
call() { curl -sS -H @<(printf 'Authorization: Bearer %s' "$ACHILLES_KEY") -H 'Content-Type: application/json' "$@"; }
body | call -d @- "$ACHILLES_URL/api/integrations/cortex/test"
body | call -d @- "$ACHILLES_URL/api/integrations/cortex"
call "$ACHILLES_URL/api/integrations/cortex/sync/status"
unset ACHILLES_KEY CORTEX_API_KEY
```

Saved settings win over the variables, and a save is refused (400) while `CORTEX_API_URL`, `CORTEX_API_KEY_ID` and `CORTEX_API_KEY` are set: remove them and restart the backend first.

## Running the capture

Credentials come from the environment only. `read -rs` keeps the key out of the shell history and off the screen:

```bash
cd backend
export CORTEX_API_URL='https://api-<tenant>.xdr.<region>.paloaltonetworks.com'
export CORTEX_API_KEY_ID='<key-id>'
read -rs CORTEX_API_KEY && export CORTEX_API_KEY
# export CORTEX_API_KEY_TYPE=standard   # only for a Standard key
npx tsx scripts/cortex-capture.ts --days 1 --out ./cortex-capture-1-baseline
unset CORTEX_API_KEY                    # when you are done
```

`--days` takes 1 to 90. The output directory must be new or empty; its files can be read by you only. `cortex-capture-*/` directories are gitignored, so keep that prefix inside the repository. Never commit one.

| File | Holds |
|------|-------|
| `alerts.json` | The redacted alerts |
| `summary.json` | Alerts per `source` × `action`, the process role that named a test binary, the delay between detection and arrival, and what the normalizer made of the alerts |
| `checks.json` | Which API version and time field answered (`ok` or the HTTP status, and `count`, the `total_count`), repeated alerts, and the small API checks below |
| `posture.json` | Per posture read (`endpoints`, `profiles`, `prevention_rules`, `legacy_exceptions`): its answer, which known `fields` hold which kind of value (`text`, `null`, `empty text`, `absent`...), and the `values` of the status, scope and platform fields with their counts. No other value is in it |

**What is redacted.** Only known fields are written. Hosts, users, domains, IP addresses, SIDs, endpoint ids and alert ids become stand-ins (`host-001`), the same one for the same value within one capture, but not between captures. Command lines, hashes and descriptions are dropped, and a technique keeps only its id. Paths keep standard folders, common Windows programs, and Achilles' test files and `task-<id>` folders; what follows the control id in a test file's name becomes `variant-001`. `[removed]` marks a value that could not be shown to be safe; `unknown-001` stands for a source, action or other label this version doesn't know. In `posture.json` the numbers of these stand-ins are its own.

**Before you pass a capture on, read every file.** Don't pass on the terminal output: it names the fields that were left out and can hold error messages, neither of them redacted.

## Steps

1. **Baseline.** Capture before any test, into `cortex-capture-1-baseline`. Note the Cortex XDR version, the agent version and the licence from the Cortex console.
2. **Run tests** from Achilles, on that one endpoint: a single-binary test, a multi-stage test, and a test with a file Cortex is known to block. Note the start time and what each one reported.
3. **Wait 15 minutes, then capture** into `cortex-capture-2-after-tests`. Look the same alerts up in the Cortex console, by time, and note what Cortex says it did (blocked, detected, quarantined).
4. **Wait two hours, close one of these alerts in the Cortex console, and capture again** into `cortex-capture-3-later`. Compare with step 3, matching alerts by `detection_timestamp`.
5. **Let Achilles sync** and read the status: `GET /api/integrations/cortex/sync/status`. Read the backend log for lines starting with `[Cortex`. Compare the verdict of each run in Analytics with what the Cortex console says.
6. **Launch block and killed agent.** Only if one happens, or can be provoked safely with a policy on the test endpoint: capture into `cortex-capture-4-launch-block`, and note whether Cortex stopped the orchestrator (`<uuid>.exe`), a stage (`<uuid>-<technique>.exe`) or the agent.
7. **A longer window.** Capture with `--days 30` into `cortex-capture-5-month`, for the paging checks.
8. **Posture.** Every capture has `posture.json`; the one of step 1 is enough. Before it, if you may: leave one test endpoint without a prevention policy, and create a disabled prevention rule and a legacy exception, each for one harmless path in a folder of its own, such as `C:\Example\tool.exe`. Then let Achilles sync and read its posture (first block of commands below). Compare the counts, the score's checks and the findings with the Cortex console, by eye. The posture pass runs every 6 hours; `{"reset": true}` in a manual sync runs it at once, and reads the alerts of the whole backfill again. Remove the policy change, the rule and the exception afterwards.
9. **Auto-resolve, dry run.** Set the mode to `dry_run`, which works in read-only mode and writes nothing to Cortex. Start a sync, wait for `inProgress: false` in its status, and read the receipts: they name the alerts that `enabled` would close now, 30 per sync. Repeat the sync until `lastAutoResolve` in the auto-resolve status has `wouldPatch` 0, no `errors` and no `leftForNextPass`. The route gives at most 100 receipts at a time: compare with `total`, and go on with `offset`. The list also holds alerts that have been closed since. Some test alerts are not in it and stay open for a person: some that arrive late, after the test result already has its evidence (they aren't matched to the test; one that still is can be closed), and one that is matched only by a folder or by the bundle's name, because none of its file names and paths holds the test's UUID.
10. **Auto-resolve, enabled, on one test.** There is no switch for one test: `enabled` closes **every** alert that is matched to an Achilles test and names it in a file name or path, is still new, and was detected in the last 30 days, 30 per sync. Test alerts that step 9 leaves out are not closed here either, unless a later sync still matches a late one: close what stays open by hand. **One enabled sync reads new alerts, matches them and closes them in the same run, so an alert first matched in that sync is closed without anybody having seen it.** The steps below make that unlikely, not impossible.
    1. Pause the schedules, let nobody start a test or a campaign, and wait until the running tests have ended and their alerts have arrived: at least 30 minutes, or longer if question 6 showed a longer delay.
    2. Save the second key with `permission_mode` `response`, the mode still being `dry_run`. Saving starts a sync by itself (with variables, the restart does): wait until it is over.
    3. Run one more dry-run sync, repeated as in step 9, and read **all** receipts again. If one names an alert you want to keep open, set that alert to another status in Cortex, and do this step again.
    4. Directly afterwards set the mode to `enabled` and start one sync. `started: false` means that a poll is running already: wait for it, and look at `lastAutoResolve.mode`. Only when that is not `enabled`, start one more sync.
    5. **Whatever happened, errors included, set the mode to `disabled`** as soon as the sync is over. You can also do it earlier: the pass then stops before its next write. The next poll comes within 5 minutes by default, and would go on closing.
    6. Read the auto-resolve status at once: the next poll replaces its `lastAutoResolve`. The receipts stay, and so do the log lines that start with `[Cortex-AutoResolve`. An alert named in `errors` whose write had no clear outcome (a timeout, for example) may be closed in Cortex or not. It keeps its mark and has no receipt until a later **enabled** pass, so look it up in the Cortex console.
    7. Go back to read-only with the Viewer key (commands below).
    8. Capture straight away into `cortex-capture-6-resolved`: `resolution_status` in `alerts.json` shows whether a read already has the change. Until step 7 the shell held the second key, so set `CORTEX_API_KEY_ID` and `CORTEX_API_KEY` to those of the Viewer key first.
    9. Open the alert **and its incident** in the Cortex console. The alert should be resolved as security testing, with a comment that names the test. Note what happened to the incident: its status, and whether it closed with its last alert.
    10. Start the schedules again.

The commands use `call` from [Connecting an install](#connecting-an-install); read `ACHILLES_KEY` again first, since the block there ends by forgetting it.

```bash
CORTEX="$ACHILLES_URL/api/integrations/cortex"
POSTURE="$ACHILLES_URL/api/analytics/cortex/posture"
call "$POSTURE/status"; call "$POSTURE/endpoint-health"; call "$POSTURE/protection-score"
call "$POSTURE/profiles"; call "$POSTURE/exclusion-gaps"

call -X PUT -d '{"mode":"dry_run"}' "$CORTEX/auto-resolve/mode"      # or enabled, disabled
call -d '{}' "$CORTEX/sync"; call "$CORTEX/sync/status"
call "$CORTEX/auto-resolve/status"; call "$CORTEX/auto-resolve/receipts?limit=100"

# The next 100 receipts, when `total` is above 100:
call "$CORTEX/auto-resolve/receipts?limit=100&offset=100"

# Step 10.2: the second key and Response mode.
read -rs CORTEX_API_KEY && export CORTEX_API_KEY
jq -n '{api_key_id: "<second-key-id>", api_key: env.CORTEX_API_KEY, permission_mode: "response"}' | call -d @- "$CORTEX"

# Step 10.5, whatever happened:
call -X PUT -d '{"mode":"disabled"}' "$CORTEX/auto-resolve/mode"; call "$CORTEX/auto-resolve/status"

# Step 10.7: back to read-only, with the Viewer key.
export CORTEX_API_KEY_ID='<viewer-key-id>'
read -rs CORTEX_API_KEY && export CORTEX_API_KEY
jq -n '{api_key_id: env.CORTEX_API_KEY_ID, api_key: env.CORTEX_API_KEY, permission_mode: "read_only"}' | call -d @- "$CORTEX"

# At the very end, after the capture:
unset ACHILLES_KEY CORTEX_API_KEY
```

**An install configured with `CORTEX_*` variables** answers 400 to these saves. For step 10.2 set `CORTEX_API_KEY_ID`, `CORTEX_API_KEY` and `CORTEX_PERMISSION_MODE=response` in the backend's environment and restart it. For step 10.7 set the Viewer key and its id there again, with `CORTEX_PERMISSION_MODE=read_only`, and restart. The mode is set through the API in both cases.

When the validation is over, delete both keys in Cortex.

### Stopping auto-resolve

Normally: set the mode to `disabled`. With `REQUIRE_ORG_ISOLATION=true` that route answers 403, but a mode stored as `enabled` before isolation was switched on **keeps running**. What stops it depends on where the credentials are:

- **In variables:** set `CORTEX_PERMISSION_MODE=read_only`, or remove it, and restart the backend. This only masks the stored mode: with `response` it runs again.
- **Saved in the console or through the API:** the variables change nothing, since saved settings win. Set `REQUIRE_ORG_ISOLATION` to `false`, restart, set the mode to `disabled`, then switch isolation on again and restart. Better, set the mode to `disabled` before you switch isolation on.
- **Either way, at once:** take the right to change alerts from the key in Cortex, or delete the key. Deleting it also stops the sync.

## The nine questions

File names are in `backend/src/services/cortex/` unless a path is given. "Correct the parsing" always means the steps under [After a correction](#after-a-correction).

| # | Question | Answered by | What to change |
|---|----------|-------------|----------------|
| 1 | Version, licence, and does the v2 Alerts API answer? | Step 1: the console, `agent_version` (major and minor) in `alerts.json`, `alerts_api` in `checks.json` | v2 or v1 answers: nothing, the sync falls back to v1. Neither (404): **stop and ask the owner**; don't build on the Issues API instead. Only `creation_time` answers: nothing, but `late_alerts_limited` is then true, and an alert that arrives over 14 days after its creation is missed. |
| 2 | `source` and `action` of a block, a detection and a quarantine; do they change later? | Steps 3 and 4: `by_source_and_action`, and the same alert in both captures | The agent's `source` is not `XDR Agent`: `isAgentSource` in `normalize.ts`. Another `action` proves a block (a quarantine, for example): `BLOCKING_ACTIONS`. A harmless new value: `KNOWN_ACTIONS`. An `action` changes later than 72 hours after the alert: `REREAD_RANGE_MS` in `sync.service.ts`, and the 72-hour re-check of stages, which all EDRs share. |
| 3 | Which process role names the stage binary? | Step 3: `test_binary_by_role`, and the paths in `alerts.json` | A role or field that isn't read (see the names under "Fields left out" in the terminal): `EVIDENCE_FILE_FIELDS` in `normalize.ts`; the redaction and the summary read the same list. No role names it: verdicts can't work; ask the owner. |
| 4 | Does `host_name` match the agent's host name? | Step 3, by eye: the alert's host in the Cortex console against the host in Achilles. The capture only shows whether it is a short name or has a domain. | Short name equal, any case, with or without a domain: nothing. Otherwise the correlation finds nothing: read the matching field in `transformCortexAlert` (`normalize.ts`), and add it to `FIELDS` in `capture/redact.ts` as a `host`. |
| 5 | Do alerts carry techniques? | Step 3: `without_techniques` in `summary.json` | Present: nothing. Absent with this licence: technique coverage stays empty and killed-agent evidence can never work; say so in the docs. Another format: `normalizeTechniqueId`. |
| 6 | How long after a test does its alert arrive? | Step 3: `arrival_delay_seconds`. The times come from Cortex, so add up to one poll interval (5 minutes). | Usually under 10 minutes: nothing. Longer: the Finished email's wait for alerts is too short for Cortex; ask the owner. |
| 7 | What does the alert of a launch block name? And of a killed agent? | Step 6 | An alert that names the orchestrator **only** when Cortex blocked the orchestrator itself: `launchBlockEvidence: true` for `cortex` in `backend/src/services/edr/vendor-settings.ts`. If the orchestrator is also named on blocks of things it started, leave it off. `agentKillEvidence: true` only after a real alert of a killed agent, with techniques. |
| 8 | Which role may resolve alerts, and what happens to the incident? | Step 10. The role: with a key that may not, no receipt gets an `auto_resolved_at`, and `lastAutoResolve.errors` in the auto-resolve status says HTTP 403. The incident: by eye, in step 4 for an alert closed by hand and in step 10. | The role: name it in `WRITE_FORBIDDEN_HINT` (`cortex-client.ts`) and in the docs. The incident closes, or changes in a way analysts don't want: leave auto-resolve off and ask the owner. Never add an incident write. |
| 9 | Which posture reads answer? | Step 8: the `status` of each part in `posture.json`, and `state` in `/posture/status`. Note the Cortex version and licence (question 1). | `ok`: nothing. Anything else: see "A tenant without a feature" below. |

## Posture and auto-resolve

"Values" are those in `posture.json`. An `unknown-001` there is a value this version doesn't know: look it up in the Cortex console, or for `operational_status` and `content_status` in the backend log (`[Cortex-Posture] unknown …`). Add it to the list named here and its words to `POSTURE_WORDS` in `capture/redact.ts`. The lists hold values in lower case with underscores.

| Question | Answered by | What to change |
|----------|-------------|----------------|
| Is the sort of the endpoint list accepted (`endpoint_id`, `ASC`)? The alert read uses `asc`. | `endpoints_without_filters` in `checks.json`, the endpoint line of Test Connection, and `endpoints` in `posture.json`: `ok` | A 400 or 500 in all three, with the reason in the terminal: try `asc`, then another field, in `listEndpoints` (`cortex-client.ts`). Without any sort the pages can shift; the pass notices only repeats. |
| Which values do `operational_status` and `content_status` have? | Values, against the console | `OPERATIONAL` and `CONTENT` in `protection-score.ts`: `true` passes the check, `false` fails it. An unknown value is skipped, so the score can read too high until it is listed. The counts of `healthCounts` (`posture.service.ts`) name some of these values too. |
| Which values does `is_isolated` have? | Values, with one endpoint isolated if you may | `isolated()` in `posture.service.ts`. It reads true and false, and `isolated` and `unisolated` with or without `AGENT_`; anything else counts as not reported. |
| Which values do `endpoint_status`, and a rule's `status`, `scope` and `platform` have? | Values | `isUninstalled` (`protection-score.ts`), `healthCounts` and `platform()` (`posture.service.ts`). Only a rule whose status is `disabled` is left out of the findings: `isActive` in `posture-findings.ts`. |
| What does an endpoint without a prevention policy look like? | Step 8: `assigned_prevention_policy` under `fields` of `endpoints` | `empty text`: nothing, the check fails as it should. `null` or `absent`: the check is skipped and the score reads too high; change `prevention_policy` in `endpointChecks` (`protection-score.ts`), but only when an endpoint **with** a policy always has a text. A text such as "none": treat it as empty there. |
| Do empty `profile_ids` mean that a legacy exception is global? | Step 8: `profile_ids` under `fields` of `legacy_exceptions` (`empty list`), against an exception the console shows as global | `is_global` in `toLegacyExceptionDoc` (`posture.service.ts`). |
| How does Cortex write paths in disabled prevention rules and legacy exceptions: `\Device\HarddiskVolumeN\…`, doubled separators, quotes, `%HOMEDRIVE%`, wildcards? Does `*` cross folders, and does a folder cover what is below it? | By eye, in the Cortex console and its help for these rules; for the stored text of a rule, the `prevention_rule` documents in `achilles-cortex-posture`. The capture shows no path. Don't create a rule for `C:\F0` on a production tenant: it hides tests. | The first four forms are **not recognized** today, so such a rule gives no finding: normalize them in `pathCovers` (`posture-findings.ts`), not in the helper it shares with SentinelOne. For exceptions: `TEST_FOLDER` in `posture.service.ts`. |
| How does Cortex write signers: the plain name, `CN=…`, with wildcards? Which hash is a thumbprint? | The same way | `certificateMatch` in `posture-findings.ts`. The plain name and `CN=…` are read, a wildcard is not. Only a SHA-256 thumbprint is compared; for another one `notes` says `cert_thumbprint_unchecked`. |
| A tenant without a feature: does its read answer 404, 403 or something else? | Step 8: `status` in `posture.json` (the HTTP status), and the message in the terminal | 404: nothing, the part reads "not available". 403: it reads "refused", which can't be told from a missing right; compare with a key of a higher role. Another status: `runPart` in `posture.service.ts` decides which one means `not_available`. |
| Which rights does the key's role need, for each read and for the write? | Capture with the Viewer key: every read with 403 is one it may not make. Ask the administrator which right that is. The write: question 8. | The docs, `.env.example` and `backend/.env.example`, and `STATUS_HINTS` in `cortex-client.ts`, which quotes the documentation: Viewer can read. |
| Which shape has the reply of `update_alerts`: the list of ids, or `{ alerts_ids }`? | Step 10. `patched` above 0 in `lastAutoResolve` proves that one of the two came, not which; the difference changes nothing. | An error "unexpected reply" in `lastAutoResolve.errors`: read the new shape in `resolveAlertsAsSecurityTesting` (`cortex-client.ts`). Until then each `enabled` pass closes one alert in Cortex, and the next enabled pass confirms it by reading. |
| May alert ids be sent as strings? | For the read, `alert_by_string_id` in `checks.json`. For the write, step 10. | A 400, or receipts with `not_applied`: send numbers, in `getAlertsByIds` or `resolveAlertsAsSecurityTesting`. |
| Does a read show a write at once? | Step 10: `resolution_status` in the capture made straight after | It still reads as new for a while: nothing is closed twice, the receipt prevents it. But an alert whose write had no clear outcome is settled by the next enabled pass; if Cortex takes longer than one poll, it ends as `unconfirmed` although it was closed. Then wait longer before `settle` in `auto-resolve.service.ts`. |

## Three more questions, about time

A run gets only the alerts **detected** from 5 minutes before its end to 30 minutes after it. Achilles reads that time from `detection_timestamp`; the time an alert last changed credits nothing, because an old alert that is touched during a later run would then count for that run.

| Question | Answered by | What to change |
|----------|-------------|----------------|
| Does `last_modified_ts` move, and when: when Cortex blocks something, when an analyst changes the status, with each new event? Does Cortex add a later run's block to an alert that is already open? | Steps 3 and 4: compare `detection_timestamp`, `last_modified_ts` and `action` of the same alert. For the second question, run the same blocked test again an hour later, and look whether a new alert appears. | A second block always gives a new alert: nothing. It lands on the old alert: the second run reads Detected or lower although Cortex stopped it. Ask the owner; don't put the last change back into `timestamp`. |
| Do long tests lose their first stages? A stage's alert detected more than 5 minutes before the time of its result is missed by a normal pass (a rule-revision re-check looks at the whole run). | Step 2: include a multi-stage test that runs longer than 10 minutes. Compare each stage's alert in Cortex with the stage's verdict in Achilles. | None missed: nothing. Missed: those stages read lower than they should. The window is shared by all EDRs, so ask the owner before changing it. |
| Are alerts removed or changed in Cortex: merged into another, deleted after a retention time, given another id, host or detection time? | Steps 3 and 4: is every alert of step 3 still in step 4, with the same `detection_timestamp`, host and files? Compare the alert ids in the Cortex console: in a capture they are stand-ins. | Nothing removes a stored alert here: one that is gone from Cortex keeps vouching for its run, and one under a new id is stored a second time. If that happens to alerts of tests, ask the owner. |

## Checks of the API's small print

| Check | Where | If it is not as assumed |
|-------|-------|-------------------------|
| `getAlertsByIds` accepts ids as strings | `alert_by_string_id`: `ok`, count 1. `alert_id_type` is the type Cortex sends. | An error or count 0: send numbers in `getAlertsByIds` (`cortex-client.ts`). |
| `get_endpoint` accepts a request without filters, sorted by `endpoint_id` | `endpoints_without_filters`: `ok` | A 400 or 500: the sort (see [above](#posture-and-auto-resolve)), or `listEndpoints` needs a filter that matches every endpoint. |
| `gte` and `lte` are inclusive | `at_one_instant`: a count of 1 or more in any row proves it. All 0 proves nothing: neither time may be the one the filter uses. | Exclusive: overlap the halves of a split window by a millisecond (`fetchWindow` in `sync.service.ts`); they share one instant now. |
| `total_count` stops at 9,999 | Only on a tenant with more alerts than that in the window: `count` in `alerts_api` with `--days 90` | It stops lower: lower `TOTAL_CAP` (`sync.service.ts`), or alerts are lost silently. It doesn't stop: nothing. |
| Paging is stable when alerts share a `creation_time` | `duplicates` in `checks.json` (step 7); `duplicateAlerts` and `duplicateAlertsAt` in the sync status: the count and time of the last read that saw repeats, kept over later polls and restarts until a reset or another tenant | Above 0, the list shifted while it was read and an older alert may be missing. Reset the checkpoint and read again: `POST /api/integrations/cortex/sync` with `{"reset": true}`. That also clears the two fields, so a count that comes back is from the new read. If it keeps happening, the sort in `alertPage` needs a second look. |
| Which `action` values appear | `by_source_and_action`, and the log: `[Cortex] unknown alert action …`, once per value and process | Look the alert up in Cortex, then see question 2. Until then the value reads as detected, never prevented. |
| Alerts skipped because they name neither a host nor an endpoint | `skipped` in `summary.json`, `skippedAlerts` in the sync status | Normal for firewall and identity alerts. If alerts of the endpoint agent are skipped, the host field has another name: question 4. |

## After a correction

1. Change the parsing. **Don't make it skip a kind of alert it stored before**: the sync only updates what it stores and deletes nothing, so the old document stays, its old action included, and still vouches in the re-check. Keep storing such an alert, with what was wrong about it corrected (no action, no evidence files). Then replace the matching file in `backend/src/services/cortex/__tests__/fixtures/` with an alert from a capture that has been read by a person. Drop `_provisional` from its name.
2. Raise `CORTEX_SYNC_VERSION` (`sync.service.ts`): every stored alert of the last 90 days is read again.
3. If verdicts already given may be wrong, raise `CORTEX_RULE_REVISION` (`defaults.ts`) **in the same change**: every result flagged from Cortex alerts is then judged once more. Never raise it alone. A test in `sync.service.test.ts` holds the pair and fails until you append the new one.
4. After the upgrade, wait for a sync status without `lastError`, and compare the runs of step 2 again.

A correction of the posture reads needs none of this: the next posture pass stores everything again. Points already in the score's trend stay as they were.

When questions 2 and 3 are answered and the verdicts match, remove "in validation" from the changelog's next entry, the docs and `.claude/rules/cortex.md`.
