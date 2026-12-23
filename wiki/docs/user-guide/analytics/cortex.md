---
sidebar_position: 11
title: "Palo Alto Cortex XDR"
description: "Read the Cortex XDR tab in the ProjectAchilles Analytics dashboard: detection coverage, alert correlation, the Achilles protection score, endpoint health and rules that exempt tests."
---

# Palo Alto Cortex XDR

When the Cortex XDR integration is configured, a **Cortex XDR** tab appears in
the Analytics dashboard (`?tab=cortex`). Like the other EDR tabs, it answers one
question:

> Of the attack simulations we launched, what share did Cortex XDR catch?

It also shows posture that helps explain the answer: how well the endpoints are
protected, and which rules in Cortex keep it from acting on the tests.

:::warning[Not validated on a real tenant yet]
The integration is built from Palo Alto's public documentation. Compare what the
tab shows with your Cortex XDR console before you rely on it.
:::

The tab is hidden until the integration is configured, and never appears on
Vercel. To set it up, see [Integrations → Cortex XDR](../integrations/cortex).

## Header and date range

The header shows up to which time alerts were read, the error of the last sync
if there was one, and a **Sync Now** button. The sync runs in the background and
the cards reload when it ends.

Tiles, timeline, alert feed, technique coverage and the check for missed tests
follow the **Analytics date picker**. The posture cards show the latest read,
whatever the range.

## Tiles

| Tile | What it shows |
|------|---------------|
| **Achilles protection score** | The [score](#protection-score) and its trend. |
| **Cortex XDR Alerts** | Alerts in the range: linked to tests or organic, by severity. |
| **Detected / Prevented** | The share of attack simulations in the range that Cortex detected, and the share it prevented (see [Detection rate](#detection-rate)). |
| **Cortex XDR response** | Alerts in which the endpoint agent blocked something, and alerts that only detected. |
| **Auto-Resolve** | The mode and the number of resolved alerts. A dry run counts as 0 here. |

## Protection score \{#protection-score}

**The score is calculated by Achilles, not by Palo Alto Networks.** It is the
share of scored endpoints that pass every one of these checks that they report:

| Check | Passes when |
|-------|-------------|
| **Checked in (7 days)** | Cortex saw the endpoint in the last 7 days. |
| **Agent protecting** | The agent's operational status is *protected*. |
| **Content up to date** | The content status is *up to date*. |
| **Prevention policy assigned** | The endpoint has a prevention policy. |

- A check counts only where the endpoint reports a value that Achilles knows. A
  missing or unknown value is skipped, not failed. The card shows for each check
  how many endpoints report it and how many of those pass.
- An endpoint that reports nothing the checks can use is left out of
  the score. The card, the tile and the Security Dashboard say how many there are:
  a high score of a few endpoints says little about the rest.
- Isolation is no check: an isolated endpoint is contained, not unprotected.
- Uninstalled endpoints are left out everywhere.

The score never changes the Defense Score. It also appears as a tile and a trend
line on the [Security Dashboard](../console/security-dashboard).

## When posture could not be read

Endpoints, prevention profiles, disabled prevention rules and legacy exceptions
are read separately, every 6 hours. Each card says how the last read went:

| State | Meaning | What the card shows |
|-------|---------|---------------------|
| **Read** | It went well | The data and the time |
| **Not available** | Cortex answered that the tenant doesn't have it | No data |
| **Refused** | The key's role may not allow it, or the feature is off | The last good read, with its time |
| **Failed** | Another error | The last good read, with its time |
| **Not read yet** | No posture pass has run | No data |

A part that wasn't read is never shown as zero or as "nothing found".

## Endpoint health

Counts as Cortex reports them: endpoints, connected, disconnected, connection
lost, partially protected, unprotected, content outdated and isolated. A count
that no endpoint reports reads **not reported**, not 0.

## Timeline and alert feed

The timeline plots test executions against Cortex alerts. The feed lists every
alert in the range with severity, title, host, response, first technique, linked
test, status and age. Filters:

- **Source**: All / Linked to tests / Organic.
- **Severity**: All severities or High & critical.
- **Type**: All sources, **Endpoint agent**, or **Other sources**.

**Other sources** are firewalls, analytics, correlation rules and third parties.
Their alerts are marked **Not the endpoint agent**, here and in a run's detail,
and count as **Detected** at most. See
[How Cortex evidence becomes a verdict](../integrations/cortex#how-cortex-evidence-becomes-a-verdict).

Alerts have no link to the Cortex XDR console. Look them up there by time and
host.

## Technique coverage

A table per technique, split into **prevented**, **detected only** and
**missed** executions, with the alerts in the range that name the technique.
Click a technique to see its alerts.

If none of the alerts names a tested technique, a line under the table says so.
The alerts column is then 0, but prevented and detected still count, because
they rest on file names.

## Rules that exempt Achilles tests

This card lists disabled prevention rules and legacy exceptions in Cortex that
cover Achilles:

| Finding | Meaning |
|---------|---------|
| **Achilles certificate trusted** | A rule names the active signing certificate. All Windows tests are signed with it, so the rule covers every one of them. |
| **Achilles folder exempt** | A rule covers a folder the tests run in: `C:\F0`, `/tmp/F0` or `/opt/f0`. |
| **Achilles agent exempt** | A rule covers the Achilles agent. |

- **Critical** (red): the rule has no further conditions. Remove it.
- **Check** (yellow): the rule has further conditions, so it may cover less than
  it seems. Or it is a legacy exception whose text only *mentions* Achilles.
  Look at it in Cortex XDR.
- **Missed tests that a rule covers**: unprotected runs (exit code `101`, no
  Cortex alert) whose files a rule without further conditions covers. That rule
  may be why Cortex missed them.

:::note[An empty list proves nothing]
Achilles doesn't recognize every way to write a path or a signer in Cortex, and
it doesn't read the file allow list.

A note names active prevention rules with conditions that Achilles can't read, and
legacy exceptions whose text it can't read. A rule whose readable path covers neither
the test folders nor the agent isn't named. While such a note is shown, the card
doesn't say that nothing was found. Check those rules and exceptions in Cortex XDR.
:::

For what to allow instead, see
[Endpoint Prerequisites → Cortex XDR](../../deployment/endpoint-prerequisites#cortex-xdr).

## Prevention profiles

The prevention profiles as configured in Cortex: name, platform, whether it is a
default, the usage count Cortex gives and when it was changed. They are for
information; nothing here is scored.

## Detection rate

The tile and the technique table use the same per-execution definition as the
other EDR tabs, with the flags `f0rtika.cortex_detected`,
`cortex_stage_detected` and `cortex_stage_prevented`:

```
detectionRate = (prevented + detectedOnly) / executions × 100
```

See [CrowdStrike → Detection Rate](./crowdstrike#detection-rate) for the full
definition.

## See also

- [Integrations → Cortex XDR](../integrations/cortex): setup, sync and verdicts
- [Cortex XDR Auto-Resolve](../integrations/cortex-auto-resolve)
- [Cortex XDR API endpoints](../../api-reference/cortex)
- [Exit Codes & Outcomes](./exit-codes-and-outcomes)
