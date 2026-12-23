---
sidebar_position: 12
title: "Cortex XDR Auto-Resolve"
description: "Resolve the alerts of Achilles tests in Palo Alto Cortex XDR as security testing, so continuous validation doesn't fill your SOC queue."
---

# Cortex XDR Auto-Resolve

The [Cortex XDR integration](./cortex) has one opt-in pass that writes to Cortex
XDR. It resolves the new alerts that name an Achilles test, so that continuous
validation doesn't fill your SOC queue. It is off by default.

Each alert gets the status `resolved_security_testing` and this comment:

```text
Achilles test <test uuid>: authorized continuous validation. Resolved automatically by ProjectAchilles.
```

:::warning[Not validated on a real tenant yet]
This pass is built from Palo Alto's public documentation and has never run
against a real Cortex XDR tenant. Start with a dry run. Two things are not
known yet: which role a key needs to change alerts, and whether Cortex also
closes an **incident** when the last of its alerts is resolved. Check both on
your tenant before you leave it on.
:::

It changes nothing else: no incident, no severity, no policy, no endpoint. It
never touches test results, so the Defense Score is the same with and without it.

## Modes

| Mode | Effect |
|------|--------|
| **Disabled** (default) | Nothing happens. |
| **Dry-run** | Reads the candidates again from Cortex and records what would be resolved. Changes nothing in Cortex. Works in read-only mode. |
| **Enabled** | Resolves the candidates and records a receipt for each. Needs **Response** permission mode. |

- The mode belongs to a tenant. For another API URL it reads as disabled, until
  you choose one there. When you return to a tenant, its mode returns too,
  unless you chose another one meanwhile.
- Saving the integration in read-only mode turns **Enabled** into **Disabled**,
  and it stays off when you return to Response mode. A dry run is kept.
- A dry-run receipt never blocks a later real pass.

## Which alerts are resolved

An alert is resolved only when **all** of these hold:

| Condition | Why |
|-----------|-----|
| It is matched to an Achilles test | The sync tied it to a test result. |
| The test's UUID is in one of the alert's own file names or paths | A test's main program and every stage program have it in their names, so the alert is about the test. |
| It is still **new**, in Achilles and in Cortex | An alert that an analyst took belongs to the analyst. |
| Cortex detected it in the last 30 days | Older ones are left alone. |
| It has no receipt yet | Achilles never resolves an alert twice. One that an analyst reopens stays open. |

### Test alerts that stay open

These stay open for a person, without a receipt or an error:

- An alert that is matched only by a folder, or by the first word of the test
  bundle's name. That word can also be the name of a real product, so the alert
  may be a real one.
- Some alerts that arrive late. Once a stage has its own Cortex alert, Achilles
  looks for more alerts of that result only while the stage isn't Prevented, and
  for 72 hours after the test. An alert that arrives later isn't matched, so it
  stays open. Don't count on this: a late alert that is still matched can be
  resolved.
- An alert that an analyst already took.
- An alert older than 30 days.

## How a pass works

The pass is part of every sync: after the alerts were read and matched, and
before the posture is read.

1. It takes up to **30** alerts, the oldest match first.
2. It reads all of them again from Cortex. Only those that are still new there
   go on. If Cortex returns none of them, the pass stops and writes nothing.
3. It sends one write per alert. Directly before each it checks again that the
   mode, the credentials and the permission mode are unchanged.
4. After 30 seconds it starts no new write. The rest waits for the next sync.

**A write is never repeated.** When the answer to a write is unclear (a timeout
or a server error, for example), the pass stops. The next enabled pass reads
the alert and records what it finds:

| Cortex then says | Receipt |
|------------------|---------|
| Resolved as security testing | Resolved |
| Any other status | **Not confirmed** (`unconfirmed`). Look at the alert in Cortex XDR; Achilles leaves it to you. |
| The alert is gone | `not_found` |

When Cortex refuses a write (`400`, `401`, `403`, `404` or `429`), nothing was
changed. The pass stops and a later one tries again.

## Setup

