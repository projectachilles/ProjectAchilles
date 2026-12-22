---
sidebar_position: 6
title: "Changing a Verdict by Hand"
description: "Change a run's verdict from its detail with a written reason, on installs that switch it on."
---

# Changing a Verdict by Hand

The rules decide a run's verdict from the test's exit codes and the EDR alerts matched to the run. Sometimes a person knows better: an EDR stopped a stage but recorded no action the rules can read, or an alert the rules counted was about another run. On an install that switches it on, an administrator or operator can change the run's verdict from its detail, with a written reason. The change is recorded with their name, can be revoked, and is marked *confirmed by a person* wherever the run's outcome is worded.

:::note[What it needs]
Changing a verdict by hand is **off by default**. The deployment turns it on with `MANUAL_VERDICT_OVERRIDES=true` in the backend's environment and a restart; no card and no organization's administrator can. It does not need [run readings](../integrations/run-readings): no key, no model, nothing sent anywhere. An install without the variable works exactly as before. Not on Vercel installs.
:::

## Turning it on \{#turning-it-on}

It is switched on for one install at a time, by whoever runs its backend. Decide it with the people who own the install's results: a change by hand changes what a run reads as, and can change the Defense Score.

1. **Set the variable** in the backend's environment and restart the backend, as your deployment does it:

   | Deployment | Command or place |
   |------------|------------------|
   | Fly.io | `flyctl secrets set MANUAL_VERDICT_OVERRIDES=true -a <backend app>`. Fly restarts the backend's machines. |
   | Render | The backend service's **Environment** page: add `MANUAL_VERDICT_OVERRIDES` with the value `true`, then save and deploy. |
   | Docker Compose | Add `MANUAL_VERDICT_OVERRIDES=true` to `backend/.env`, then `docker compose up -d backend`. A `docker compose restart` does not read the file again. |
   | Server install (`deploy-server.sh`, `achilles-installer`) | Add the line to `backend/.env`, then `docker compose -f docker-compose.server.yml up -d backend`. **It lasts only until the next run of the script** (an upgrade included), which rewrites `backend/.env`: add it again after each run. |

   The value must be exactly `true`. Any other value (`1`, `yes`, `TRUE`) leaves it off.
2. **Check it**: signed in as an administrator or operator, open a finished attack-test run in the Tasks page or in Analytics. Its detail has a **Change verdict** link under the verdict. Through the API, `GET /api/capabilities` answers `"manualOverrides": true`.

**To switch it off**, remove the variable (on Fly.io, `flyctl secrets unset MANUAL_VERDICT_OVERRIDES -a <backend app>`) and restart the same way. No new change can be made. The changes already made stay on record and can still be revoked. Whether they still count depends on the other switch:

- With `RUN_READINGS_CONFIRM=true` also set, every override still counts, those made by hand included: the rules read overrides whenever either switch is on.
- Otherwise every override stops counting, and verdicts and the Defense Score go back to the rules alone. Setting a variable again makes the ones still in effect count again.

## Where you change it

The **Change verdict** link is under the verdict in a run's detail:

- the Tasks page's detail panel;
- the Analytics run detail (Executions list or matrix);
- a campaign run's cell detail.

It is offered for a finished attack test that has no override. Cyber-hygiene results have no verdict to change.

## What it can change \{#what-it-can-change}

