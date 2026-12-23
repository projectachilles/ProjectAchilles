---
sidebar_position: 11
title: "Palo Alto Cortex XDR"
description: "Configure the Palo Alto Cortex XDR integration: alerts, verdicts and endpoint posture, read-only by default, with opt-in auto-resolve."
---

# Palo Alto Cortex XDR

The Cortex XDR integration connects ProjectAchilles to one **Cortex XDR**
tenant of Palo Alto Networks and matches what Cortex saw and did to each test
execution. Executions, stage verdicts, campaigns, notice emails, the execution
report and the Defense Score then treat Cortex like any other EDR.

:::warning[Not validated on a real tenant yet]
This integration is built from Palo Alto's public documentation. Nothing in it,
verdicts, posture and auto-resolve included, has been checked against a real
Cortex XDR tenant yet. Compare its first results with your Cortex XDR console
before you rely on them. Its verdicts count in the Defense Score, reports and
emails from the first sync. In doubt, a run reads **Detected** or lower, never
Prevented.
:::

| What is read | When | Used for |
|--------------|------|----------|
| **Alerts** | Every poll (5 minutes by default) | Detected and Prevented verdicts, the alert feed, technique coverage |
| **Endpoints** | Every 6 hours | The Achilles protection score and endpoint health |
| **Prevention profiles** | Every 6 hours | A list in the tab |
| **Disabled prevention rules** and **legacy exceptions** | Every 6 hours | Finding rules that keep Cortex from acting on the tests |

Everything appears in the [Analytics → Cortex XDR](../analytics/cortex) tab. The
opt-in write pass is described in
[Cortex XDR Auto-Resolve](./cortex-auto-resolve).

The integration is available on Docker-style backends only. On Vercel
(`backend-serverless/`) `GET /api/capabilities` reports `cortex: false`, and
there are no Cortex routes and no Settings card.

One Achilles install connects to one Cortex XDR tenant.

## Create the API key in Cortex XDR