1. **Keep read-only mode and choose Dry-run.** In **Settings → Integrations →
   Palo Alto Cortex XDR**, open **Alert auto-resolution**.
2. **Run tests for a few days and read the receipts.** Each names an alert that
   **Enabled** would resolve. Look for one that is not about a test. If you find
   one, stay in dry run and report it.
3. **Create a second API key** in Cortex, with a role that may change alerts.
4. **Switch to Response.** Enter the new key ID and key, set **Permission mode**
   to **Response** and click **Update Settings**. Auto-resolve doesn't change.
5. **Choose Enabled.** The next sync resolves the matching alerts.
6. **Open one of them in Cortex XDR.** Check its status and comment, and what
   happened to its incident. If incidents close in a way your analysts don't
   want, set the mode to **Disabled**.

:::note
There is no limit to one test or host. **Enabled** also resolves alerts that are
first matched in the same sync, before anybody has looked at them. For a
controlled first run, follow step 10 of the
[live validation runbook](https://github.com/projectachilles/ProjectAchilles/blob/main/docs/cortex-live-runbook.md).
:::

## Receipts

The section shows how many alerts were resolved, and how many a dry run would
have resolved, over 24 hours, 7 days and 30 days. If the
last pass had errors, their number and the first one follow; the rest are in the
backend log. Below are the latest 20 receipts.

Receipts are stored on the alert in `achilles-cortex`:

| Field | Description |
|-------|-------------|
| `f0rtika.auto_resolved` | `true` after a real pass, also with an error. Never set by a dry run. |
| `f0rtika.auto_resolved_at` | When the receipt was written |
| `f0rtika.auto_resolve_dry_run_at` | When a dry run recorded the alert |
| `f0rtika.auto_resolve_mode` | `dry_run` or `enabled` |
| `f0rtika.auto_resolve_error` | `not_found`: Cortex no longer has the alert. `not_applied`: Cortex answered without changing it. `unconfirmed`: see above. `invalid_id`: the stored id isn't a Cortex alert id. |

:::warning
Don't delete the `achilles-cortex` index while auto-resolve is enabled. The
receipts are the only memory of what was already resolved. Without them, an
alert that an analyst reopened could be resolved again.
:::

## Stopping auto-resolve \{#stopping-auto-resolve}

Set the mode to **Disabled**. A running pass stops before its next write.

With `REQUIRE_ORG_ISOLATION=true` that change is refused (`403`), but a mode that
was enabled before keeps running. Then:

- **Credentials in `CORTEX_*` variables:** set
  `CORTEX_PERMISSION_MODE=read_only` and restart the backend. The mode returns
  if you set `response` again.
- **Credentials saved in the console:** the variables change nothing. Set
  `REQUIRE_ORG_ISOLATION` to `false`, restart, set the mode to **Disabled**, then
  switch isolation on again. Better: disable it before you switch isolation on.
- **At once, in both cases:** take the right to change alerts from the key in
  Cortex.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| **Enabled** can't be chosen | The integration isn't saved in Response mode. |
| Last pass: `HTTP 403 … may not change alerts` | The key's role can't change alerts. Nothing was changed. |
| Every pass stops with `HTTP 400` at the same alert | Cortex refuses this one, and it stays first in the queue. Set it to another status in Cortex by hand. |
| A receipt says *Auto-resolve not confirmed* | The outcome of the write is unknown. Look at the alert in Cortex XDR. |
| A receipt says *the console applied no change* | Cortex answered, but didn't name the alert as changed. Resolve it by hand. |
| *Last pass ended early* | The pass ran out of time. The rest follows with the next sync. |
| Dry run, but no receipts | No new alert names a test. Check `alertsCorrelated=` in the backend log line `[Cortex-Enrichment]`, and see [Test alerts that stay open](#test-alerts-that-stay-open). |
| The mode is off after a change of the API URL | The mode belongs to a tenant. Choose it again. |

The backend log has lines starting with `[Cortex-AutoResolve`.

## See also

- [Palo Alto Cortex XDR](./cortex): setup, sync and verdicts
- [API endpoints](../../api-reference/cortex#auto-resolve)