The same changes a [confirmed proposal](../integrations/run-readings#what-can-be-confirmed) can make, and nothing more:

| Change | When it is offered | What counts afterwards |
|--------|--------------------|------------------------|
| **Prevented**: a security control stopped a stage | The stage did not complete (an error code, not 101). On a test with no stages, the run, unless it exited 101. | That stage counts as stopped by a control. |
| **Detected**: an EDR alert detected the run | The rules give Unprotected. | The run counts as detected. No single stage gets the credit. |
| **Detected** from Prevented | An EDR's action made the run Prevented. | The action is set aside: the alert still counts, the action does not. |
| **Unprotected** or no verdict | EDR evidence made the run Detected or Prevented. | The EDR alerts matched to the run are set aside. |

Never offered:

- **Protected.** It comes from the test's own exit code, or from an EDR's block of the test before it ran.
- **Anything against what the test itself reported.** A stage that ran to completion (exit 101) is never marked stopped, and a run that is Protected by its own exit code cannot be lowered.
- **Detected from no verdict**, and **a lowering from Unprotected or from no verdict**.

The form lists only the changes the server has checked on the run as it is now: for each one it judges the run's results with the change applied, and leaves out any that would not give the verdict it names. When none is possible, the form says why.

## Making a change

1. Open the run's detail and select **Change verdict**.
2. The form shows the verdict the rules give now and the changes that are possible. Choose one.
3. Read what the change does. The form says it before the button, for example: *This changes the run's verdict from Detected to Prevented, and the Defense Score can change with it.* A lowering also says what it sets aside.
4. Write your reason (10 to 1,000 characters): what you saw that the rules did not weigh, and where. Press **Change verdict**.

The change is stored as an **override**, with your name, the time and your reason. It keeps a copy of what you were shown: the rules' reason, each stage's exit code, and what the EDRs had reported on each of the run's results.

The server refuses the change, and says why, when:

- the run reads differently now than when you opened the form;
- an EDR reported something new on the run since you opened the form;
- the run already has an override that was not revoked, also one that is no longer in effect. Revoke that one first;
- the run has no result in the analytics store, or the store cannot be reached.

After a refusal the form reads the run again. In Analytics and on a campaign page, the list shows the new verdict when it is read again.

Who can change a verdict:

- Administrators and operators (permission `analytics:verdicts:override`).
- Only from a signed-in session. An API key, a CLI token or a break-glass session cannot.

Anyone who can read the run and read proposals (`analytics:proposals:read`) sees the change under the verdict: who set it, when, and why.

## What changes, and how it is marked

A change by hand is an override like a confirmed proposal, so everything about one applies:

- **What changes**: the run's verdict wherever it is shown, and the Defense Score can change with it. The Tasks page's own words, the EDRs' own records, the regulator export and the next reading do not change. See [What changes, and what does not](../integrations/run-readings#what-changes-and-what-does-not).
- **How it is marked**: *confirmed by a person*, in the same places, with the same count on the Defense Score tile and in the report. The mark does not say whether a person changed the verdict by hand or confirmed a reading; the override does. See [How a confirmed result is marked](../integrations/run-readings#how-a-confirmed-result-is-marked).
- **A lowering covers what the EDRs had reported when you opened the form.** When an EDR later reports something of a new kind on the run, the override stops being in effect. See [Setting evidence aside](../integrations/run-readings#setting-evidence-aside); the same limits apply.
- **Where it stands** (in effect, not yet written, no longer in effect, revoked): see [Where an override stands](../integrations/run-readings#where-an-override-stands).

## Revoking

Under the verdict, select **Revoke**, write a reason (10 to 1,000 characters), and press **Revoke the override**. You can also revoke it from the **Overrides** tab in Analytics. The run reads as the rules give it again, and the score can change with it. The record stays, with both names and both reasons. The same run can be changed again later.

Revoking needs the permission `analytics:proposals:confirm` (administrators and operators) and a signed-in session. It works whatever is switched off.

## Finding the changes

Analytics has a tab listing every override of the organization, by hand and confirmed from readings, with who made it, how and when, and where it stands. It is called **Proposals** on an install that shows proposals to reviewers, else **Overrides**, and appears once an override exists. Select one to see what the person was shown and to revoke it.

Overrides are never deleted. Their copy of what the person was shown holds real host names. Everyone who can read proposals can read it, and so can a `read`-scope API key.

## Related

- [Run readings](../integrations/run-readings): a model's reading of a run, and confirming what it proposes
- [Exit codes and outcomes](exit-codes-and-outcomes): how the rules decide a verdict
- [Risk acceptance](risk-acceptance): leaving a known gap out of the Defense Score, without changing its verdict
- [Run readings API](../../api-reference/run-readings#changes-by-hand): the routes