By Palo Alto's documentation, API keys are created under **Settings →
Configurations → Integrations → API Keys**
([Create a new API key](https://cortex-docs.paloaltonetworks.com/xdr-api/create-a-new-api-key)).
The path can differ between versions.

1. Create a new key. As its security level choose **Advanced** (recommended).
   Achilles then sends a hash that is new for each request, never the key
   itself. A **Standard** key is sent as it is.
2. Choose the role (see below).
3. Set an expiry date if your policy asks for one. Replace the key before then,
   or the sync stops.
4. Copy the key. Cortex shows it only once.
5. Note the key's **ID** in the table of API keys, and the tenant's **API URL**.
   It looks like `https://api-<tenant>.xdr.<region>.paloaltonetworks.com`.

| Permission mode | Role of the key |
|-----------------|-----------------|
| **Read-only** (default) | **Viewer**. By Palo Alto's documentation it can read; whether it is enough for every posture read is not confirmed yet. |
| **Response** | A role that may also change alerts. Palo Alto's documentation doesn't say which role that is: ask your Cortex administrator, and give the key no more than that. Use a second key, so that the read-only one stays read-only. |

## Configure

**Settings → Integrations → Palo Alto Cortex XDR**. Changing these settings
needs the admin role.

| Field | Description |
|-------|-------------|
| API URL | The tenant's API address. An address copied from the console is corrected in the form (`api-` is added, a path is removed), and the form says what it changed. Only `https` hosts under `paloaltonetworks.com` are accepted. |
| API key ID | The number of the key in Cortex. |
| Key type | **Advanced** (default) or **Standard**, as the key was created. |
| API key | Stored AES-256-GCM encrypted, never shown again or logged. |
| Label | Optional display name. |
| Permission mode | **Read-only** (default) or **Response**, see [below](#permission-modes). |
| Polling interval | Minutes between syncs (1-1440, default 5). |
| Initial backfill | Days of alerts read by the first sync (1-90, default 30). |

- **Test Connection** reads alerts and endpoints and reports each on its own
  line. The alerts decide whether the test succeeds. It also checks the
  Elasticsearch key.
- **Save Settings** starts the first sync at once. When the URL, key ID, key or
  key type changed, the connection is tested first, and nothing is saved if the
  test fails.
- The saved key is only used with the saved URL and key ID. If you change
  either, enter the API key again.
- **Disconnect** removes the stored credentials. The Cortex data in
  Elasticsearch is kept.

:::info[Elasticsearch API key]
With a scoped Elasticsearch API key, this integration needs grants on
`achilles-cortex` and `achilles-cortex-posture` (`achilles-cortex*` covers
both), and `read` and `write` on the results indices. Saving checks them and
shows a red **Saved, but not syncing** notice if one is missing. See
[API key privileges for EDR integrations](./elasticsearch.md#edr-api-key-privileges).
:::

### With environment variables

`CORTEX_API_URL`, `CORTEX_API_KEY_ID` and `CORTEX_API_KEY` configure the
integration without the console; `CORTEX_API_KEY_TYPE`, `CORTEX_PERMISSION_MODE`
and `CORTEX_LABEL` are optional. See
[Environment Variables](../../deployment/environment-variables#edr-and-identity-integrations).

- While the first three are set, the card's fields are read-only and saving and
  disconnecting are refused (`400`). The auto-resolve mode can still be set in
  the card.
- Settings saved before the variables were set still win over them.
- There is no variable for the polling interval, the backfill or the
  auto-resolve mode.
- On a server installed with `deploy-server.sh` or `achilles-installer`, use the
  Settings card instead: every deploy rewrites `backend/.env` without the
  `CORTEX_*` variables.

:::warning[Installs with REQUIRE_ORG_ISOLATION=true]
The Cortex configuration is shared by the whole install, so every change is
refused with `403` there: saving, disconnecting, **Test Connection**, **Sync
now** and the auto-resolve mode. Use the `CORTEX_*` variables. Auto-resolve
can't be switched on there, and a mode that was `enabled` before keeps running:
see [Stopping auto-resolve](./cortex-auto-resolve#stopping-auto-resolve).
:::

## First sync and checks

1. Save the settings. The card shows the running sync and, once it ends, up to
   which time alerts were read.
2. Look at **Posture** in the card. Each of the four parts says how its last
   read went: read, not available in this tenant, refused, failed, or not read
   yet.
3. Run a multi-stage test on an endpoint that has both the Cortex XDR agent and
   the Achilles agent. Don't exempt the tests in Cortex: see
   [Endpoint Prerequisites](../../deployment/endpoint-prerequisites#cortex-xdr).
4. After the next polls, compare the verdict of each stage in **Analytics → All
   Executions** with what the Cortex XDR console says it did.

A full validation, with a script that captures redacted samples, is described in
the
[live validation runbook](https://github.com/projectachilles/ProjectAchilles/blob/main/docs/cortex-live-runbook.md).

## Sync behavior

- Every sync reads the alerts, matches them with test results, runs
  [auto-resolve](./cortex-auto-resolve) if it is on, and refreshes the posture
  when 6 hours have passed.
- Alerts are fetched by the time they **reached** Cortex, so an alert of a host
  that was offline isn't missed. They are matched to tests by the time Cortex
  **detected** the activity.
- The API can't list what changed since the last poll. Achilles therefore reads
  the last 72 hours again once an hour, so a late status change or action
  arrives too. A change on an older alert isn't seen.
- Alerts that name neither a host nor an endpoint are skipped. That is normal
  for firewall and identity alerts, and the card shows their number.
- The checkpoint moves only after a clean read. After an error the next poll
  reads the same range again; reading twice creates no duplicates.
- **Sync now** starts a sync at once. **Re-backfill** forgets what was read and
  runs the initial backfill again.
- Another API URL is another tenant: the sync starts from the beginning. Alerts
  of the former tenant stay in Elasticsearch.
- Achilles sends at most 3 requests a second. Palo Alto documents a limit of 10
  a second per tenant, shared with your other tools.

Two messages can appear in the card:

| Message | Meaning |
|---------|---------|
| *This tenant can't be searched by arrival time* | The tenant refuses the better time filter. Achilles reads by creation time instead and re-reads the last 14 days once a day. An alert that arrives later than that is missed. |
| *… alert(s) came twice* | The list shifted while it was read, so another alert may be missing. **Re-backfill** reads them all again. |

## How Cortex evidence becomes a verdict \{#how-cortex-evidence-becomes-a-verdict}

An alert counts for a stage when it is on the same host, close to the test in
time, and names the stage's binary. Achilles reads the names and paths of all
four processes that a Cortex alert can name, and of the file it is about. It
never reads or stores command lines, which can hold secrets.

| Cortex alert | Achilles verdict |
|--------------|------------------|
| Raised by the **endpoint agent** (`XDR Agent`), action `BLOCKED` or `PROMPT_BLOCK`, naming one test and at most one of its stages | **Prevented** |
| Raised by the endpoint agent, with any other action, unknown ones included | **Detected** |
| Raised by any other source: firewall, analytics, correlation rule, third party | **Detected** at most, whatever its action says |
| A block that names several stages of one test | **Detected** for each: the block can't be given to one of them |
| An alert that names several tests | Counts for none of them |

As with every EDR, a stage that exited `101` ran to completion and is never
Prevented. See
[Exit Codes & Outcomes](../analytics/exit-codes-and-outcomes).

If a verdict turns out wrong once real alerts have been seen, a later release can
correct the reading and check the stored Cortex verdicts of the last 90 days
again.

### Not used as evidence yet

For other EDRs, an alert can turn two kinds of failed run into **Protected**. For
Cortex both are off until a real alert of each kind has been seen:

- **A killed agent.** If Cortex ends the agent during a test, the task stays
  failed (`Agent went offline during execution` or `Task exceeded execution
  timeout`).
- **A launch block.** If Cortex blocks a test before it starts, the run stays at
  exit `260`, inconclusive.

## Permission modes \{#permission-modes}

| Mode | Allowed |
|------|---------|
| Read-only | Only the reads listed above. The API client refuses everything else before it is sent. |
| Response | The same reads, plus the one write of [auto-resolve](./cortex-auto-resolve): resolve an alert as security testing, with a comment. It stays off until you enable auto-resolve. |

There are no response actions: Achilles never isolates an endpoint, stops a
process, quarantines a file, or changes a policy or an incident.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `HTTP 401` | The key, its ID or its type is wrong, or the key has expired. Check that **Key type** matches the key in Cortex. |
| `HTTP 403` from Cortex on alerts or endpoints | The key's role doesn't allow the read. Give it at least the Viewer role. |
| *This tenant does not offer the Alerts API* | Neither version of the API that Achilles uses exists in this tenant. The integration can't work there. |
| Test Connection: alerts read, endpoints failed | Verdicts work. The protection score and endpoint health need the endpoints. |
| A posture part reads *Not available* | Cortex answered that this tenant doesn't have it. Nothing to fix. |
| A posture part reads *Refused* | The key's role doesn't allow the read, or the feature is switched off in the tenant. Compare with a key of a higher role. |
| *Enter the API key* although one is saved | You changed the URL or the key ID. The saved key is never sent to another tenant. |
| Saving answers `400` and names environment variables | The `CORTEX_*` variables are set. Change them there, or remove them and restart the backend. |
| Everything but reading answers `403` | `REQUIRE_ORG_ISOLATION=true`. Use the `CORTEX_*` variables. |
| `Insufficient permissions` | Your Achilles role can't change integrations. An admin can. |
| Red notice **Saved, but not syncing** | The Elasticsearch key lacks a grant. The notice lists what to add. |
| Alerts arrive, but no test is Detected | Check that the test ran on a host with the Cortex agent, and that both report the same host name (a domain suffix and upper or lower case don't matter). Then check in Cortex whether the alert names the test's binary. |
| Alerts have no ATT&CK techniques | Technique coverage counts no alerts then. Verdicts still work, because they rest on file names. |

Backend log lines of the integration start with `[Cortex`.

## See also

- [Analytics → Cortex XDR](../analytics/cortex)
- [Cortex XDR Auto-Resolve](./cortex-auto-resolve)
- [Endpoint Prerequisites → Cortex XDR](../../deployment/endpoint-prerequisites#cortex-xdr)
- [Cortex XDR API endpoints](../../api-reference/cortex)
