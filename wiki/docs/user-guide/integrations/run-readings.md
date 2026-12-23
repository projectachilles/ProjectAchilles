---
sidebar_position: 6
title: "Run Readings"
description: "A model reads the evidence of each finished attack-test run and explains what happened, beside the verdict. On its own it never changes a result or the score."
---

# Run Readings

A run reading is a short explanation of one attack-test run, written by a model. The model is given the run's evidence (the test's output, what each stage reported, the verdict, and your EDR's alerts on the host) and writes down what happened. The console shows the explanation in the run's detail, under the verdict.

**A reading on its own changes nothing.** The verdict (Protected, Prevented, Detected, Unprotected) is still decided by the rules described in [Exit Codes and Outcomes](../analytics/exit-codes-and-outcomes). No result, no report and no Defense Score is affected by a reading, whether it is right or wrong. The one exception is a person's decision: when a reading proposes a different verdict, an administrator or operator can [confirm the proposal](#confirming-a-proposal), with a written reason, and the run then reads as proposed, marked *confirmed by a person*.

The feature is **off by default**. With it off, nothing is sent anywhere.

:::note
Run readings work on Docker Compose, Render, Fly.io and server installs. They are **not available on Vercel** (the serverless backend), and the settings card is hidden there.
:::

## Before you turn it on

Three things to know first.

