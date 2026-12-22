# Cortex XDR live validation runbook

The Cortex XDR integration was built from Palo Alto's public documentation. This runbook checks its assumptions against a real installation and says what to change for each answer. Until questions 2 and 3 are answered, Cortex verdicts are **in validation**.

The capture script (`backend/scripts/cortex-capture.ts`) is read-only: its client can only call the two alert searches and the endpoint list. It redacts everything before it writes.

## Before you start

- A Cortex XDR API key with the predefined **Viewer** role, type **Advanced**, with an expiry date. Delete the key when the validation is over.
- A Windows endpoint with the Cortex XDR agent and an Achilles agent, both online. Don't exempt the tests, their certificate or `C:\F0` in Cortex: that would hide every test from it.
- Node 22, and `npm ci` already run in `backend/`.
- For steps 5 and 6, an Achilles install [connected to Cortex](#connecting-an-install), and permission to use its API.

## Connecting an install

The console has no settings card for Cortex yet. There are two ways, and the install decides which:

| Install | How |
|---------|-----|
| A server set up with `scripts/deploy-server.sh` or `achilles-installer` | **Through the API.** Every deploy and upgrade rewrites `backend/.env` from a fixed list that has no `CORTEX_*`, so variables added there are lost at the next one, and the sync then stops without an error. What the API saves is in the settings volume (`/root/.projectachilles`, the key encrypted) and stays. |
| Any other install | Through the API, or with the `CORTEX_*` variables of `backend/.env.example` in the environment of the backend. |
| `REQUIRE_ORG_ISOLATION=true` | **Only the variables.** The API answers 403 to every change there (save, test, disconnect, manual sync), because the EDR settings belong to the whole deployment; reading the settings and the sync status still works. `deploy-server.sh` doesn't write this variable either. If you added it to `backend/.env` by hand on such a server, add it and `CORTEX_*` again after every deploy, and recreate the backend container. |

The API needs an Achilles API key with the `admin` scope. Test first, then save; `read -rs` keeps both keys off the screen, and the body goes through standard input so that they are not in the process list:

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

**What is redacted.** Only known fields are written. Hosts, users, domains, IP addresses, SIDs, endpoint ids and alert ids become stand-ins (`host-001`), the same one for the same value within one capture, but not between captures. Command lines, hashes and descriptions are dropped, and a technique keeps only its id. Paths keep standard folders, common Windows programs, and Achilles' test files and `task-<id>` folders; what follows the control id in a test file's name becomes `variant-001`. `[removed]` marks a value that could not be shown to be safe; `unknown-001` stands for a source, action or other label this version doesn't know.

**Before you pass a capture on, read every file.** Don't pass on the terminal output: it names the fields that were left out and can hold error messages, neither of them redacted.

## Steps

1. **Baseline.** Capture before any test, into `cortex-capture-1-baseline`. Note the Cortex XDR version, the agent version and the licence from the Cortex console.
2. **Run tests** from Achilles, on that one endpoint: a single-binary test, a multi-stage test, and a test with a file Cortex is known to block. Note the start time and what each one reported.
3. **Wait 15 minutes, then capture** into `cortex-capture-2-after-tests`. Look the same alerts up in the Cortex console, by time, and note what Cortex says it did (blocked, detected, quarantined).
4. **Wait two hours, close one of these alerts in the Cortex console, and capture again** into `cortex-capture-3-later`. Compare with step 3, matching alerts by `detection_timestamp`.
5. **Let Achilles sync** and read the status: `GET /api/integrations/cortex/sync/status`. Read the backend log for lines starting with `[Cortex`. Compare the verdict of each run in Analytics with what the Cortex console says.
6. **Launch block and killed agent.** Only if one happens, or can be provoked safely with a policy on the test endpoint: capture into `cortex-capture-4-launch-block`, and note whether Cortex stopped the orchestrator (`<uuid>.exe`), a stage (`<uuid>-<technique>.exe`) or the agent.
7. **A longer window.** Capture with `--days 30` into `cortex-capture-5-month`, for the paging checks.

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
| 8 | Which role may resolve alerts, and what happens to the incident? | Not by this version: it has no write path. Ask the organization's Cortex administrator which role allows it, and in step 4 note what closing an alert did to its incident. | Input for auto-resolve. |
| 9 | Which posture reads answer? | `endpoints_without_filters` in `checks.json` for the endpoint list. This version makes no other posture read; note the Cortex version (question 1). | Input for posture. |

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
| `get_endpoint` accepts a request without filters | `endpoints_without_filters`: `ok` | A 400 or 500: `listEndpoints` needs a filter that matches every endpoint. |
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

When questions 2 and 3 are answered and the verdicts match, remove "in validation" from the changelog's next entry, the docs and `.claude/rules/cortex.md`.
