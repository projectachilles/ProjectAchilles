# Palo Alto Cortex XDR Integration for ProjectAchilles

## Overview

This adds a native **Palo Alto Cortex XDR** integration to ProjectAchilles, comparable to the SentinelOne and Sophos integrations. User documentation lives in the wiki: [Cortex XDR integration](../wiki/docs/user-guide/integrations/cortex.md), [auto-resolve](../wiki/docs/user-guide/integrations/cortex-auto-resolve.md), [Analytics tab](../wiki/docs/user-guide/analytics/cortex.md), the [API reference](../wiki/docs/api-reference/cortex.md) and the endpoint guide, [Endpoint Prerequisites](../wiki/docs/deployment/endpoint-prerequisites.md#cortex-xdr).

**Not validated on a real tenant yet.** The integration is built from Palo Alto's public documentation. The [live validation runbook](cortex-live-runbook.md) lists what to check, how to capture redacted samples, and what to change for each answer. Until then, compare its verdicts with the Cortex XDR console before you rely on them; they count in the Defense Score, reports and emails from the first sync.

The integration runs on the Docker-style backends (`backend/`). Vercel deployments (`backend-serverless/`) don't include it, and `GET /api/capabilities` reports `cortex: false` there, which hides it in the UI.

- **Data sources:** alerts (Alerts API v2, v1 as fallback), endpoints, prevention profiles, disabled prevention rules and legacy exceptions.
- **Verdicts:** Prevented only when the Cortex endpoint agent (`XDR Agent`) reports `BLOCKED` or `PROMPT_BLOCK` in an alert that names one test and at most one of its stages. Every other matched alert is Detected at most. A killed agent and a launch block are not credited to Cortex yet.
- **Posture, every 6 hours:** endpoint health, a protection score (computed by Achilles, not a Palo Alto score), prevention profiles, and the rules and exceptions that would exempt the tests.
- **One tenant per install.**
- **Permission modes:**
  - **Read-only (default):** only a closed list of read paths. Cortex uses `POST` for reads too, so the client checks the path, not the method.
  - **Response:** also allows the one write of the auto-resolve pass: resolve an alert as security testing, with a comment. There are no manual response actions.
- **Auto-resolve is OFF by default** (off, dry run, on).
- **Rate limit:** at most 3 requests a second. Palo Alto documents 10 a second per tenant.
- **Secret storage:** the API key is stored AES-256-GCM encrypted and is never returned to the frontend or written to logs.

## Configuration

1. In Cortex XDR create an API key. By Palo Alto's documentation this is under **Settings → Configurations → Integrations → API Keys** ([Create a new API key](https://cortex-docs.paloaltonetworks.com/xdr-api/create-a-new-api-key)). Choose the security level **Advanced** and a role:
   - **Read-only mode:** `Viewer`. By the documentation it can read; not confirmed for every posture read.
   - **Response mode:** a second key, with a role that may also change alerts. Palo Alto's documentation doesn't say which role that is.
2. Copy the **key** (shown once), its **ID** and the tenant's **API URL** (`https://api-<tenant>.xdr.<region>.paloaltonetworks.com`).
3. In ProjectAchilles go to **Settings → Integrations → Palo Alto Cortex XDR** and fill them in.
4. Click **Test Connection** (alerts and endpoints are reported separately), then **Save Settings**. The first sync starts at once.

Alternatively set `CORTEX_API_URL`, `CORTEX_API_KEY_ID` and `CORTEX_API_KEY`, and optionally `CORTEX_API_KEY_TYPE` (`advanced` or `standard`), `CORTEX_PERMISSION_MODE` (`read_only` or `response`) and `CORTEX_LABEL`. While the first three are set, the UI can't save or disconnect. Don't use the variables on a server installed with `deploy-server.sh` or `achilles-installer`: every deploy rewrites `backend/.env` without them.

A scoped Elasticsearch API key needs `read`, `write`, `view_index_metadata` and `create_index` on `achilles-cortex` and `achilles-cortex-posture`.

## ProjectAchilles permissions

Saving or testing the integration needs `integrations:write`, which the **admin** role has. A user without it gets `HTTP 403 {"success":false,"error":"Insufficient permissions"}` from ProjectAchilles itself, not from Cortex. With `REQUIRE_ORG_ISOLATION=true` every Cortex write route, including manual **Sync now** and the auto-resolve mode, returns 403: use the environment variables. An auto-resolve mode that was enabled before keeps running there; see [Stopping auto-resolve](cortex-live-runbook.md#stopping-auto-resolve).

## Security notes

- **Least privilege:** use a Viewer key unless you use auto-resolve; give the admin role only to users who manage integrations.
- **Never exempt the tests in Cortex.** Don't trust the Achilles signing certificate, exempt `C:\F0`, `/tmp/F0` or `/opt/f0`, or exempt what the agent starts. The agent and all tests share one certificate, so such a rule blinds Cortex to every test. If Cortex blocks the agent itself, allow that one file by its SHA-256. The Cortex XDR tab flags the rules it recognizes and names those that may cover the tests and that it can't read: check these in Cortex XDR. See the endpoint guide.
- **Command lines are never read or stored**, because they can hold secrets.
- **Response mode lets ProjectAchilles write to your Cortex XDR tenant.** Keep it read-only unless you use auto-resolve.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `HTTP 401` | Wrong key, key ID or key type, or an expired key | Check that the key type matches; replace an expired key |
| `HTTP 403` from Cortex | The key's role is too low | Give it at least Viewer; for auto-resolve a role that may change alerts |
| "This tenant does not offer the Alerts API" | Neither version of the Alerts API answers | The integration can't work on this tenant |
| A posture part shows Not available, Refused or Failed | That part could not be read; the others are not affected | See the message in the card; nothing is shown as zero |
| Save returns 400 about environment variables | `CORTEX_*` credentials are set | Change the variables, or remove them to configure from the UI |
| Save asks for the API key again | The URL or key ID changed | Enter the key; a saved key is never sent to another tenant |
| Save or Sync returns 403 | `REQUIRE_ORG_ISOLATION=true` | Configure with the `CORTEX_*` variables |
| Auto-resolve pass stops with `403` | The key may not change alerts | Use a key whose role may; nothing was changed (`[Cortex-AutoResolve-ERROR]` log lines show the error) |