- **Evidence leaves your install.** Each reading sends the run's evidence to the Claude API (Anthropic), using an API key you supply. Host names, user names and similar names are replaced with stand-ins first, but not everything can be replaced. Read [What is sent](#what-is-sent), and use the preview on the card to see the exact text for one of your own runs.
- **It costs money.** Usage is billed to the organization that owns the API key. A daily limit bounds it; see [Cost and limits](#cost-and-limits).
- **The settings are one per install.** One key and one switch serve every organization of the deployment. See [Installs with several organizations](#installs-with-several-organizations).

You need a Claude API key. Create one in the Claude Console for the organization that should be billed.

## Turn it on

1. Open **Settings → Integrations → Run readings**. Saving needs the administrator role.
2. Paste the key into **API key**. It is stored encrypted (AES-256-GCM) and is never shown again or logged.
3. Click **Test key**. The console looks the model up at the provider, which proves the key and the model name. No reading is asked for and nothing is billed.
4. Click **Show what would be sent for the newest run** and read the evidence text. This sends nothing. It works before readings are on, so you can decide with the real text in front of you.
5. Tick **Read finished attack-test runs** and click **Save Settings**.

From then on, each attack-test run that finishes is read about 15 minutes later. Runs that finished before you switched readings on are never read.

## Settings

| Setting | Default | What it does |
|---------|---------|--------------|
| **Read finished attack-test runs** | Off | The switch. A key alone never switches readings on. |
| **API key** | none | The Claude API key. Leave the field blank to keep the one already saved. |
| **Model** | `claude-opus-5-5` | The model that reads. Readings were measured with the default; another model has not been measured. Changing the model reads the runs still being watched again. |
| **Most readings in 24 hours** | 300 | The daily limit, from 1 to 5000. A run that is read again counts again. |
| **Send in batches** | On | Sends readings through the provider's batch interface: half the price, and a reading usually arrives within the hour. Off asks for each reading at once. |
| **Show proposals to reviewers** | Off | Adds the Proposals tab to Analytics for administrators and operators. See [Reviewing proposals](#reviewing-proposals). It needs a saved key and works with readings switched off. |

**Remove the key** stops readings and deletes the stored key. Readings already made are kept. A batch that was already sent is still answered and billed by the provider.

## Which runs are read, and when

- **Attack tests only.** A finished test run is read whether it completed or failed. Cyber-hygiene bundles are never read: their result is a list of settings, and there is nothing to explain. Run Command, agent updates and uninstalls are not test runs.
- **First reading:** about 15 minutes after the run finishes, so the EDR's alerts have had time to arrive.
- **Later looks:** the console looks at the run's evidence again 30 minutes later, then 1, 2, 4 and 8 hours after the look before, then every 12 hours, until 72 hours after the run finished. EDR alerts can arrive or change during that time.
- **A run is read again only when its evidence changed** in a way that matters: a new alert inside the run, a changed action on one, a new model. An alert that merely stays open and collects activity from later runs does not cause a new reading.
- **At most 5 readings per run.** After that the run is no longer followed.

With batches on, the answer usually takes up to an hour more. So a reading usually appears between 20 minutes and an hour and a quarter after a run finishes.

## What is sent

For each run:

- the test's name, category and techniques, and the host's operating system
- the task's status and error
- each stage's name, description, exit code and what it reported
- the start and the end of the test's output (about 6,000 characters) and the end of its error output (about 2,000)
- the verdict by rule, with its reason

For up to 25 EDR alerts on the host around the run, those inside the run first:

- the title, part of the description, source, severity, category and techniques
- its times and the action the EDR recorded
- host names
- up to 12 evidence items each: file name, path, the program that started it, verdict and action

With these go the instructions, which are the same for every run. The preview shows them too.

### Names are replaced first

Before anything is sent, the console replaces:

- host names, their domains and parent domains
- user names, including those in profile paths (`C:\Users\<name>`) and in `DOMAIN\account` form
- tenant ids
- email addresses

Each is replaced with a stand-in such as `HOST-1` or `USER-2`. The run's own host is always `HOST-1`. The table that maps stand-ins back to real names stays on your server; when the console shows a reading, it puts the real names back.

:::caution[What is not replaced]
The replacement is best effort. These are sent as they are:

- **IP addresses.**
- **A name that appears only inside free text**: another machine's name in an alert's description, or a name the test prints in its output, when no field of the evidence gives that name.
- **A lower-case `domain\account`** whose domain is not a known host or domain.

Use **Show what would be sent for the newest run** on a few of your own runs before you switch readings on.
:::

## Where you see a reading

A **Reading** card appears under the verdict in three places:

- **Tasks**: the detail panel of a finished test. See [Task Execution](../agent-management/task-execution#the-reading-in-the-detail-panel).
- **Analytics → All Executions**: the run detail.
- **Campaigns**: click a cell of a run's evidence matrix to open its detail.

The card shows:

- **The explanation**, a few sentences. References such as `[E3]` point at evidence items; hover one to see which.
- **The evidence cited**, listed under the text with each item's id and title.
- **The model and the time**, with the words `written by a model`.
- A closing line: *A model's explanation of the run's evidence. It does not change the verdict or the score.*

### What the console adds to the model's text

The explanation is the model's own wording, and it can say more than the evidence supports. So the console adds facts it decided itself, which the text cannot change:

| On the card | Meaning |
|-------------|---------|
| `inside the run` / `outside the run` after a cited EDR alert | Whether the alert belongs to this run, decided by the console from the alert's times. An alert outside the run is about something else on that host, whatever the text says about it. |
| `Achilles' own action` after a cited EDR alert | The action recorded on the alert was ProjectAchilles' own automatic mitigation. It does not show your EDR stopping anything. |
| *The console's own check of the evidence does not support a conclusion of this reading. Go by the verdict.* | The reading concludes something that the console's check of the evidence did not support. The card does not say which conclusion. |
| *The model could not tell from the evidence why the run did not complete.* | The model said so itself. The explanation is then a description, not a cause. |

**When the card and the verdict disagree, the verdict is the measurement.** Treat the reading as a colleague's note on the run: useful for finding where to look, never the result.

### In the execution report \{#in-the-execution-report}

The [execution report](../analytics/execution-report) can print readings too, and only when you ask it to. Tick **Run readings** in the report's toolbar. The report is built again, and each run in **Appendix B · Run timelines** that has a reading gets it under its timeline:

- the explanation, labelled **Reading**, with the model and the time and the line *A model's explanation of the run's evidence. It does not change the verdict or the score.*
- the evidence it cites, with `inside the run` / `outside the run` and `Achilles' own action` after each EDR alert, as on the card
- the two warning lines from the table above, when they apply

The Method page then explains what a reading is. Nothing else in the report changes: every outcome, rate and score is the same with the box ticked or not.

Things to know:

- **The box starts unticked every time**, and the choice is not remembered. A reading is a model's text about your hosts and alerts, and a report is a document that leaves the console, so it is a decision for each report.
- **Readings are printed with the run timelines only**, which a report has when its scope is 25 runs or fewer. With more runs, the toolbar says so; narrow the filters to print them.
- The toolbar says how many of the report's runs have a reading. A run has none when it finished before readings were switched on, when it is a cyber-hygiene bundle, when its reading has not been made yet, or when its task was deleted from the Tasks page.
- The box is shown to people who can see the Reading card (see [Who can see it](#who-can-see-it)). It is there whether or not readings are switched on; with readings off and none stored, the toolbar says that no run has one.
- A proposed verdict is never printed.

### Other states

- **No reading yet. One is on its way.** The run is waiting in a batch or is about to be looked at.
- **The model declined to read this run. The verdict is not affected.** The provider's safety checks refused the request. Attack-test output can look like an attack to them. The run is not sent to another model.
- **No card at all.** See [No Reading card](#no-reading-card).

### Who can see it

The card needs permission to read tasks and to read Analytics, because the explanation draws on EDR alerts. Administrators, operators and analysts have both. Explorers do not see the card.

Only administrators can change the settings on the Run readings card.

## Cost and limits

The card's **Last 24 hours** section shows the readings made, refused and failed, the runs waiting in a batch, the runs still watched for new evidence, and the tokens used. The counts are your organization's. The token counts are the numbers the provider bills by.

What bounds the cost, in order:

1. **The daily limit** (300 by default), counted over any 24 hours and across the whole install. Runs waiting in a batch count. A run over the limit is not dropped: the console tries it again every 30 minutes, until there is room or the run's 72 hours end.
2. **5 readings per run.**
3. **3 attempts on the same evidence** when a request fails: the second 30 minutes after the first, the third 4 hours later.

A request that never reached the model is not counted against the limit, so a provider outage does not use the day up.

If the provider refuses the API key, readings stop and the card shows the error until a working key is saved.

:::note[A limit you should know]
A batch whose creation timed out after it reached the provider is billed by the provider but never collected by the console. This is rare, and the console does not retry a batch creation, so that it can never create two.
:::

## Environment variables

On an install where the card is read-only, or when you prefer configuration in the environment, set:

| Variable | What it does |
|----------|--------------|
| `RUN_READINGS_API_KEY` | The Claude API key. Setting it makes the card read-only. The other variables are read only while it is set. |
| `RUN_READINGS_ENABLED` | `true` switches readings on. Any other value, or leaving it out, is off. |
| `RUN_READINGS_MODEL` | The model id. Default `claude-opus-5-5`. |
| `RUN_READINGS_BATCH` | `false` asks for each reading at once. Default: batches. |
| `RUN_READINGS_DAILY_LIMIT` | The daily limit, 1 to 5000. Default 300. |
| `RUN_READINGS_REVIEW` | `true` shows proposals to reviewers. Any other value, or leaving it out, is off. |
| `RUN_READINGS_CONFIRM` | `true` lets a person [confirm a proposal](#confirming-a-proposal) on this install. Any other value, or leaving it out, is off. Unlike the others, it is read whether or not the key comes from the environment, and no card or setting turns it on. Takes effect at the next restart. See [Turning confirming on](#turning-confirming-on). |

**The environment comes before anything saved on the card.** While `RUN_READINGS_API_KEY` is set, `RUN_READINGS_ENABLED=false` (or leaving it out) switches readings off whatever was saved earlier. This is on purpose: switching off must always work.

If a key was saved on the card before the variables were set, it stays on file, unused. The card then offers **Remove the key saved here**. Remove it, or it comes back into use when the variables are removed.

:::caution[Server installs]
On a server install made with `deploy-server.sh` or `achilles-installer`, `backend/.env` is rewritten on every run of the script, and the script does not write the `RUN_READINGS_*` variables. A variable added to `backend/.env` by hand is lost at the next upgrade. Use the Settings card there.
:::

## Installs with several organizations

The key and the switch are shared by every organization of the deployment: one key pays for every organization's readings, and the daily limit is one for all of them.

With `REQUIRE_ORG_ISOLATION=true`, the card is read-only for every organization account, so one organization's administrator cannot change what runs for all. Configure readings with the environment variables there.

What stays per organization: the preview shows only your organization's newest run, the **Last 24 hours** counts are your organization's, a reading is shown only to users who can open that run, and the Proposals tab lists only your organization's runs. The switch that shows proposals is shared, like the others.

## What is stored, and for how long

Readings are stored in the console's own database (SQLite), beside the tasks. Each reading keeps the model's answer, the evidence exactly as it was sent, and the table of real names, so that a person can later see what the model saw.

- Readings are deleted **90 days** after they were made, whether readings are on or off.
- A reviewer's judgment of a proposal is kept after the reading is deleted: who judged, when, right or wrong, the note, and what the proposal and its check were. The evidence is not kept with it.
- Removing the key or switching readings off deletes nothing.
- Nothing about a reading is written to Elasticsearch, to a task or to a result.

What the provider keeps of a request is governed by the terms of your Claude API account, not by ProjectAchilles.

## Reviewing proposals

Besides the explanation, a reading can hold a **proposal**: the model's suggestion that the run deserves a different verdict than the rules gave. For example, that a stage the test reported as "did not complete" was in fact stopped by the EDR, with the alert that shows it.

**Nothing acts on a proposal until a person confirms it.** The verdict by rule, every result and the Defense Score stay as they are, whatever a reading proposes and whatever a reviewer judges it. Only a confirmation, a separate step with a written reason, changes a run's verdict; see [Confirming a proposal](#confirming-a-proposal). Each proposal is checked by the console when it is stored ([the check](#the-check)), and the result is kept beside it.

Proposals are shown in one place, and only when you switch it on: tick **Show proposals to reviewers** on the Run readings card and save. Administrators and operators then have a **Proposals** tab in Analytics. The tab's badge counts the proposals nobody has judged yet.

### The list

The tab lists each run's **latest** reading, when it proposes a change. A run that was read again on newer evidence is listed with its newest reading only; if that one proposes nothing, the run leaves the list. A later request that failed or was refused is not a reading and replaces nothing.

| Column | What it shows |
|--------|---------------|
| **Test**, **Host** | The run. Click the test to open the proposal. |
| **Verdict by rule** | What the rules gave the run when it was read. |
| **The reading proposes** | The proposal in a sentence, for example *A security control stopped stage 2*. |
| **The console's check** | Whether the proposal passed the check, and the change it would mean (*Detected to Prevented*), or why it did not pass. |
| **Read** | When the reading was made. |
| **Judgment** | *Waiting*, or *Right* / *Wrong* with who judged it. |

Two filters narrow the list: **Waiting / Judged / All**, and **Any check result / Passed the check / Did not pass**. The list opens on what waits.

### One proposal

Opening a proposal shows what you need to judge it:

- the verdict by rule with its reason, and the proposal;
- what the console's check made of it;
- the model's reason for the proposal and its explanation of the run;
- each stage's exit code, as the test reported it;
- **every evidence item the model was sent**, with real names put back. The items the proposal cites are open and marked. After each EDR alert the console writes *inside the run* or *outside the run*, and *Achilles' own action* when the action on the alert was Achilles' automatic mitigation.

The check reads structure: exit codes, times and which items are cited. It cannot tell whether an alert inside the run is **about** the run. That is the question you are answering. Typical things to look at: whether the alert names a process or file of this test, and whether the EDR blocked or only reported (an indicator set to audit raises the same alert as one set to block).

### Recording a judgment

Choose **The proposal is right** or **The proposal is wrong**, with an optional note saying what decided it. The judgment is stored with your name and the time, and the proposal moves from *Waiting* to *Judged*. A second judgment on the same proposal replaces the first, whoever made it: the earlier note and name are not kept.

Above the list the tab counts what waits and what was judged, and counts apart the proposals that **passed the check toward more protection** (a run that would read better than the rules say). Those are the ones where a wrong proposal matters most, so that count is the one to watch before trusting proposals with anything.

Things to know:

- **A judgment changes no verdict and no score.** It is a record of what a person made of the proposal.
- Recording one needs a signed-in session. An API key or a CLI token can read the queue but cannot judge, and neither can a break-glass session. A `read`-scope API key can read the queue, with the evidence.
- A reading the run has a later one for can no longer be judged: judge the later one.
- The counts of judged proposals are all time. They can be higher than the *Judged* list, which shows only readings that are still their run's latest and not yet deleted.
- Administrators and operators can read the queue and judge. Analysts and explorers do not see the tab.
- Switching the review off hides the tab and keeps every judgment.

### The report script

The same proposals can be read without the console, by the people who run the install. Run the report inside the backend container:

```bash
docker compose exec backend node dist/scripts/readingsReport.js --days 30
```

On a server install, add the compose file: `docker compose -f docker-compose.server.yml exec backend node dist/scripts/readingsReport.js --days 30`.

| Option | What it does |
|--------|--------------|
| `--days <n>` | Readings of the last `n` days, 1 to 90. Default 30. |
| `--all` | Also list the readings that propose nothing. |
| `--json` | Print the report as JSON instead of text. |

The script only reads. It changes nothing and runs no database migration.

:::caution[The report prints real names]
The report shows real host names and user names. It is for the people who run the install. Do not paste it into a ticket or a chat that others can read.
:::

One entry looks like this:

```
#412  2026-12-19T14:02:11.000Z  Tunnel and exfiltration chain on WS-014
  task 7c1e…  model claude-opus-5-5
  verdict by rule: detected
  proposal: stopped_by_control, stage 2
  check: passes the check: detected -> prevented if a person confirmed it
  reason: The EDR blocked the outbound connection of stage 2 and the stage exited without completing.
    E5 stage: Stage 2 (T1572): tunnel to the relay
    E7 alert: EDR alert: Connection to a custom network indicator blocked (inside the run)
  what happened: Stage 1 ran. Stage 2 opened its tunnel and was cut off [E5, E7] …
```

The proposal kinds:

| Kind | The model suggests |
|------|--------------------|
| `stopped_by_control` | A stage (or the whole run) that did not complete was stopped by a security control. |
| `alert_detected` | A run the rules read as Unprotected was detected: an EDR alert inside the run is about it. |
| `weaker` | The evidence does not support the credit the rules gave; the run should read lower. |

### The check

The `check:` line is the console's own answer, decided in code from the structure of the evidence: stage exit codes, the verdict, and whether each cited alert is inside the run. It never reads the test's output or the model's wording, so nothing a test prints can get a proposal through.

- **`passes the check: <from> -> <to> if a person confirmed it`**: the proposal is one the rules of the feature allow. It says what the run would read if someone confirmed it. Nothing has been changed.
- **`dropped by the check (<reason>)`**: the proposal is not allowed.

| Reason | Meaning |
|--------|---------|
| `no_record_in_window` | Toward more protection, with no EDR alert inside the run among the cited items (or only Achilles' own mitigation). |
| `stage_ran` | The stage ran to the end (exit 101). It was not stopped. |
| `no_such_stage` | The stage was skipped, or the run has no such stage. |
| `no_evidence` | Nothing was cited. |
| `unknown_evidence` | The proposal cites an item that was not in the evidence sent. |
| `not_allowed` | The change is not one the rules allow from this verdict. |
| `no_change` | Confirming it would change nothing. |

The check has limits you should keep in mind when reading. It can tell that an alert is inside the run. It cannot tell whether that alert is *about* the run: that is the model's judgment, and then yours. And a proposal can never make a run read **Protected**.

The report ends with totals: the readings made, refused and failed, the number of proposals and of runs with one, how many pass the check and how many of those are toward more protection (read those first), and the dropped ones by reason. A run read more than once is listed once per reading; an entry marked `(the run has a later reading)` was made on earlier evidence.

## Confirming a proposal \{#confirming-a-proposal}

:::note[What confirming needs]
Confirming is **off by default**. The deployment turns it on by setting `RUN_READINGS_CONFIRM=true` in the backend's environment and restarting; no card and no organization's administrator can. Then it needs the **Proposals** tab (tick **Show proposals to reviewers** on the Run readings card), an administrator or operator signed in to the console (an API key, a CLI token or a break-glass session cannot confirm), and a written reason of at least 10 characters. An install without `RUN_READINGS_CONFIRM=true` works exactly as before: no Confirm button, and every result, query and score as it was. Every confirmation can be [revoked](#revoking).
:::

### Turning confirming on \{#turning-confirming-on}

Confirming is switched on for one install at a time, by whoever runs its backend. Decide it with the people who own the install's results: a confirmation changes what a run reads as, and can change the Defense Score.

1. **Show proposals** first, if you have not: tick **Show proposals to reviewers** on the Run readings card and save (or `RUN_READINGS_REVIEW=true` where the card is read-only). Confirming happens on the Proposals tab.
2. **Set the variable** in the backend's environment and restart the backend, as your deployment does it:

   | Deployment | Command or place |
   |------------|------------------|
   | Fly.io | `flyctl secrets set RUN_READINGS_CONFIRM=true -a <backend app>`. Fly restarts the backend's machines. |
   | Render | The backend service's **Environment** page: add `RUN_READINGS_CONFIRM` with the value `true`, then save and deploy. |
   | Docker Compose | Add `RUN_READINGS_CONFIRM=true` to `backend/.env`, then `docker compose up -d backend`. A `docker compose restart` does not read the file again. |
   | Server install (`deploy-server.sh`, `achilles-installer`) | Add the line to `backend/.env`, then `docker compose -f docker-compose.server.yml up -d backend`. **It lasts only until the next run of the script** (an upgrade included), which rewrites `backend/.env`: add it again after each run. |

   The value must be exactly `true`. Any other value (`1`, `yes`, `TRUE`) leaves confirming off.
3. **Check it**: signed in as an administrator or operator, open **Analytics → Proposals** and a proposal that passed the check. Its detail now has a reason box and a **Confirm** button. Through the API, `GET /api/integrations/run-readings/proposals/summary` answers `"confirming": true`.

**To switch it off**, remove the variable (on Fly.io, `flyctl secrets unset RUN_READINGS_CONFIRM -a <backend app>`) and restart the same way. Every override then stops counting: verdicts and the Defense Score go back to the rules alone. The overrides stay on record, listed under **Overrides**, and can still be revoked. Setting the variable again makes the ones still in effect count again. With `MANUAL_VERDICT_OVERRIDES=true` set, the rules still read every override, these included.

A person can also change a run's verdict without a reading, on installs that switch that on: see [Changing a verdict by hand](../analytics/changing-a-verdict). It uses the same overrides, marks and revocation as a confirmation, and the overrides list shows both.

A judgment records what you made of a proposal and changes nothing. A **confirmation** is a separate step: a person agrees with a proposal that passed the check, and the run then reads as the proposed verdict. It is the only way a reading can change a verdict. It always takes a person, a signed-in session and a written reason.

### What can be confirmed

Only a proposal that passed [the check](#the-check), and only on the run's latest reading. There are three kinds:

| The reading proposes | Confirming changes the run to | What counts afterwards |
|----------------------|-------------------------------|------------------------|
| A security control stopped a stage | **Prevented** | That stage counts as stopped by a control. |
| An EDR alert is about this run | **Detected** | The run counts as detected. No single stage gets the credit. |
| The run deserves less than the rules gave | **Detected** (from Prevented), or **Unprotected** or no verdict | The EDR evidence the rules counted is set aside. See [Setting evidence aside](#setting-evidence-aside). |

Some things can never be confirmed:

- **Protected.** Protected comes from the test's own exit code, or from an EDR's block of the test before it ran. No confirmation produces it.
- **Anything against what the test itself reported.** A stage that ran to completion (exit 101) is never confirmed as stopped. A run that is Protected by its own exit code cannot be lowered, and a lowering never starts from Unprotected or from no verdict.

The console also refuses a confirmation, and says why, when:

- the run has a later reading, or was looked at again on newer evidence;
- the run's result is no longer the one the reading was made on (for example, the agent reported late);
- the run already has an override that was not revoked, also one that is no longer in effect. Revoke that one first;
- the run has no result in the analytics store, or the store cannot be reached;
- the rules no longer give the run the verdict the proposal starts from, or would not give it the proposed verdict with the confirmation (for example, a lowering "to Unprotected" on a run whose exit codes give no verdict);
- for a lowering: an EDR has reported something on the run that was not there when the reading was made. See [Setting evidence aside](#setting-evidence-aside).

The page tells you most of these before you write anything: where it cannot offer the confirmation, it says why. The final decision is made when you press the button, on the run as it is at that moment.

### Confirming

1. Open the proposal on the **Proposals** tab.
2. Read what confirming would change. The page says it before the button, for example: *Confirming changes this run's verdict from Detected to Prevented, and the Defense Score can change with it.*
3. Write your reason (10 to 1,000 characters) and press the button, which names the result: **Confirm: the run reads as Prevented**.

The confirmation is stored as an **override**, with your name, the time and your reason. It keeps a copy of what you were shown: the evidence items the proposal cites, each stage's exit code, the model's reason and the rule's reason.

Who can confirm:

- Administrators and operators (permission `analytics:proposals:confirm`).
- Only from a signed-in session. An API key, a CLI token or a break-glass session cannot confirm or revoke.

### What changes, and what does not

Changes:

- **The run's verdict**, wherever a verdict is shown: the Executions list and the run detail in Analytics, the verdict line in the Tasks detail panel, a campaign run's cell, the coverage matrix and the execution report.
- One exception: an **alert confirmed as about a multi-stage run** changes the run's verdict and the score, and no single stage. The execution report shows stages, so there it appears only in the count.
- **The Defense Score** and the views built on it can change, because the run now counts as the confirmed verdict.

Does not change:

- **The Tasks page's own words.** They say what the test reported (its exit codes), as before.
- **The EDR's own records.** No alert is changed in the EDR. The EDR tabs' statistics and the regulator export keep reading what the EDRs reported, so they can differ from the console's verdict for a confirmed run.
- **The next reading.** A confirmation is never given to the model as evidence.

### How a confirmed result is marked

A verdict that rests on a confirmation says so wherever it is worded:

| Where | What you see |
|-------|--------------|
| Executions list, run detail, stage detail | **confirmed by a person** after the outcome. The CSV export's Result cell carries the same words. |
| Tasks detail panel, Analytics run detail, campaign cell detail | The verdict line and the reason say a person confirmed it, and under the verdict who did, when and why, with **Revoke**. |
| Defense Score tile | In Analytics, a row **Confirmed by a person** with the number of runs. On the Dashboard, *· 3 confirmed by a person* in the tile's caption. Hovering either explains it: *3 runs in this period read as they do because a person confirmed them*. |
| Coverage matrix | A dot in the corner of the cell, explained in the legend. |
| Campaign run page | A `†` after the state, on screen and in print, with a line under the totals. |
| Execution report | The stages a confirmation changed are named in words under the run (*S3 confirmed by a person*), and the summary and Method pages carry the count. |
| Finished email | Where it compares with an earlier result that a confirmation decided, it says *confirmed by a person*. |

Things to know about the marks:

- A mark is shown only where the confirmation makes the difference. A run that an EDR's own evidence already puts in the same state is not marked.
- Some places carry no mark: the bar the coverage matrix draws in place of cells (above 150 hosts, or when the page is narrow), and the small dots of a cell's earlier results.
- **Totals, rates and breakdowns include confirmed results without marking each one.** The count on the score tile and in the report is what tells you how many there are. It counts the runs of the period and filters you are looking at. A run that has a later result on the same host is in the period and may not be in a latest-result score.

### Setting evidence aside \{#setting-evidence-aside}

A confirmation that takes protection away adds no evidence and removes none. It **sets aside** the EDR evidence the rules counted on that run:

- **Prevented to Detected**: the action an EDR recorded is set aside. The alert still counts, the action does not.
- **To Unprotected or no verdict**: the EDR alerts matched to the run are set aside. None of them counts as evidence of the run.

It covers what the EDRs had reported when the reading was made, and nothing later:

- When an EDR later reports something of a new kind on the run (a first alert from another EDR, a first action, an alert naming another stage), the override **stops being in effect** at the next check. Checks run about every half hour in the 4 days after the confirmation, and every 6 hours after that.
- A further alert of a kind already reported is not noticed.
- A reading that holds no record of what the EDRs had reported cannot be used to take protection away, and the page says so. That is the case for a reading made before this was recorded and for a run with more than 24 stages.
- A lowering is also refused when an EDR has reported something on the run since the reading was made.
- In both cases only a later reading of the run can be confirmed, and one is made only when the run's evidence changes while the run is still being read (72 hours, 5 readings). After that the refusal stays.

**Nothing tells the EDR.** The alerts that are set aside stay matched to the test on the alert side. If auto-resolve closed them as security testing, they stay closed, and one that is still open is closed by the next auto-resolve pass all the same, if its own file names or paths contain the test's UUID. When you confirm that an alert is not about the run, look at that alert in the EDR yourself.

### Where an override stands

Each override shows one of these:

| Shown | Meaning |
|-------|---------|
| **In effect** | Written on the run's results. The verdict and the score read it. |
| **Confirmed, not yet written on the run's results** | On record. The write failed or has not run yet, and is repeated automatically within minutes. |
| **Not in effect: the run's result, or the EDR evidence on it, changed after it was confirmed** | The override stays on record and counts for nothing. Revoke it, and confirm a later reading if one proposes the same. |
| **Revoked, still being taken off the run's results** | Revoked. The removal is repeated automatically. |
| **Revoked** | Revoked and removed. |

### Revoking

Open the override in the **Overrides** list on the Proposals tab (or under the run's verdict), write a reason (10 to 1,000 characters), and press **Revoke the override**. The run reads as the rules give it again, and the score can change with it. The record stays, with both names and both reasons. The same run can be confirmed again later.

Revoking needs the same permission and a signed-in session. It works whatever is switched off: the list of overrides stays available when proposals are hidden, so an override can always be found and revoked.

### What is kept

- **Overrides are never deleted.** A reading is deleted after 90 days; the override keeps its own copy of the cited evidence, with real host and user names. Everyone who can read the Proposals tab can read it, and so can a `read`-scope API key, also when proposals are hidden.
- People are shown by name, or by email address when no name is known. When neither could be looked up, the console says *a person*.
- **Use one console per analytics store.** A console removes any confirmation on the results that it has no record of. Two consoles writing to the same Elasticsearch would remove each other's.

## Troubleshooting

### No Reading card

A run's detail shows no card when:

- Readings are off, or the run finished before they were switched on.
- The run is a cyber-hygiene bundle.
- The run finished less than about 15 minutes ago. Leave the detail open: the card appears by itself once a reading is on its way.
- The daily limit is reached. The card's **Last 24 hours** section shows the count and the limit.
- The reading request failed. A failed request is never shown; the console tries again (3 attempts on the same evidence). The card on the Settings page shows the last error.
- You do not have permission to read tasks and Analytics.
- The result in Analytics did not come from a task of this console (for example, seeded demo data).

### The Settings card shows an error

| Message | What to do |
|---------|------------|
| `The provider refused the API key` | The key was revoked or is wrong. Save a working key. Readings stop until then. |
| `The provider has no model named …` | The model name is not one the provider has. Check **Model**. |
| `the provider could not be reached` / `the request timed out` | A network problem between the backend and the provider. The console tries again by itself. |
| `the provider answered 429` | The provider is limiting requests for this key. The console tries again by itself. |
| `Run readings are set through environment variables …` | The card is read-only while `RUN_READINGS_API_KEY` is set. Change the variables. |

Error messages are short fixed texts on purpose. The provider's own error text can repeat parts of the request, so it is never stored, logged or shown.

### The preview says it cannot show a run

- **No finished attack-test run yet.** Run a test, then look again.
- **The newest finished run is not one a reading weighs.**
- **The evidence of the newest run could not be read from Elasticsearch.** Try again in a moment. While the evidence store does not answer, no run is read either: nothing is read on partial evidence.

## Related

- [Exit Codes and Outcomes](../analytics/exit-codes-and-outcomes): how the verdict is decided.
- [Run Readings API](../../api-reference/run-readings): the settings, status, preview and reading endpoints.
- [Environment Variables](../../deployment/environment-variables#run-readings).
