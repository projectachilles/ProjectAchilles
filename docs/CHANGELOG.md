# Changelog

All notable changes to ProjectAchilles will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This project uses two version streams:
- **Platform** (frontend, backend, backend-serverless): tagged as `vX.Y.Z`
- **Agent** (Go binary): tagged as `agent-vX.Y.Z`

## [Unreleased]

### Added
- **Sign-in through your organization's own identity provider (OIDC).** A server install (the Server Installer; other one-origin installs by hand) can now sign people in through an OpenID Connect provider, such as Microsoft Entra ID or Keycloak, instead of Clerk. Active Directory works through Keycloak's LDAP user federation in front of AD (documented, not yet tested against AD); AD FS is not supported today. Set `AUTH_MODE=oidc` and the `OIDC_*` settings; Clerk stays the default, and the only option on Vercel. The provider's MFA and policies apply at sign-in, and each person's role comes from a claim in the ID token (`roles` by default), mapped to the four console roles by `OIDC_ROLE_MAP`; a person with no mapped value gets no access. The console keeps each session on the server, behind one HttpOnly cookie, and checks each signed-in person with the provider again every `OIDC_REVALIDATE_MINUTES` (default 60), so a person disabled at the provider loses the console and the CLI within that interval (with a refresh token, which the default `offline_access` scope asks for). The server installer's wizard asks how people sign in on a new install, and `achilles-installer auth show` and `auth set` show and change the settings, rotate the client secret, and switch an existing install between Clerk and OIDC (`--mode`, after a report of which organizations hold its data). An administrator can **Sign out everywhere** a person from **Settings → Users**. When the provider is down or every administrator is locked out, `achilles-installer break-glass` prints a one-time link to a 60-minute administrator session that cannot manage users, API keys or CLI sign-ins, and `break-glass --end` ends it. The `achilles` CLI works in OIDC mode. The console and its API must be on one origin, as the server installer sets them up. Guides: [OIDC Sign-in](https://docs.projectachilles.io/docs/deployment/oidc-sign-in), with pages for Entra ID, Keycloak and Active Directory.

### Changed
- **A connected service that refuses the console's credentials no longer looks like your own sign-in failing.** An API route now answers `502` instead of `401` or `403` when a connected service (Elasticsearch, an EDR integration, or the identity service when inviting a user) refuses the console's request, with the service's message after a fixed sentence. A rejected Elasticsearch API key used to make every Analytics route answer `401`, which the CLI or a script read as its own sign-in failing. The console's own `401` and `403` answers are unchanged.

### Fixed
- **Agents can be enrolled, updated and uninstalled from the console when your users belong to an organization.** On an install that uses Clerk Organizations, the Agents page could not list or create enrollment tokens ("No tokens found", or the token was refused), and "Update agent" and uninstall were refused without a message, because the console asked for the organization "default" instead of the user's own. The console now leaves the organization to the server, which uses the signed-in user's organization. An API call that names an organization is checked as before. Enrollment and update failures now show the server's message.
- **A CLI sign-in now lasts the 7 days the approval page states.** `achilles login` ended after about two hours, because the CLI did not keep the new refresh token the server handed it and the refresh token itself lived one hour. A sign-in now lasts 7 days from approval. The access token is renewed about every hour while the CLI is used, and at each renewal the server checks that the user may still sign in and uses their current role. Two renewals of the same sign-in at once can no longer both succeed. `achilles logout` now also ends the sign-in on the server (with an updated CLI); an access token already issued stays valid until it expires, at most an hour. To get the longer sign-in, update the CLI; an older CLI build keeps working as before and ends after about two hours.
- Server installs: rate limits that are counted per client address were counted for all clients together, because the backend saw the reverse proxy's address.
- **Agent: a Windows endpoint that lost power while the agent was saving its state no longer leaves the agent unable to start.** The agent's state file (`tasks\state.json` in the work folder) could be left full of NUL bytes by a hard shutdown. The agent then exited at every start before it reported to Windows, so the service failed with error 1053 and nothing reached the agent log; seen on a fleet of laptops whose agents had been offline for weeks. The agent now saves the file atomically, and at start-up moves an unreadable state file aside (`state.json.corrupt-<time>`) and starts with empty state, with a warning in the agent log. The file holds only heartbeat and task bookkeeping, so the agent keeps its enrollment. Start-up errors are now written to the agent log as well, and `--status` no longer changes any file. An affected endpoint recovers once it runs the new agent; until then, rename `state.json` and start the service.

## [2.12.0] - 2026-11-27

**See Where You Are Exposed, at a Glance.** **Analytics → All Executions** opens on a matrix of the latest result of every test on every host, and can be turned to one row per host. All Executions and the Tasks page each get an activity strip that shows when runs happened, and a click narrows the page to that hour, day or week. A new Dashboard card says why the Defense Score moved. Every result records which version of the test produced it, and the Test Library says which tests have a newer version published. The agent can be deployed with Intune or another management tool. Microsoft Defender evidence now counts only for the run it came from. And a security round: 14 fixes, listed under Security. No agent release: agent 0.7.6 is current. Read the upgrade notes: the first start runs one-time jobs, and Defender labels can change once. Blog post: [Achilles 2.12: See Where You Are Exposed, at a Glance](https://blog.projectachilles.io/posts/2026-11-27-achilles-2-12-see-where-you-are-exposed). User guides: [Execution Table](https://docs.projectachilles.io/docs/user-guide/analytics/execution-table), [Defense Score](https://docs.projectachilles.io/docs/user-guide/analytics/defense-score), [Task Execution](https://docs.projectachilles.io/docs/user-guide/agent-management/task-execution), [Test Versions](https://docs.projectachilles.io/docs/user-guide/test-browser/test-versions).

### Upgrade notes
- **No agent release.** Agent 0.7.6 (released Nov 24) is current. If an install has not registered it yet, use **Build from source** with version `0.7.6` (after `git pull` on Docker and server installs) or upload the release binary.
- **The first start takes longer on a large install.** It runs one-time jobs, each logged: an index on the task table's creation time; the test id of every task in its own column (a few seconds on a very large task table); attaching past tasks to the scheduled run that created them (`[Schedule-Run-Backfill]`); filling in the run start of results of the last 90 days (`[Run-Start-Backfill]`, at most 120 seconds per start, continued at the next one); and a full Defender alert re-sync of the 90-day look-back, followed by a re-check of stored results.
- **Defender labels, and past Defense Scores that include them, can change once.** The re-check removes a Defender detection or prevention that only another run's evidence supported, and results that exited 101 lose their prevention flags for every EDR. A run Defender stopped without adding anything to its alert now reads as not detected. On installs deployed from `main` after 2.11.0, results an earlier build re-checked (marked `run_evidence` or `run_activity`) are checked once more; builds from Nov 25 to Nov 27 2026 kept an earlier run's flags on a stage that did not finish, and those are removed now.
- **Tests built before 2.12 read Unknown build**, and their results say **version unknown**, until they are built once more: filter the Test Library by **Unknown build**, click **Select**, **Select all**, then **Build N**. Results recorded before the upgrade say **not recorded** and are not back-filled.
- **Rolling back to 2.11 needs one database change.** An earlier release does not start on a database with the new `schedule_run` column: run `DROP INDEX idx_tasks_schedule_run; ALTER TABLE tasks DROP COLUMN schedule_run;` on `agents.db` first.
- **Scripts that poll the activity or score routes have a per-user budget**: 20 requests a minute for `GET /api/agent/admin/tasks/activity`, 30 for `GET /api/analytics/executions/activity`, `GET /api/analytics/score-movement` and `GET /api/agent/admin/tasks/test-recency`. Task, schedule and campaign requests must send a test UUID as `test_uuid` and a plain file name as `binary_name` (else `400`).
- **A signing certificate made with Generate Certificate before 2.12** is marked as a certificate authority, and Windows reads its signatures as `UnknownError` even where it is trusted. Binaries signed with it stay signed. To get `Valid`, generate a new certificate, distribute and activate it, and rebuild (see the endpoint prerequisites guide).
- **The Intune steps of `Install-AchillesAgent.ps1` have not been run on a tenant yet.** The script was run as SYSTEM on Windows 11; the guide says which parts are untested.
- **`backend-serverless` (Vercel)** gets the build-folder name rule, the test id and binary name validation, the typed release-notes guard and the clean-up of prevention flags on completed stages (Defender and CrowdStrike). The matrix, the activity strips, the score movement card, test versions and the About dialog are backend-only.

### Added
- **Tasks: an activity strip that shows when tasks were created.** Under the filter bar, one bar per day of the last 30 days, in your browser's time zone, coloured as the run timeline colours its marks. A click lists that day's tasks; the strip keeps the 30 days. It follows the type pills and the search box. New endpoint `GET /api/agent/admin/tasks/activity`, and `from`/`to` on `GET /api/agent/admin/tasks/grouped` (capability `activityStrip`; not on `backend-serverless`).
- **All Executions: an activity strip that shows when the runs happened.** Above the matrix and the list, one bar per hour, day or week of the date range (by its length, in your browser's time zone), as tall as its runs are many and coloured by outcome. A click on a bar narrows the matrix, the list, and Export CSV and JSON to that stretch of time; the strip keeps the whole range, so the next day is one click away. A quiet range gets a line naming the days that had runs instead of a mostly blank row of bars. The counts are the Dashboard cadence card's, by the same rules. New endpoint `GET /api/analytics/executions/activity` (capability `activityStrip`; not on `backend-serverless`).
- **Dashboard: a "What moved the score" card, and the endpoint behind it.** The Defense Score can rise with nothing fixed: new tests that pass dilute the failures, old failures leave the window without being re-run, and risk acceptances remove failing pairs. The new card, under the trend row, sorts the failures of the selected range into **Fixed**, **Still failing**, **Not re-tested** and **Left the score untested**, shows how new tests did on their first run (**Stopped** or **Got through**), and says where the failures came from (open at the start, regressions, new tests, first time on an endpoint). Each number opens the list of tests and endpoints behind it (200 rows at most). One test on one endpoint is one item, so a failure fixed by blocking the test before it starts counts as fixed; the footer says how many failures the score still counts differently (**fixed by blocking the test before it started**, **counted twice**), so the card never differs from the score tile unexplained. The score, its trend and the other cards do not change. API: `GET /api/analytics/score-movement` (latest-basis, any-stage; `basis`, `scoringMode` and the outcome filters are ignored). The card loads on its own, so it does not delay the rest of the Dashboard. Not available on `backend-serverless` (`scoreMovement: false` in `/api/capabilities`). User guide: **Defense Score → What moved the score**.
- **API: the latest result of every test on every host, in one request.** `GET /api/analytics/coverage-matrix` returns one cell per test and host: protected, detected, unprotected, no verdict, or risk accepted. It is built from the same latest-result pairs as the Defense Score, by the same code: a multi-stage attack is one cell per host, a pair whose newest run has no verdict keeps its older conclusive result, and a cyber-hygiene bundle is one row whose cells say how many of its controls are compliant ("31 of 48"). Attack cells also list up to six earlier results, one per day. `rows=tests` gives the host list once and each test's counts and cells; `rows=hosts` gives one page of hosts, most exposed first, and with `test` and `state` the hosts of one state of one test. Scope filters apply; `basis`, `scoringMode` and the outcome filters are ignored. Above 150 hosts the cells and the host list are left out of `rows=tests` and the counts stay complete; at most 500 tests are listed. One test on one host is always one cell: where a multi-stage test also has a result with no stages on that host, the score counts two pairs and the matrix shows the latest. `GET /api/analytics/executions/paginated` also takes `testUuid`, an exact test or bundle id (the `tests` filter matches names), to list the runs of one pair. The matrix view of **Analytics → All Executions** is built on it (under Changed). Not available on `backend-serverless` (`coverageMatrix: false` in `/api/capabilities`).
- **About dialog: which release an install runs, its release notes, and the official agent version.** An **about** button at the bottom of the sidebar opens it for every signed-in user. It shows the platform version with its release notes, and says **Official release** only with evidence: the checkout is exactly on the release tag (server and appliance installs, no network needed) or GitHub confirms the running commit is the tag. A build made after the tag reads "2.11.0 + 4 commits, not an official release", and with no evidence the dialog makes no claim. The agent block shows the official agent version and, for users who can see agents, what is registered on the install and what the fleet runs. Once a day the backend asks GitHub for the newest platform and agent releases (two anonymous requests to `api.github.com`; nothing about the install is sent, no token is used, and no page waits on it). When something newer exists the dialog shows it with its notes, and users who can open Settings see a dot on the button until they open About. `RELEASE_CHECK=off` disables the check; without internet access the dialog shows what shipped with the install. `GET /api/health` also reports `tag`. Not available on `backend-serverless`.
- **The console warns before you install an agent or create a task that can't work.** An install command downloads the agent from your own server, and the console used to show the command for every platform whether or not an agent binary was registered for it; the command then failed at the download, on Windows after `C:\F0` had already been created and locked. The **Enroll agent** dialog now says **No agent binary on this server** when no platform has one (you can still generate a token and build afterwards), each platform tab shows the agent version it would install or **no binary**, and a platform without one shows the reason and a link to **Settings → Agent** in place of a command. A version whose file is gone from the server is reported as that. The **Create Task** dialog, which showed an empty agent list when no agent was enrolled, now lists what is missing: agent binary, enrolled endpoint, built test. The check is the same lookup the download uses (`GET /api/agent/admin/versions/readiness`), so the two can't disagree. `/settings?tab=agent` opens the Agent tab. Not available on `backend-serverless`, where nothing changes.
- **Deploy the agent with Intune or another management tool.** The **Enroll agent** dialog has a new **Management tool** tab for the token you just created. It offers `Install-AchillesAgent.ps1`, an unattended Windows script for an Intune platform script or Win32 app, a Group Policy startup script or Configuration Manager, with the Intune settings, a detection rule and the uninstall command next to it. The script installs the standard registered agent (nothing is built per enrollment), leaves an agent that is already installed untouched, so a tool may run it again without spending a token use, refuses to run unelevated and says which Intune setting to change, and, when the registered agent is signed, only runs a download whose signature is intact and made with exactly the certificate the server signed the agent with (pinned by its SHA-256 fingerprint; the endpoint does not have to trust the certificate for this; it does not tell the agent from another binary signed with the same certificate, so use an HTTPS server address). The script is generated in the browser and contains the token, so treat the file as a secret and revoke the token after the rollout. For the pin, the server now records the fingerprint of the certificate each signed Windows agent carries (`signer_fingerprint` in `GET /api/agent/admin/versions`, filled in for existing versions the first time the list is read). New guide: **Deploying with Intune**. The script was run as SYSTEM on Windows 11; its Intune steps have not been run on a tenant yet and the guide says so.
- **The sidebar shows who is signed in.** A row above **log out** shows your name and your role (Administrator, Operator, Analyst, Explorer, or "No role (read-only)" for an account without one) on every page and in the mobile menu. Hovering shows your email. The row opens your account page, which now keeps the sidebar; before, nothing in the console linked to it and it had no way back.
- **The Test Library shows which version of each test you have, and whether a newer one is published.** Every test now carries one status under its name: **Up to date**, **Update available** (the library repository has something newer: Sync), **Rebuild needed** (the source you synced is newer than the binary you built: Build & Sign), **Not built**, **Uploaded**, **Unknown build** (its version was not recorded, or it was built from source that was changed locally: rebuild to record it) or **Built, not checked**. A status filter and a line above the list ("3 tests have a newer published version", "5 tests need a rebuild") show what needs attention, and the test page has a **Version** card with the published, synced and built commits and, for GitHub repositories, a link to the changes. Documentation and detection-rule changes show as an update but never ask for a rebuild; a change to the shared libraries or to an embedded file does. Each build now records the library commit and a fingerprint of what went into the binary, and a build no longer leaves a test's `go.mod` or `go.sum` modified in the synced library. To know what is published, the backend fetches the configured test repository two minutes after start, every 6 hours, after each Sync and when you click **Check now**. It contacts only that repository, the same way Sync does, and never changes the synced files. `TESTS_UPDATE_CHECK=off` turns off the timed check (Check now still works). Custom tests, and all tests when git sync is off, are compared by content and have no published side. When git can't read the synced library, the page says **The test library could not be read** instead of showing every test as Unknown build with no reason. From the moment a rebuild starts replacing the binary, also one that was uploaded or built before versions were recorded, and after a build that stopped part-way, its status is **Unknown build** until a build completes; a failed compile that left the binary untouched puts the previous record back. Results carry the version too (next entry). Not available on `backend-serverless`.
- **Every result records which version of the test produced it.** When a test task is created, the console copies the version of the built binary into it (library commit, source date, build date and the build fingerprint), and every result document of that run carries it: a standalone test, each stage or control of a bundle, and the result written when an EDR killed the agent. On **Analytics → Executions** each run shows the short commit and one of: **current** (built from the source you have synced now), **older** (the synced source has changed since that binary was built: open the test and rebuild), **version unknown** (an uploaded binary, a build with no recorded version or from locally changed source, a task created while a rebuild was replacing the binary, or a test that is no longer in the library) or **not recorded**. A result built from the library commit that is synced now reads **current**. The run's detail has a **Test version** block with the commit, the source date and the build date; a **Version** filter, kept in the page address, narrows the list to one state; and the CSV export ends with two new columns, `version` and `version_state`. The version comes from the server's own build record, and only when the SHA-256 of the binary being sent equals the one recorded for that build. Nothing an endpoint reports can set it, and no agent update is needed. After upgrading: results recorded before the upgrade, and results of tasks created before it (a Retry of an older task included), say **not recorded** and are not back-filled. A test built before this release has no recorded version, so its results say **version unknown** until you **Build & Sign** it once. "Current" and "older" compare with what is synced when you look, so a Sync can turn earlier results into "older". No score or verdict changes, and the SB export is unchanged. API: rows of `GET /api/analytics/executions` and `/executions/paginated` gain `test_version` and `version_state`, and `/executions/paginated` takes `versionState=current|older|unknown|not_recorded` (400 `Invalid versionState`; 503 when versions can't be evaluated). Existing result indices get the new fields added to their mapping on the first write; if the Elasticsearch key may not change mappings, results are still stored and a warning is logged at most once every 10 minutes. Not available on `backend-serverless`.
- **Campaign evidence and the execution report show which test version ran.** On a campaign run page, each test name carries the short commit and its state (**current**, **older**, **version unknown** or **not recorded**), or **mixed versions** when the hosts ran different versions (hover it for each version and its number of hosts). When states were compared, the line with the **As of** time says they compare with the synced test library as of that time, and the printed page carries the same line. The run CSV ends with two new columns, `version` (the short commit) and `version_state`, so files read by position still parse. In the PDF report, the execution log gives the short commit and its state under each run's completion time (every compared run is labelled, **current** included), and the Method page says what each state means and that the comparison is with the library synced when the report was generated; if the console can't read its library within 5 seconds, the commits print without a state and the Method page says the versions could not be compared. A printed campaign page, a CSV or a report shows the states as of the time it was made; the commit is the lasting fact. API: cells of `GET /api/campaigns/runs/:runId` gain `version` (`commit`, `fingerprint` and `state`; `state` is left out when the library could not be read, except `not_recorded`, which is always set). New user guide page: **Test Versions**. Not available on `backend-serverless`.
- **Build several tests at once from the Test Library.** After an upgrade every test you had already built reads **Unknown build** until it is built once more, and that took one visit per test. Now filter the list (for example by **Unknown build**), click **Select**, then **Select all (N)**, which selects the tests the list shows after search, filters and version status, and **Build N**. The console builds and signs them one at a time, each the same build as **Build & Sign** on the test's page, and shows the test it is on, a progress bar and how many built, failed and were skipped; at the end **Details** lists each failed or skipped test with the reason and a link to it. Tests with an uploaded binary are left as they are, and a test that needs a file uploaded first is skipped, not attempted; neither stops the run. **Stop** lets the build in progress finish and starts no other. The run lives in the browser tab, not on the server: it keeps going while the console stays open in that tab, on other pages too, and ends when the tab is closed or reloaded (the browser asks first) or when you sign out. To finish an interrupted run, select what is left (the **Unknown build** filter shows it) and build again. A short server outage between builds is waited out; if the server stays unreachable the run stops and says so. On a backend started with `CLUSTER_WORKERS` set to 2 or more, builds can overlap and a test can be reported failed while its build is still running, so run it on a single-process backend (the default). Needs the permission to build tests and a backend that builds them (not `backend-serverless`).

### Changed
- **The matrix of All Executions can be turned to one row per host, and Export is above it.** A **Rows** switch next to **View** turns the matrix: one row per host, most exposed first, with one mark per test and "caught on x of y tests" under each hostname. Hosts come 25 at a time with **Show more**, and a click on a mark opens the same runs and panel as before. It is also how to read individual results on a fleet large enough for rows of tests to become bars. **Export** (CSV, JSON, the PDF report, SB Export) and **Archive by date** are now above the matrix as well as the list. Export follows the filters. Archive by date does not, and never did: it archives every execution before the date, and its dialog now says so; a failed archive by date keeps the dialog open. Three things behave better: after **Show more** on a pair's runs, accepting a risk no longer drops the older runs from the list; an archive that fails leaves the run's panel open (it closed as if the run were gone); and switching to another Analytics tab no longer keeps the open pair in the address, which reopened it on the way back.
- **All Executions opens on a matrix of the latest results.** The tab was a list that repeated each test's name on every run, with the things that differ (host, verdict) in small text. It now opens on a matrix: one row per test with its name written once, and one mark per host showing the latest result there: ✓ protected, ▲ detected, ✕ unprotected, ? no verdict, ⊘ risk accepted, or an empty dashed mark where the test never ran. Hosts keep the same order in every row, most exposed first, so a weak host shows as a column. The states are the Defense Score's own latest results. A cyber-hygiene bundle is one row whose marks are gauges filled to the share of compliant controls ("31/48"). With few hosts each mark is a tile with the result's age and a dot per earlier result; with more they shrink to small tiles, then squares, and above 150 hosts (or when they no longer fit) each test is one bar with the hosts counted per state, where a click on a count lists those hosts. Click a mark to see that test's runs on that host under the row, and the run the mark shows opens in a panel on the right with the same run detail as before (attack chain, stages, EDR evidence, Accept risk, Archive); the arrow keys move between runs and `Esc` closes it. The matrix is one stop for the Tab key, with the arrow keys moving along a test's hosts and between tests; above squares and small tiles a line writes out the mark under the pointer or the focus. A bundle drawn as a bar has **Show hosts**. The **View** switch brings back the list, which is unchanged and keeps export, sorting, bulk actions and Archive by date; your choice is remembered in the browser. Links to one run (`?expanded=`) and the Outcome breakdown card still open the list. Outcome filters narrow the list only, and the matrix says so. While the matrix is shown the list's runs are not downloaded. The matrix view has been checked with made-up data at 5, 30, 60 and 400 hosts, and on a live install. Not on `backend-serverless`, which keeps the list alone.
- **The Tasks list loads about a tenth of the data.** Each page carried every task whole: its output, the test's metadata and, for a cyber-hygiene bundle, the full detail of every control (50 to 150 per run), none of which the list draws. Measured on two installs, the first 200 runs weighed 26.4 MB and 13.0 MB, and one page of 25 runs (887 tasks) was 12.8 MB. The page now asks for light tasks (2.6 MB and 1.8 MB for the same runs; that page is 1.1 MB) and fetches the whole task only for the one whose detail you open, so the output boxes show **Loading output…** for a moment, and **The output could not be loaded** with **Try again** if the request fails. Verdicts, stage marks and the "N of M controls compliant" line are unchanged. API: `GET /api/agent/admin/tasks/grouped` takes `detail=summary` (400 `Invalid detail` for an unknown value). Without it the response is what it was, so scripts and the CLI are unaffected; `GET /api/agent/admin/tasks/:id` returns the whole task as before. `backend-serverless` ignores the parameter and keeps sending whole tasks, which the page handles.
- **A scheduled run is one entry on the Tasks list, with or without notices.** The entry above grouped tasks only by the notice that announced them, so where notices are off a schedule with a time per machine was still one entry per agent. Tasks now record the scheduled run that created them (`tasks.schedule_run`: the schedule and the local day of the slot), and the list groups by that first, then by notice, then by batch. A daily schedule is one entry per day, a late tail announced by a second notice stays in its run, and a retry of a scheduled run stays in it whoever starts it. **On upgrade, earlier tasks are attributed once:** a task with no notice and no campaign run joins a schedule's run when it matches a per-machine schedule on organization, creator, test and agent and was created between the schedule's creation and its last run; a test started by hand on one of those agents in that window is counted in the run too. The server logs `[Schedule-Run-Backfill] attributed=… ambiguous=… retries=…`. The column and the attribution are added in one transaction, so an upgrade interrupted halfway does both again at the next start; if the attribution itself fails, the server logs `[Schedule-Run-Backfill] skipped` and earlier runs stay as they were. **Rolling back:** an earlier release does not start on a database that has the new column (`table tasks_new has no column named schedule_run`); before rolling back, run `DROP INDEX idx_tasks_schedule_run; ALTER TABLE tasks DROP COLUMN schedule_run;` on `agents.db`. Not on `backend-serverless`.
- **An announced run is one entry on the Tasks list, however many batches it took.** A run with a randomized start per machine reaches its agents one by one, sometimes over hours, and each agent's task was listed as a run of its own: one test on 67 hosts was 67 entries with the same name, across three pages. Every task that one pre-execution notice announced for one test is now a single entry with the time of its first and last task, and the pager counts runs. Two tests under one notice stay two entries, and without notices nothing is grouped by guessing from names or times. `GET /api/agent/admin/tasks/grouped` pages by run and adds `run_id` and `batch_ids` to each group; `batch_id` is still there. One thing reads differently where notices are on: a retry you start by hand is announced by a notice of its own, so it is now a new entry at the top of the list, not a second mark inside the original run (automatic retries stay in their run). A page also holds every task of each of its runs, so a page of large runs is a heavier response than a page of single tasks was. Not on `backend-serverless`, which has no notices.
- **Command runs show their command.** Every command run was named "execute command". It is now named by its command text, and the detail of a command task shows the whole command with a copy button. The run's dot also matches its marks now: a run whose only task never ran has a grey dot, not an amber one.
- **The Tasks list shows one entry per run.** The list had one row per host and repeated the test name on every row, so a test sent to six hosts filled seven rows of the same text. Each run is now one entry with the name written once and a mark per task: a pill with the hostname for up to 8 tasks, one small square each for up to 80, and one bar split by result beyond that. On a pill, a multi-stage test shows a square per stage (blocked, not blocked, skipped), so you can see how far the attack got on each host without opening anything. An arrow on the run opens its host list, with every task as a row, worst results first, and a checkbox each. Clicking any task opens the same detail as before, and the arrow keys move between tasks. The list also stays on screen while it reloads: after a retry, a cancel, a delete or a saved note it used to be replaced by a spinner, which put the selection back on the first task.
- **The backend image bundles Go 1.26.11.** It shipped Go 1.25.9, which is older than the Go 1.26 the agent source requires and no longer receives fixes. With Go's default settings, building the agent from source then downloads a 1.26 toolchain first, which needs internet access and is not covered by the checksum the image pins for its own toolchain. The image now carries Go 1.26.11, checked against the official SHA-256 for amd64 and arm64, so the bundled toolchain builds the agent and the tests itself. Rebuild the backend image to get it; agents that are already installed are not affected. (#841)
- **Released agent and installer binaries are built with Go 1.26.11.** The release, CI and appliance workflows take their Go version from `agent/go.mod` and `installer/go.mod`, which only named the minimum, Go 1.26.0, so that is what release binaries were compiled with. Both files now carry `toolchain go1.26.11`; the minimum stays Go 1.26.0. To check a download, run `go version -m <binary>`.
- **Node.js 22 base images refreshed.** The backend and frontend Docker images pin newer digests of `node:22-slim` and `node:22-alpine`. (#830)
- **Registered Versions shows which commit an agent version was built from.** **Settings → Agent → Registered Versions** has a new **Source** column. For a version made with **Build from source** it shows the commit, and an amber `source says <version>` line when the code on the server was another version than the one typed for the build, which means old code was built under a new number. For an uploaded binary it shows the notes typed at upload. The information was already recorded in the version's release notes, but the console did not show them, so checking a build meant reading the API response. Display only.

### Fixed
- **Analytics: a click or a filter change made just as the page was updating is no longer undone.** Several parts of the page write the address (the tab, the filters, the list's selected run, the matrix, the activity strip's selected bar), and each started from the address as the page last drew it, so the last one to write erased the others: a bar clicked on the activity strip while the list's rows arrived was lost. They now share one writer that starts from what was last asked for.
- **The backend no longer rebuilds the tasks table every time it starts, and two processes starting together can no longer lose it.** A migration from an old release, which widens what the `tasks` table accepts, decided whether it was needed by inserting a test row. That insert always failed for an unrelated reason (the row pointed at an agent that does not exist), so the migration ran on every start of every install: a new table, a copy of every task, the old table dropped, the new one renamed. It ran as separate steps. With `CLUSTER_WORKERS` set to 2 or more, or two containers on one data volume, two processes starting within a fraction of a second of each other could interleave those steps and leave the database with no `tasks` table (reproduced on a test database: 0.2 s apart, 60,000 tasks gone), and a failure after the drop lost every task. The migration now reads the table's definition to decide, so it runs only on a database that needs it, and it runs in one transaction that takes the write lock first: all or nothing, one process at a time. Start-up is also faster on a large install, because the table is no longer copied (2 ms where it took about 650 ms for 60,000 tasks). If you run more than one backend process and upgraded through earlier releases without losing tasks, nothing needs repairing. One thing to look for: if the backend log says `A table named tasks_new with N rows is left from an interrupted upgrade`, an earlier release was stopped in the middle of that rebuild; the table is not used and is no longer deleted at start, so compare it with `tasks` before removing it.
- **Four more start-up migrations can no longer misfire, and a failed start-up no longer leaves the backend running on a half-migrated database.** The migrations that widen what the `agents`, `agent_versions`, `agent_events` and `api_keys` tables accept had the weaknesses the `tasks` migration had (previous entry). Three of them decided with a test row and read any error as "this table is out of date", so when another process held the database's write lock for longer than 5 seconds during a start, the backend began rebuilding a table that was already current, failed, left a table named `agents_new` behind and kept running with later migrations skipped and foreign-key checks off. Three of the four (`api_keys` already ran in one transaction) ran as separate steps, so a failure after the old table was dropped lost its rows. All four now read the table's definition to decide, and run in one transaction that takes the write lock first: all or nothing, one process at a time. **An install old enough to need the `agents` or `agent_versions` migration could not start on recent releases at all**: the rebuild did not carry the key-rotation and signing columns added since, and stopped with `table agents_new has no column named api_key_rotated_at`. It now carries every column. Before `agents` is rebuilt the whole database is copied to `agents.db.bak` beside it, with the database file's permissions; the copy used to be of a fixed path whatever database was being changed, and is now a consistent copy of that database, made once by the process that rebuilds the table. It needs free disk space the size of the database; if it cannot be made the backend logs a warning and carries on. When setting up the database fails, the backend now closes it and tries again (at most once every 5 seconds), where a process that kept running used to serve on the connection whose set-up had stopped part-way. A second process that starts at the same moment on a database missing a column no longer fails with `duplicate column name`; that includes the `test_uuid` column added since 2.11.0, so it matters on the next upgrade of an install with more than one backend process. On a database that is up to date, which is every install that has started on a recent release, none of these migrations runs and nothing changes. One thing to look for, as with `tasks`: `A table named agents_new with N rows is left from an interrupted upgrade` in the backend log (or `agent_versions_new`, `agent_events_new`, `api_keys_new`) means an earlier release was stopped in the middle of a rebuild; the table is not used and is not deleted, so compare it with the table it is named after before removing it.
- **An alert's evidence is tied to the run it came from.** Microsoft Defender keeps one alert open for days and adds evidence to it from every later run of the same binary on the host. The platform stored the alert's file names and actions without times and matched a stage by file name, so a stage could show an alert chip for an alert that was about another run, and a stage could read **Detected** from an earlier run's evidence. The Defender sync (version 9) now keeps each evidence item with its times (`evidence_items`), each result stores when its run started (`routing.run_started_at`, in UTC ISO form, `run_started_at` in the API rows), and the enrichment pass, the alert lookup and the execution report credit a stage only from evidence of its own run: a process that started during the run, or a file item Defender added up to 30 minutes after it. Results without a known run start, alerts stored without per-item data (among them Defender alerts last updated before the 90-day look-back, which the re-sync does not re-read), and CrowdStrike, SentinelOne and Sophos keep the earlier rule. A block by a Defender attack-surface-reduction rule raises no alert, so a Protected stage can have none.
- **One-time re-check of stored results, and a full Defender re-sync.** After upgrading, the Defender sync re-reads its 90-day look-back (by last update), and a stored result with a Defender detection flag and a run start is re-checked once; a flag is removed only when the run's own alert lookup still finds at least one alert for it and none of the alerts found counts for the run. The Defender enrichment log line gains `stageDetectionsRemoved=`, `detectionsRemoved=` and `preventionsRemoved=`, and when flags were removed one more line lists the results: `[Defender] Run-evidence re-check removed flags on: <id>, <id>, …`, with ` (+<n> more)` past 20. Labels already stored, and past Defense Scores that include them, can change once. A re-checked result is marked `<vendor>_run_rule: 'run_own_evidence'`.
- **A Defender alert is found for a run by the alert's activity as well as by its created / updated time.** The lookup found an alert only when it was created, or last updated, between 5 minutes before and 30 minutes after the run's end. An alert Defender raised long after the activity never reached its run, and of the runs a long-open alert collected, only the one it was created in and about the most recent one found it. The alert's recorded activity (first to last) is now a second way in: an alert is also found when that activity overlaps the run, from 5 minutes before the run's start to 30 minutes after its end. This applies to results with a known run start, in the enrichment pass only once the alert re-sync has finished. An alert found only by its activity counts, and is listed, only through evidence of that run; without per-item evidence it is ignored. Such an alert is marked as an Achilles alert (`achilles_correlated`), and so can be auto-resolved, only when it counts for the run. An alert raised late now credits its run, and every run of a long-open alert is judged. Known limits: a later run that Defender re-detects without adding a new evidence item gets no credit; an alert raised late whose only evidence is a file is still not credited; activity recorded more than 30 minutes after the run's end, or a process starting more than 5 minutes after the alert's last activity, is not found; past the first 100 alerts of one query only alerts found by alert time count the older way, and when alerts found only by activity were left unread, no stored flag that query decides is removed for that result; the technique-only step of the alert list and the report, CrowdStrike, SentinelOne and Sophos are unchanged; a result older than 90 days is not revisited.
- **A Defender flag needs evidence of its own run.** When every alert found for a result holds nothing of its run, the result loses its Defender detection and prevention flags, whatever its exit code: an earlier run's detection or prevention is never carried to a run with no evidence of its own. The cost: a run Defender stopped without adding an evidence item to its alert reads as not detected and not prevented; the note below finds such cases. (#878)
- **A stopped stage with no evidence of its run is recorded.** On a fresh result (ended within 72 hours) whose stage started and did not finish, or was blocked, and whose alerts hold nothing of its run while one of them knew the file before it, the enrichment pass stores once a small note, `f0rtika.defender_no_run_evidence` (no flag changes, not shown in the console), and logs `[Defender] No evidence of the run for a stage that did not complete, note stored on: <id>, <id>`, with ` (+<n> more)` past 20. It exists so the case can be studied: it shows what Defender wrote on the alerts. Its `seen_at` (date) and `kind` (`stage` or `wide`) are searchable and its `alerts` are stored only, so recorded cases are found with an `exists` query on `f0rtika.defender_no_run_evidence.seen_at`, or from the log line. Before a pass writes the first note to a results index it puts that field's mapping on the index; if that fails, the pass writes no note to that index and logs one warning (the next pass tries again). A note is not proof that Defender stopped the stage: it is written at first sight for any stage with an exit code other than 0 and 101 while its alerts hold nothing of its run, and it stays even if evidence arrives later.
- **An alert is listed under every stage it has evidence for.** The console listed each alert under only one stage, the first stage binary in its file list. It now appears under each stage with evidence in the run, with that stage's own action. The alert lookup returns `attributed_control_ids` and `stage_actions`, the batch request accepts `runStartedAt`, and the execution report names every stage (`stageControlIds`). `backend-serverless` returns the name-based list only.
- **Stored results get their run start.** Once at start-up the backend fills `routing.run_started_at` (in UTC ISO form) on results of the last 90 days from the agent task rows and logs `[Run-Start-Backfill] scanned=<n> filled=<n> unfillable=<n>`. A result whose task is gone stays without it and keeps the earlier rule. The pass stops after 120 seconds; the next start-up continues. When the time limit ended it, the log line ends with ` incomplete=true` and is written even when nothing was scanned.
- **A stage that ran to completion no longer shows Prevented.** A stage that exited 101 ran all the way through, yet it read **Prevented** whenever an EDR alert naming it carried a block action. An EDR can mark a process as blocked after the process has already exited (Microsoft Defender added "blocked" to an alert about two minutes after the stage's process had exited), and the previous rule compared times, so such an action could still count. The exit code now decides: a stage that exited 101 is never Prevented, for every EDR. It reads **Detected** when an EDR alert names it and **Unprotected** otherwise, and no prevention flag is written on it. Under such a stage, the alert's action reads "process killed, stage still completed" instead of "process killed after the run". Error-coded stages (999 and the like) are unchanged: they are still Prevented when the EDR's own alert on that stage carried a confirmed action. Detection and the Defense Score are unchanged. The time-based rule is gone, and with it `acted_after_run` in the API and `actedAfterRun` in the execution report.
- **A run reads Prevented only when one of its stages was prevented.** The run list, the campaign verdict and the Finished email could show a run as **Prevented** because a prevention flag sat on a skipped stage, or on an errored stage with no action on its own file. A run now reads Prevented only when one of its stages is Prevented on that EDR's own evidence. For a single-binary test the previous rule stays, except that one that exited 101 is never Prevented. The campaign verdict now says the EDR "raised an alert; it did not stop the test".
- **Results stored with a prevention on a completed stage are corrected, whatever their age.** Results from before the fix kept their prevention flags, so old runs still read Prevented. At start-up and every 5 minutes the backend now finds results that exited 101 and still carry a prevention flag or action, for every EDR whether connected or not, and clears them (detection flags and results with another exit code are not touched). It logs `[Completed-Stage-Cleanup] matched=<m> sent=<s> cleared=<c>` whenever it found such results. `backend-serverless` clears the Defender and CrowdStrike flags only, and only when one of those two integrations is configured: its clean-up runs just before each of their enrichment passes.
- **A custom test's version now follows every text file in its folder.** For custom tests, and for all tests when git sync is off, the console compares versions by the content of the test's folder and leaves compiled files out. A file counted as a Windows executable when it merely started with the two letters `MZ`, so a script whose first line is `MZ=1` was left out too: editing it changed neither the test's version nor its **Rebuild needed** status. A file is now a Windows executable only with a real PE header. Linux and macOS binaries were already recognised by headers no text file has. After upgrading, a custom test that has such a file reads **Rebuild needed** once; build it again. Tests synced from a git repository are not affected. Found by a code scan; not a security issue. (#855)
- **The Test Library no longer shows a guessed commit next to an unknown build, and says why.** A test whose build has no recorded version used to show the synced commit beside **Unknown build**, which read as the commit it was built from. The commit now appears only for a test whose build recorded one, and never for a test that is not built, uploaded or unknown. A line above the list now says how many tests were built before versions were recorded and that each needs one build to record its version.
- **Build & Sign no longer asks for a file that doesn't exist.** A test's Deploy panel listed a missing file to upload (for example `directives`) and disabled **Build & Sign** when a Go comment in the test merely mentioned `//go:embed`. Only real `//go:embed` lines count now, as in Go itself. Several library tests were affected, among them "PII Exfiltration to External Inference Services" and the cyber-hygiene bundles.
- **A generated signing certificate can now show as Valid on Windows.** **Generate Certificate** (Settings → Tests → Certificates) produced a self-signed certificate marked as a certificate authority, because that is OpenSSL's default. Windows does not accept such a certificate as a code signer: `Get-AuthenticodeSignature` reported `UnknownError` ("A certificate's basic constraint extension has not been observed") for the agent and every test signed with it, even on endpoints that trust the certificate, although the endpoint guide said it would read `Valid`. New certificates are generated as end-entity certificates (`CA:FALSE`) and read `Valid` once trusted. Existing certificates are not changed: binaries signed with them stay signed and tampering is still detected, but to get `Valid` you need to generate a new certificate, distribute it, activate it and rebuild. The endpoint prerequisites guide explains how to tell an affected certificate and how to rotate. Certificates from your organization's CA and the Vercel deployment were not affected.
- **A cyber-hygiene run where every control was skipped no longer shows `0/N` in its detail panel.** The run list already said "Not assessed" for such a run, but the detail panel's Controls line showed `0/N` with an empty red bar, which read as N failed controls. It now says "Not assessed" and shows no bar. Runs with some skipped controls keep the ratio over the assessed ones. Display only: scores were not affected. (#827)
- **The token form in the Enroll agent dialog is one row again.** **TTL (hours)**, **Max Uses** and **Generate Token** were stacked one under the other, although the form was written as a row. They now sit side by side and wrap on a narrow screen. Display only.
- **Certificate and email settings forms use the width they have.** In **Settings → Tests**, the Generate Certificate form puts Common Name and Organization on one row and the 2-letter Country code, Password and Label on the next; the upload form puts Password and Label side by side. In **Alerts & Notifications**, SMTP Host and Port share a row, as do Username and Password. On a narrow screen the fields stack as before. Display only.
- **Alert thresholds and notice timings sit two to a row.** In **Alerts & Notifications**, the score thresholds and their cooldown, and the four agent alert fields, are laid out in two columns; the alert cooldown now comes before the SentinelOne agent health block. In **Pre-execution notices**, the three timing fields share one row, and **Max wait for delivery** is now labelled **Max wait** so that it fits. On a narrow screen the fields stack as before. Display only.
- **Offline kit: `git pull` works on a kit install, and a relative `--out` keeps the images.** The kit's checkout had no upstream for `main`, so updating an install made from a kit failed with "There is no tracking information for the current branch". And `build-kit.sh --out` with a relative path wrote the image archives into the staged source folder, which is deleted at the end, so the kit was reported ready with no images. `--out` is now made absolute, the build fails when an archive is missing, and `START-HERE.md` has the update steps in English and Spanish. (#823)
- **The registered agent versions list shows who signed a binary again.** `GET /api/agent/admin/versions` never returned the recorded signer, so in **Settings → Agent** the signer shown after a build or upload disappeared on the next reload.
- **Uploading a file or a binary for a test, or deleting its build, can no longer overlap a build of that test on another backend worker.** The check was made before the write and not held during it, so a build starting on another worker could embed a half-written upload. These operations now hold the same marker a build holds and answer `409 Build in progress for this test` on every worker, also when two of them target the same test at once. A build that another build of the same test has taken over stops with `409 Build was superseded by another build of this test` instead of finishing.

### Security
- **The coverage matrix no longer shows Explorers which tests and hosts a risk acceptance covers.** `GET /api/analytics/coverage-matrix` (and the matrix of **All Executions**) marked each pair a risk acceptance hides as **Risk accepted**, with its host and test, and `state=risk_accepted` listed those hosts, to anyone who can read dashboards. The risk acceptance routes and the report's accepted-risk section need `analytics:risk:read`, which the Explorer role does not have. Without it the matrix is now built from what the acceptance leaves, as the Defense Score is: no ⊘ marks, and a host that only accepted pairs put on the matrix is not listed. Analysts, Operators and Admins see no change. (#877)
- **A result can no longer borrow Defender evidence from an earlier run through its reported start time.** A result's run window, which decides which Defender alerts count as evidence of that run, starts at the time the agent reports for the start of the test. That time was stored as reported, so a start long before the end made an old alert of the same test on that host count as detected, or prevented, in this run. A start is now recorded only when it is within the task's execution timeout plus two minutes of the end (the agent stops a test at its timeout); otherwise the result has no run window and is matched by the time around its end, as results were before run starts were recorded. Results stored before this change keep their start. (#877)
- **Three activity and score routes have a per-user budget.** The Tasks activity strip (`GET /api/agent/admin/tasks/activity`) reads every task of 30 days on the request's thread, about 1.3 seconds for 50,000 tasks; the executions strip (`GET /api/analytics/executions/activity`) and the score movement card (`GET /api/analytics/score-movement`) run many Elasticsearch searches per request. All three are open to read-only roles and read-scoped API keys, and only the general budget (1,000 requests per 15 minutes) applied. They now take 20 (Tasks) and 30 (the other two) requests per minute per user, and identical executions strip requests within 5 seconds share one read. The console stays well inside these numbers. (#877)
- **A test that embeds a file its version does not cover no longer shows results as "current".** A test's version fingerprint leaves out documentation and detection content on purpose (`.md`, `.html`, `.kql`, `.yar`, `.yara`, `.ndjson`, and the library's `<uuid>_sigma_rules.yml`, `<uuid>_dr_rules.yaml` and `<uuid>_hardening*` files). When a test's Go code embedded one of those files, the file was part of the binary but not of the fingerprint: changing it changed what ran on endpoints, and results from the old binary still read **current** in Executions, campaign evidence and the report. The console now reads every `//go:embed` pattern of a test when it builds it (also later patterns on a line, wildcards and folders). A build that embeds such a file gets no comparable version: the test reads **Unknown build** with the reason "embeds a file that versions do not cover", and its results say **version unknown**. No test in the published library is affected; a custom test that is must stop embedding the file or rename it. Builds made before this release are not re-examined until they are built again. Not available on `backend-serverless`, which builds nothing. (#857)
- **Typed release notes can no longer pose as the server's build record.** **Settings → Agent → Registered Versions** shows in its **Source** column the commit a version was built from, read from the line **Build from source** writes into the version's release notes. Uploading a binary, or registering one from a file, stores what the operator types in the same field. Notes typed in exactly that form made the console show the typed commit as the binary's source, although nothing ties an uploaded binary to a commit. It took a user who is allowed to register agent versions, and it changed what the console displays, not what agents run or verify. Both routes now answer `400` for release notes that start with `Built from source`, on both backends. (#856)
- **An agent can download only a test's binaries from its build folder.** The route an agent uses to fetch a test it was asked to run (`GET /api/agent/binary/:name`) served any file name in that test's build folder. Besides the binaries, the folder holds the build record and, while a build of the test was running on a server with a signing certificate, a temporary file with the certificate's password. An enrolled endpoint with an active task for a test that was being rebuilt at that moment could read that password. The certificate file is kept elsewhere and no agent route serves it, so the password alone signs nothing. The route now serves only the file names the build record lists and answers `404` for everything else, and the password file is written to a private temporary directory outside the build folder. `backend-serverless` applies the same name rule. No agent update is needed. (#852)
- **Test ids and binary names in tasks, schedules and campaigns are validated.** `test_uuid` and `binary_name` were accepted as any text, and the id was joined into the path of the test's build folder. A user allowed to create tasks could make the server look for a build record outside the builds folder and learn whether a file named there exists, with its SHA-256 and size (never its content), or create tasks and results under an id that is no test's id. `test_uuid` must now be a test id (UUID) and `binary_name` a file name with no folder in it, when creating a task, a batch, a schedule or a campaign; anything else is a `400`. The build folder lookup itself also refuses an id or file name that leaves its folder, whoever calls it. API clients that send the ids the Test Library shows are not affected. Both backends. (#852)
- **Checking for published test versions can no longer hold the server up on a very large repository.** To know which tests have a newer published version, the backend reads the file list of the configured test repository two minutes after start and every 6 hours, with nobody asking. For each test it scanned the whole list again, on the same thread that serves agents and the console: about 20 ms for the library today, 19 seconds for 5,000 tests and over 3 minutes for 20,000, during which the backend answered nothing. Whoever can publish to the configured test repository could cause that with one commit, on every worker of a clustered backend, and a large enough listing could exhaust the memory of a small server. The list is now read in one pass (5,000 tests take a fraction of a second), git is stopped when the listing passes 64 MB, and a repository whose shape would still be expensive is refused. In those cases the Test Library says **Could not check for updates**, with the reason **The test repository is too large to check for updates**, and keeps the result of the last check that worked. No fingerprint changes: no test's status or result version state changes with this. (#853)
- **A synced test repository can no longer point the test library at another folder.** The library root of a Git-synced repository (`tests_source` inside the clone) is repository content, but it was trusted like a path the operator configured: if the repository made it a symbolic link, the backend listed, read and offered for build whatever folder the link led to, for any user who can browse tests. That root must now be a real folder at its own place inside the clone. Otherwise nothing from it is listed, read, catalogued or built, the tests of the other sources keep working, and the backend log says which folder was refused and why. Paths the operator sets (`TESTS_SOURCE_PATH`, `CUSTOM_TESTS_PATH`, and the clone folder `TESTS_LOCAL_PATH` itself) may still be symbolic links. `backend-serverless` has no runtime sync and is unchanged. (#826)
- **Offline kit: a kit digest tells a changed copy from the kit you built.** `kit.sh` and `kit.ps1` checked the kit's files against `SHA256SUMS`, which is in the kit folder next to the loaders. That finds a damaged copy, but someone able to write to a USB stick could replace an image, the list and the loader together, and a replaced backend image would receive the install's secrets. `build-kit.sh` now ends by printing the **kit digest** (the SHA-256 of `SHA256SUMS`) and saves it next to the kit folder, outside it. Show it on a slide or the handout: `START-HERE.md` has one line per system to compare it and to check the loader before running it, and `deploy/offline-kit/seal-kit.sh --check <copy> <digest>` checks a stick before you hand it out. The README says what the built-in check does and does not cover. The kit is still not signed. (#825)
- **The Claude security review no longer ends green for a commit that is not the PR's head any more.** On a fork PR the review runs when a maintainer adds the `claude-review` label, for the commit the PR had at that moment. When the author pushed while the review ran, the "Verify the review posted" step still passed (the comment for the earlier commit was there) and the label was removed, so the green check could be read as covering the new commits. The step now also reads the PR's current head and fails with "The PR changed during the review" when it differs, or when it cannot be read. Read the new diff and add the label again. (#824)
- **The run-history lookup of the target picker no longer reads every task on each call.** `GET /api/agent/admin/tasks/test-recency` (any user who can see tasks) parsed the stored payload of every test task to answer, and the database is synchronous, so on an install with a long task history repeated calls could keep the backend from answering agents and other users. The test id of a task is now stored in its own indexed column and both lookups are answered from an index, and each user may call the endpoint 30 times a minute. The first start after upgrading fills the column for existing tasks, which takes a few seconds on a very large task table. Not on `backend-serverless`, which has no such endpoint. (#828)
- **The testing cadence card can no longer start an unbounded series of Elasticsearch searches.** `GET /api/analytics/execution-activity` read every bundle run of the window, one search per 1,000 runs with no upper limit, kept an entry in memory for each, and did so again on every call. It now counts as it reads, stops at 200,000 bundle runs (the response then says `truncated: true`), and keeps the answer for 30 seconds per organization and day count. (#828)
- **The Test Breadth by Host data has a range and a size limit.** `GET /api/analytics/host-test-matrix` accepted any date range and paged with no upper limit. It now reads at most the 365 days before the end of the range, so "All time" shows the last 365 days on that card, and at most 200,000 cells each for standalone tests and bundles; a result cut by that limit is marked with the header `X-Result-Truncated: true`. (#828)

## Agent [0.7.6] - 2026-11-24

### Upgrade notes
- **Register 0.7.6 on each install.** Use **Build from source** with version `0.7.6` (after `git pull` on Docker and server installs), or upload the release binary. Agents look for an update every hour by default and install it on their own.
- **There is no Agent 0.7.5.** Some installs built a 0.7.5 from source before this release, and an agent only updates when the version differs, so an official 0.7.5 would never have reached their agents. Agents on a self-built 0.7.5 update to 0.7.6 like any other.

### Changed
- **The agent empties its test folders before and after every test run.** Test binaries drop files of their own into `C:\F0` (`/tmp/F0` on Linux and macOS) and into the decoy home folder `fortika-test`, and nothing removed them, so EDR file alerts listed them next to the test that was running. Now the agent empties both before the run starts and again once the result is reported. It also removes every old `task-*` and `cmd-*` run folder before a run. It keeps its own files (`achilles-*`, its config, log and update files) and undo files: any file or folder whose name contains `cleanup`, `restore`, `backup` or `state`, in any case, because some tests leave an undo tool or the saved original state of the host there. After a run it also keeps the test log. If the agent cannot find its own paths, it removes only the test's own binaries. A file that is locked or held by an EDR is skipped and never fails a run. One consequence: a dropped tool or decoy is gone as soon as the run ends, so an EDR scan that runs later, on a schedule or on demand, will not find it. Detections made while the test runs are not affected. System changes a test makes, such as scheduled tasks or firewall rules, are not undone.
- **Built with Go 1.26.11.** Release binaries were compiled with Go 1.26.0, the minimum that `agent/go.mod` named. The file now carries `toolchain go1.26.11`. To check a download, run `go version -m <binary>`.

## [2.11.0] - 2026-11-15

**Stage Coverage and a Security Round.** Two things make up this release. Analytics gains a view of how much of each attack chain your defenses catch, on the dashboard and in the execution report, and Test Breadth by Host now shows every host, tested or not. And a security review of the whole platform, with one privately reported issue, led to the fixes listed under Security: what a CLI token, an API key, an enrolled agent, a task creator and a test-library build can do is now limited to what each needs. Most installs upgrade without changes; read the upgrade notes if you use the `achilles` CLI, the analytics API, score alerts, or test builds that need environment variables.

### Upgrade notes
- **`achilles` CLI users sign in again if `AGENT_SERVER_URL` changes.** A CLI token is now accepted only by the deployment that issued it (its audience is `AGENT_SERVER_URL`). Existing sessions keep working; after a change of that URL the CLI gets a new token on its next refresh, within the hour.
- **CLI sign-in: the code is typed by hand.** The sign-in link no longer carries the code. Open the link, type the code the terminal shows, and confirm. Old links with `?code=` open the page with an empty field.
- **CLI chat: changes need a confirmation typed in the terminal** (`confirm` plus a 4-character code shown with the proposed action). Chat sessions with no interactive terminal (pipes, CI) are read-only. The CLI's `users` commands are read-only, and user and API-key management needs a signed-in browser session.
- **Test builds no longer see the backend's environment.** `go build`, `go mod` and a test's `build_all.sh` get an allowlisted environment (PATH, HOME, Go, proxy and CA variables, Java and .NET homes, the signing variables). If a test's build reads another variable, name it in `BUILD_ENV_PASSTHROUGH` (comma-separated) on that install.
- **Score numbers from the API and in alerts can change.** Analytics API calls without `scoringMode` now use the dashboard's any-stage rule (pass `scoringMode=all-stages` for the old per-stage numbers), and the Defense Score alert compares your threshold with the dashboard's latest-result score over 30 days. Review alert thresholds after upgrading.
- **`target_index` on a new task or schedule must be an `achilles-results-...` index.** Schedules saved earlier with another name keep running; creating a new one with such a name is refused.
- **An enrolled agent can download a test binary only while it has a task for that test.** Scripts that fetched binaries with an agent key outside a task get a 404.
- **With `REQUIRE_ORG_ISOLATION=true`, risk acceptances need an organization.** A caller without one gets 403 on those routes, like on the other per-organization routes.
- **Agent 0.7.4** (released Nov 15) reads `bundle_results.json` only from a trusted folder. Build it with **Build from source** (version `0.7.4`) on each install, after `git pull` on Docker and server installs; agents on 0.7.3 keep working.
- **`backend-serverless` (Vercel)** gets the task-response, risk-acceptance, result-index, binary-download and result-identity fixes. It has no CLI sign-in, test builds or test-library reader, so the other changes do not apply there. The new analytics cards are backend-only.

### Added
- **Stage coverage in the execution report (PDF).** The Executive summary gains an "Attack chains: how many stages caught them" block with the same figures as the dashboard's Stage coverage card for the report's filters and period: the share of stages caught, the share of those chains the Defense Score counts as protected, a blocked / detected / got through bar, and the four chain groups with the tests in each (up to six names per row). It counts the latest run of each chain in the period, which the block states, since the rest of the report counts every run. For a period longer than 365 days (All time), the block covers the last 365 days and says so. The opening paragraph adds one sentence when chains rest on a single stage, and the Method page defines the terms. If the lookup fails, the block reads *unavailable* and the report still renders. Not on `backend-serverless`.
- **Stage coverage card on the Analytics dashboard.** The Defense Score counts a multi-stage test as protected once any stage is blocked or detected, which does not show how much of each chain rests on that one stage. The new card shows, for the latest run of each multi-stage test on each host, the share of stages that were caught (blocked, detected, got through), and sorts the chains into four rows: **rest on a single stage** (ran every stage, one caught), **depth not tested** (stopped at its first block, so later stages never ran), **two or more stages caught**, and **no stage caught**. Clicking a row opens Executions for those chains. The Defense Score is unchanged and there is no setting. New endpoint `GET /api/analytics/stage-coverage`; not available on `backend-serverless`.
- **Lab endpoint for demos and workshops** (`docker-compose.lab.yml`, `deploy/lab-endpoint/`): a throwaway `linux/amd64` container that runs the agent next to a Docker Compose or server install, enrolled with `docker exec achilles-lab-endpoint enroll <TOKEN>`. It ships a deliberately unhardened SSH config for the CIS Linux bundle, and its README walks through two scenarios (Shadow AI exfiltration: DNS sinkhole flips 101 to 126; CIS Linux: four fixes flip four controls). The endpoint reaches the backend through its own localhost forwarder; the backend's `AGENT_SERVER_URL` is not changed. Line endings of the files it copies are forced to LF, so a Windows checkout builds too.
- **Offline kit for workshops and slow networks** (`deploy/offline-kit/`): `build-kit.sh` builds one folder with everything a Docker Compose install downloads on its first start (amd64 and arm64 images, the test library, the Go modules of the tests you name, the source at that commit), and `kit.sh` / `kit.ps1` load it on a laptop with nothing downloaded except Clerk sign-in. `tests/kit.test.sh` proves it in a Docker engine with no network.
- **Windows installer `-NoBuild`**: starts the images already loaded (e.g. from the offline kit) instead of rebuilding them.

### Changed
- **The test library Sync button moved from the Dashboard to the Tests page.** The branch, commit, last-sync time and the Sync button now sit in the Tests page header, next to the list they update. After a sync the list and the commit refresh in place, and a failed sync says "Sync failed" (on the Dashboard a failed sync showed nothing). The Dashboard keeps its "library sync failed" attention chip, which links to the Tests page.
- **Test Breadth by Host shows every host as an equal tile, including untested ones.** The card coloured a host that had run 1 of 6 tests in green, the dashboard's colour for "protected", while its tooltip called the same host "Poor"; a host with no run had no cell at all; and the percentage and the "Missing tests" list were computed from different test sets. Now each active host is one tile of the same size on a neutral blue ramp (under 25%, 25–49%, 50–79%, 80% and over), and enrolled hosts with no result in the window are listed by name in a "Not tested" group below the tiles ("No matching result" when filters are applied), so a fleet with many untested hosts no longer hides the hosts that have results. The share, the "1 of 6" count and the missing list come from one test set: the tests run in the last 90 days (or 30 days, or the selected window) plus any test run in the window, for the selected organization only (the baseline used to count every organization's tests). Tiles are ordered lowest breadth first and the card says so, clicking a host shows which tests it ran and which it did not, and tiles no longer scale with the number of runs (runs are in the tooltip). The tooltip also shows the host's Defense Score with its counts, so a poorly tested host that defended well can be told apart from one that did not. Untested hosts need the `endpoints:agents:read` permission; without it the card shows tested hosts only and says so.
- **The Defense Score alert uses the dashboard's score.** The alert threshold was compared to a different number than the one on the dashboard: every stage result of the last 7 days, each stage counted on its own. It is now the dashboard's rule, the latest conclusive result of each test on each host (a multi-stage test is protected if any stage is blocked or detected, risk-accepted results left out), over a fixed last 30 days. A test that starts failing lowers the alerted score on its next run; the check runs when a result arrives and once more about 35 seconds after the last result of a burst. When no test has a conclusive result in that window, the check is skipped instead of reading as 0%. Slack and email alerts print the basis next to the number. Expect the alerted score to change after upgrading, and review your threshold. `backend-serverless` has no alerting and is unchanged.
- **API calls without `scoringMode` now use the any-stage rule.** The dashboard scores a multi-stage test on a host once, protected if any stage is blocked or detected (`any-stage`). An analytics API call that left `scoringMode` out was scored per stage instead (`all-stages`), so the API and CLI could show a different "Defense Score" than the console. The default is now `any-stage`: an unparameterised `/defense-score` (and its trend and by-test, by-severity, by-category and by-hostname breakdowns) counts a multi-stage test once per host instead of once per stage; pass `scoringMode=all-stages` to keep the per-stage numbers. `/defense-score/by-technique` keeps its per-stage default, so a technique is never credited for a sibling stage. An unknown `scoringMode` now returns 400 `Invalid scoringMode` instead of silently meaning per-stage. No console screen changes. `backend-serverless` is unchanged.
- **The local Elasticsearch seed has its own image** (`deploy/es-seed/`, `docker-compose.yml`): its Python client is installed when the image is built, not by `pip` on the first `up`. `docker-compose.server.yml` is unchanged.

### Security
- **User management, API keys and CLI sign-in approval need a signed-in browser session.** An admin's CLI token or an `admin` API key could call the routes that create API keys, invite or promote users, and approve another CLI sign-in code, so a leaked token could mint credentials that outlived its own revocation. Those routes now refuse every caller that is not a Clerk browser session: all of `/api/api-keys/*`, every change under `/api/users/*`, and `POST /api/cli/auth/verify`. A CLI session can still list users and invitations. (#800)
- **A CLI sign-in link can no longer sign someone else's terminal in.** The link carried the code, and opening it while signed in approved it, so a link sent by an attacker gave the attacker's CLI the victim's session. The link now has no code, the page ignores query parameters, and approval needs the code typed in and an explicit confirm. (#804)
- **A CLI token works only on the deployment that issued it.** Tokens were signed with an audience that verification never checked, so two deployments sharing a `CLI_AUTH_SECRET` accepted each other's tokens. Signing and verification now use the same issuer and audience. Reported privately. (#812)
- **A CLI session ends when the user leaves the organization.** The first token and every refresh now check the user's current membership of the organization the session was issued for. A removed member gets 401 and the session's tokens are revoked; if Clerk can't be reached the answer is 503 and nothing is issued. (#802)
- **CLI chat no longer runs changes the model chose without your approval.** The 24 tools that change or delete something (commands on agents, uninstall, keys, certificates, deletions) ran as soon as the model called them. Each now waits for a confirmation typed in the terminal, tied to the exact action on screen and valid once; without an interactive terminal the chat offers only the 42 read tools. (#803)
- **The CLI no longer prints the stored AI key, trusts a server's file name, or writes unquoted deploy values.** `config list`, `get` and `set` show `(set, hidden)` for secrets. `builds download` accepts only a plain file name from the server (anything else is saved as `<uuid>.bin` in the current folder), so a compromised or impersonated server can't overwrite other files. `achilles deploy` quotes the values it writes to `deploy.config.env`, which the deploy scripts source, so a value with `$(...)`, a backtick, `;` or a space can't run as a command. (#807)
- **Task responses no longer include the credentials queued for the agent.** Task list, grouped list, detail, cancel, retry and note responses returned the task's environment variables, which can hold an Azure client secret or a certificate key, to any user who can read tasks. The whole map is now removed from those responses in both backends; the agent still receives it. (#801)
- **An enrolled agent can download only the tests it was given, and its per-control results must name the dispatched test.** Any enrolled agent could download any built test binary; it now needs an assigned, downloading or executing task for that test, and otherwise gets the same 404 as a missing build. Per-control results were filed under the `bundle_id` the endpoint sent; when it is not the dispatched test they are now ignored, a warning is logged, and the run is recorded as one result. Both backends. (#808)
- **A task or schedule can write results only to a results index.** `target_index` was any string, used with the backend's own Elasticsearch credentials. Only `achilles-results-...` names are accepted now, for Run Now and schedules; rows saved earlier are not touched. Both backends. (#808)
- **Risk acceptances follow organization isolation.** With `REQUIRE_ORG_ISOLATION=true`, a caller without an organization could still create an install-wide acceptance, which changes every organization's score. The five routes now answer 403 to such a caller. Both backends. (#808)
- **Test builds can't read the backend's secrets from the environment.** `go build`, `go mod` and a test's `build_all.sh` ran with the backend's whole environment, so code in the test library could read the Clerk secret key, `ENCRYPTION_SECRET`, Elasticsearch credentials and `GITHUB_TOKEN`. Builds now get an allowlisted environment, extended per install with `BUILD_ENV_PASSTHROUGH`. This is not a sandbox: build scripts still run as the backend user. (#805)
- **Symlinks in a test library can't expose backend files.** A symlinked file or test folder in the library passed the path checks and was read as the backend user, so a library commit could show any file the backend can read in the test browser. The indexer now skips symlinked files and test folders, and file reads open without following links and check that the opened file is the one that was validated. A symlinked library root still works. (#798)
- **The test browser takes a test's id from the folder on disk.** Each route checked the id's format, but the indexer trusted whatever it was given, so one new route without the check would have allowed a path outside the library. The indexer now refuses an id that is not a UUID and builds paths only from names found in the directory listing. Not exploitable before; it also clears a class of code-scanning alert that kept returning. (#811, #815)
- **Release workflows.** The agent release signs macOS binaries with the runner's own `codesign` instead of a downloaded third-party tool, and verifies both before the checksums are written. The appliance publish job fails unless the zip's version equals the tag that started the run, so one release can't replace another's files. (#797, #809)
- **Dependencies.** `node-forge` 1.4.3 in both backends, 25 minor and patch updates, pinned GitHub Actions and the nginx base image refreshed, and the unused `@vercel/node` dev dependency removed from `backend-serverless` (about 180 packages).
- **Removing a user or changing their role now ends their `achilles` CLI sessions.** A CLI session is a 1-hour token the backend signs plus a refresh token, and neither was tied to the user's account afterwards: a user deleted in **Settings → Users** (or in Clerk), or demoted from admin, kept working from the CLI with the old role for as long as the session kept refreshing. Now deleting a user or setting or removing their role ends their CLI sessions at once (issued tokens are refused, refresh tokens deleted), and every refresh re-checks the user in Clerk: a deleted or banned user is refused, and the new token carries the role the user has now, so changes made in the Clerk Dashboard apply within the hour. If Clerk can't be reached the refresh answers 503 and the CLI can retry. A sign-in still in progress is covered too: a code the user approved in the browser but the CLI had not collected is deleted with the sessions, and the first token is issued for the user as Clerk has them at that moment, not as they were when they approved the code. A user whose role changes signs the CLI in again (`achilles login`).
- **A CLI sign-in code is used once.** The CLI collects its first token by polling with a device code, and the backend confirms the user in Clerk before issuing it. Two polls of the same approved code that arrived together could both pass that check and each receive a session, and a user removed while the check was running still received one. The code is now taken and the session stored in one step after the check, and only the request that took the code gets tokens; the other is answered as an unknown code (404).
- **CLI refresh tokens and device codes expire on time.** Their expiry was compared with SQLite's `datetime('now')`, whose format differs from the stored ISO timestamp, so a 1-hour refresh token (and a 10-minute device code at the verify step) was accepted until the end of the UTC day.

### Fixed
- **Test library sync works again when `GITHUB_TOKEN` is expired or not needed.** Since the token moved out of the clone URL into a request header, it was sent on every request, and GitHub rejects a bad token even for a public repository. An install with a stale token and a public test library got "Sync failed" and an empty Tests page. The sync now tries without the token first and uses it only when that fails, as git itself does. On a private repository the file download after a fetch also uses the token now.
- **The SB export schema accepts `detectedTechniques`.** The export has written this field on every row since v2.8.0, but `docs/sb-export.schema.json` did not list it and rejects unknown row fields, so a current export failed the published schema, and a consumer built from the schema would drop the field. It is now listed as an optional array of ATT&CK technique ids (the offline converter does not write it).
- **An SB export too large to send whole is refused, not cut.** A date range that matches more than 10,000 bundle-control results (an unfiltered export over weeks of cyber-hygiene runs) kept only the newest 10,000, while the file's `meta.window` still claimed the whole range and nothing said it was partial; one install's 90-day export dropped 58,013 rows, another's one-year export dropped 493 attack-test stages. The export now fails with a message giving the match count and asking for the bundle filter or a shorter range. Exports under the limit, including every one-bundle bulletin export, are unchanged. The old server-log warning never fired either, because Elasticsearch stops counting matches at 10,000 unless asked for the exact count.
- **"How deep attack chains get" no longer hides chains blocked before a later stage error.** A chain that keeps running after a block can fail a later stage (exit 999 or 260). The card treated any such error as making the whole run inconclusive, so a chain blocked at stage 1 whose stage 3 errored was left out of the rows and noted as a stage error, while the Outcome breakdown on the same page counted it as protected. An error on a stage after the first block no longer hides the block; an error before it, or a stage without a stage number, still does. On production data this moved 8 chains from the footer to **Stage 1**.
- **Testing cadence counts test runs, not stage results.** The bars counted every stage of a multi-stage test, including the stages a chain ran after it was blocked, so a day where 11 of 13 runs were blocked at stage 2 drew 12 green and 40 red, while Threat actor readiness said 92%. A run now counts once (protected when any stage was blocked or an EDR detected it, as the campaign matrix counts protection; a cyber-hygiene run only when every control passed), and the card says "runs / day". The "last run" chip, and the "Nd ago" on each Threat actor readiness row, count UTC calendar days, like the bars: a run on Nov 5 is "6d ago" on Nov 11 at any hour.
- **The error rate no longer counts skipped stages as errors.** When a multi-stage test is stopped at one stage, its later stages are recorded as skipped (exit 0), and the error rate counted each of them as a test error, so the better the defenses, the higher the error rate. On production data 90 of 144 "errors" in 30 days were skipped stages (19.8% instead of about 8.5%). It affects the Trend Overview's error-rate line and the error-rate alert threshold (`error_rate_max`). Exit 0 on a standalone test still counts.
- **Analytics counts tests and runs the way All Executions does.** The panel's **Tests** counted each stage of a multi-stage test as its own test (94 instead of 10 on one install); **Test activity** listed stage results with a check only when the stage was blocked, and its "N tests" was the number of stage results; and **Test Breadth by Host** drew one cell per stage name. A multi-stage test now counts once, Test activity lists runs with the same result label as All Executions, and the treemap shows one cell per test and host, sized by runs. A result the agent sent twice counts as one run in the treemap too, as it is one row in All Executions.
- **The panel's Inconclusive line is the share of pairs with no conclusive result.** It showed the error rate over stage results, which counted errors on stages of runs that were blocked and left out tests blocked before they ran (exit 260), the only results with no verdict. It is now the Outcome breakdown's "No conclusive result yet" count as a share of all test × endpoint pairs, the unit of the panel's PAIRS figure (`/defense-score?withNoConclusive=true` returns `noConclusiveCount`).
- **Filter values that contain a comma work.** List filters (bundle, test, threat actor, host, tag, ...) travel as one comma-separated value, so picking a bundle such as "The Gentlemen: GPO-Driven, Living-off-the-Land Intrusion" searched for two names that don't exist and every card and All Executions came up empty; links to such a test from the test page broke the same way. A comma inside a value is now escaped (`\,`) in the API query and the page URL; plain lists (`a,b`) and existing links read as before (`services/analytics/filterList.ts`, `frontend/src/lib/filterList.ts`). Blank values (cyber-hygiene results store an empty threat actor) are no longer offered as a filter choice.
- **All Executions' CSV and JSON exports hold every matching result, with the table's verdicts.** They exported only the page on screen (25 runs), and the CSV's Result column read the exit code alone: a stage the table shows as Detected or Prevented was "Unprotected", and a skipped stage "Inconclusive". The export now fetches every result matching the filters, sort and verdict (newest first, up to 10,000, and says so when there are more), the Result column is the table's label (Protected, Prevented, Detected, Unprotected, Skipped, Inconclusive), and a new Bundle column names the multi-stage test a stage belongs to.
- **A multi-stage run with no verdict reads Inconclusive, not Unprotected.** All Executions, Test activity and the run detail labelled a run "Unprotected" whenever no stage was blocked or flagged by an EDR, including runs where every stage errored or was skipped (e.g. stage 1 failed with 999 and the rest never ran), which the Tasks page, campaigns and the Outcome breakdown report as having no verdict. Such a run is now Inconclusive.
- **A standalone test an EDR alerted on reads Detected in All Executions.** The table, the execution report and their verdict filter looked only for a stage's own alert flag, which single-binary tests don't carry, so an executed standalone test with an alert showed Unprotected while the Defense Score and the campaign matrix counted it as Detected. A standalone test's test-level alert now counts as its own; on a stage of a multi-stage test it still doesn't (it only means an alert named the bundle).
- **EDR tabs: a stage is no longer credited with a sibling stage's prevention.** Technique coverage (the Detection tile and the Technique Coverage table on the Defender, CrowdStrike, SentinelOne and Sophos tabs) counted a stage as prevented, and detected, whenever the run's test-level `<vendor>_prevented` flag was set, which an alert on any stage of the run sets on every stage. A stage of a multi-stage test now needs its own evidence (`<vendor>_stage_prevented`, or on older results its own alert plus a confirmed action), as in All Executions; a standalone test's test-level flag still counts. On production data this moved a few stages per vendor from prevented to detected or missed (e.g. 63 to 61 prevented for one vendor over 30 days).
- **The "N with <vendor> alerts" badges count the techniques on the card.** On the ATT&CK technique distribution card they counted every technique ever tested that appeared on any of the vendor's alerts, ignoring the card's date range and filters, so a card listing 7 techniques could say "14 with Defender alerts". They now count the card's own techniques that appear on the vendor's alerts.
- **SB-PC-2026-001 export: a skipped stage is `NOT_RUN`.** A stage the test never ran (exit 0 after an earlier stage stopped the chain) was reported as `MISSED`, or `EXPOSED` on an exfiltration or impact stage. It is now `NOT_RUN`, the schema's outcome for a skipped control (its evidence reference says "not run: skipped stage"), unless the stage's own EDR prevention makes it `PREVENTED`. Cyber-hygiene controls are unchanged, and the LockBit bulletin bundle had no skipped stages on the data checked. The bundle/test scope filters also keep names with commas whole.
- **Advance digest for a schedule created after 09:00** (`services/notices/digest.service.ts`): when the 09:00 pass had already recorded the day as empty (another schedule was active, but nothing ran tomorrow), a schedule created, resumed or edited later that day for tomorrow got no digest. An empty day is now re-checked once after each change to an active schedule of that org, and the digest goes out on the next tick. A day whose digest was already sent still gets no second email.
- **The backend image's Go toolchain matches its architecture.** It always installed the amd64 toolchain, so on Apple Silicon every test and agent build ran under emulation.

## Agent [0.7.4] - 2026-11-15

### Security
- **The agent reads `bundle_results.json` only from a folder it trusts, and never more than 16 MiB.** When a test wrote no per-control results in its own task folder, the agent fell back to the shared folder (`/tmp/F0` on Linux and macOS, `C:\F0` on Windows) and read the file with no checks. `/tmp/F0` sits in world-writable `/tmp` and the agent runs as root, so a local user could plant per-control results for a test, point the file at something else with a symlink, or make the agent read a very large file into memory. The shared folder is now read only when it is a real directory, owned by root or the agent and not writable by group or others (the rule the cleanup already uses). In both folders the file must be a regular file within the size limit, and it is read through the opened folder, so a path swapped after the checks can't redirect the read. A file that is refused is left in place and logged, and the run is reported as a single result. Tests that still write to the shared folder keep working. (#809)

## [2.10.1] - 2026-11-07

**Evidence You Can Defend, continued.** 2.10.0 tied every detection to the stage's own alert; 2.10.1 does the same for prevention and closes the gaps the first days of live data showed. **Prevented** now means the EDR stopped the stage during the run, not a cleanup minutes later or a block on another stage's file. An alert listing several tests' files counts only through Defender's verdict on each test's own file. Defender alerts on a program a stage launched now count for that stage, as they already did for the other EDRs. And the execution report, the run panel and the SB-PC-2026-001 export follow the same evidence rules as the verdicts. Expect fewer Prevented and more Detected stages; the Defense Score barely moves, because it counts both as protected.

### Upgrade notes
- **The first Defender poll after the upgrade re-syncs the last 90 days of alerts once** (alert sync version 8). It adds Defender's verdict and action per evidence file, the actions on child processes, each alert's activity window, and parent process files. It's one Microsoft Graph request with no 500-alert cap; on a large tenant expect a minute or two before enrichment catches up.
- **Stored results are re-checked once** by each EDR's enrichment pass, within its 90-day lookback (markers `<vendor>_evidence_rule: file_verdict` and `<vendor>_prevention_rule: in_run`). A result is downgraded only when the alerts behind it are still in the index; one whose alerts have aged out keeps its flags. On production data this moved 19 exit-101 stages from Prevented to Detected and 13 stages from Unprotected to Detected (23 new Defender stage detections), and removed test-level Defender detection credited only by listings that name several tests.
- **Defender installs configured in Settings stop re-syncing on every restart** once this version has saved the sync version.
- **Docker / server installs:** re-run `deploy-server.sh` (or `docker compose up -d`) after pulling, so the read-only `.git` mount that records an agent build's commit applies.
- `backend-serverless/` changes only its version: the evidence rules in this release are backend-only.

### Fixed
- **"Prevented" now means the EDR stopped the stage during the run.** A stage that exited 101 ran to completion, yet showed **Prevented** whenever an alert naming its file carried a block, even one taken minutes after the run, or one on another file. Live, 34 exit-101 stages showed Prevented over 30 days; 15 were blocked during the run, and the rest were Defender cleaning up afterwards (a Lumma stage's file "prevented" 7 minutes after it finished, never as a running process), a block from the next run of the same test, or a sibling stage's block in an alert naming only this test. Two rules now apply. On an exit-101 stage, an action counts only when it happened before the run ended (the result's time + 2 minutes): Defender's last activity on the alert bounds it, the alert's own time for the other EDRs. And a stage's own prevention comes only from an action on its own file or on a process it started; the Defender sync now records actions per evidence item for that (sync version 7: alerts re-sync from the last 90 days on the first poll). Error-coded stages (999) are not time-gated: the error fits the EDR stopping them, and Defender keeps adding later activity to an alert for hours. Results prevented before are checked once and lose the prevention flags only when their alerts are still in the index and no action qualifies. In production data this turned 19 exit-101 stages from Prevented into Detected (the result stays detected by its EDR); detection and the Defense Score are unchanged. The stage's alerts still show each alert's own action in **All executions**. A stage enriched before `_stage_prevented` existed, with an action on record, is also settled when its stage alerts are still in the index and none gives it an action. One whose alerts have aged out keeps its flags, like every result with no visible evidence.
- **Alerts that list several tests' files no longer count for any run, and antivirus alerts covering several tests credit each test by Defender's verdict on its own file.** Since 2.10.0 an alert naming several tests' binaries no longer counted for a stage, but it still counted for the test as a whole and showed as a long list of identical *Bundle-level Defender alerts* (11 on one LockBit run). Two kinds of alert look alike there. A listing (*A suspicious file was observed*) lists the files in `C:\F0`, including other runs' leftovers and the Achilles agent itself, and Defender marks every one *suspicious*. An antivirus alert from back-to-back campaign runs (*An active 'Filery' malware was blocked*) names two or three tests' files and Defender marks each *malicious*, blocking one and only detecting another. The Defender sync now stores Defender's verdict and action for each evidence file (sync version 5: alerts re-sync from the last 90 days on the first poll). An alert naming several tests then counts for a test or stage only when Defender marked that test's own file malicious, and as prevention only when that file was blocked, prevented or remediated. Listings count for nothing, at stage or test level, and appear in **All executions** as one muted line with the list one click away; the execution report leaves them out. They stay linked to Achilles, so auto-resolve still closes them. Results detected before this change are checked once and lose test-level detection only when the alerts still in the index count for nothing. In production data (90 days, 340 such Defender alerts): 314 listings with 0 of 1,561 test files marked malicious, 24 antivirus alerts with 63 of 64 test files malicious, 22 of them blocked or prevented. For CrowdStrike, SentinelOne and Sophos (no per-file verdict), an alert naming several tests counts for none of them.
- **Defender alerts on a program a test started now count for that stage.** Defender often alerts on a program a stage launched rather than on the stage binary itself: *A suspicious file was observed* on the `powershell.exe -Command "Compress-Archive …"` an exfiltration stage ran, or on the `net.exe use … /delete` of an SMB lateral-movement stage. Only the parent process names the test. The Defender sync read the parent from `parentProcess.imageFile`, a field Microsoft Graph's alerts_v2 API never sends (it sends `parentProcessImageFile`), so these alerts never matched the stage, unlike the same lineage for CrowdStrike, SentinelOne and Sophos. The sync now stores parent process files with the alert's evidence (sync version 8: alerts re-sync from the last 90 days on the first poll). In production data this adds 23 Defender stage detections and turns 13 stages from Unprotected into Detected (LockBit's SMB lateral-movement and exfiltration stages, one The Gentlemen discovery stage); nothing loses detection, and prevention is unchanged.
- **The execution report, the run panel and the SB-PC-2026-001 export now follow the same evidence rules as the verdicts.** Three places still read the EDR alerts their own way. The execution report and the **All executions** run panel listed each alert with the alert's own action, so a stage that is Detected (its block came after the run, or was on another stage's file) still showed "process killed" under it: 14 exit-101 stages in 30 days on production data. An alert shown under a stage now carries that stage's own action (its file, or a process it started), and on a stage that exited 101 a late one reads **"process killed after the run"** instead of being hidden; after the change, no Detected stage shows a plain action and every Prevented stage still shows its in-run one. In the SB export, `detectedTechniques` listed the techniques of every alert the stage query matched, including listings naming several tests' leftover files, which count for nothing since the per-file verdict rule: 35 LockBit rows listed 261 techniques no counting alert gave them. It now uses only alerts that count for the stage. And an error-coded stage was PREVENTED in the export on any vendor's `*_prevented`, which a sibling stage's alert can set, while Analytics needs the stage's own prevention: one LockBit row was PREVENTED in the export and Inconclusive in Analytics. The export now uses the stage's own prevention, as Analytics does.
- **The Defender alert sync fetched at most the 500 newest alerts on a first sync or re-sync.** The request asked Microsoft Graph for `$top=500`, and Graph caps the whole result at `$top` without a next page (live: 500 of 1,839 alerts over 90 days). A new install, and every sync-version re-sync, therefore missed older alerts: the per-file verdict re-sync above reached back only three days, so older antivirus alerts naming several tests counted for nothing. The sync no longer caps the request (Graph pages it), writes in batches of 500, and re-syncs the last 90 days once (sync version 6).
- **Microsoft Defender no longer re-downloads 90 days of alerts on every restart.** When the Defender credentials were saved in Settings (not env vars), the alert sync saved its timestamps but never its schema version, so every backend start read `version=none` and re-fetched every alert from the last 90 days. With the 500-alert cap gone (next entry), that would be the whole window each time. The version is now saved next to the timestamps (both backends), so a full re-sync happens only when the schema really changes.
- **An agent built from source on a Docker or server install now records the commit it compiled.** These installs build from the server's own checkout, which is mounted into the backend, and the release notes said only `Built from source (windows/amd64)`. A build made before `git pull` therefore compiled the old code under the new version number with nothing to show it. The repository's `.git` is now mounted read-only (`AGENT_SOURCE_GIT_DIR`), the notes read `… at <commit>` like Render and Fly builds, and they add `(source says <version>)` when the agent version in the source differs from the version typed for the build. Re-run `deploy-server.sh` / `docker compose up -d` after pulling so the new mount applies.

## [2.10.0] - 2026-11-07

**Evidence You Can Defend.** Every verdict in this release rests on the EDR's own evidence about that exact stage of that exact run, in both directions. Achilles now credits only what the evidence proves: a stage is detected only on its own alert, never a sibling's or an alert that lists several tests' leftover files, and a SentinelOne analyst's manual mitigation is not EDR prevention. It also counts everything the evidence proves: stages an EDR killed count in the Defense Score even when the test errored, actions an EDR reports minutes later are picked up for every EDR, a renumbered ATT&CK technique still matches, and a deleted run keeps its evidence. Expect some numbers to move: per-stage and technique detection for Defender (and a little for Sophos) goes down where alerts only listed leftover files, and the Defense Score goes up where EDRs stopped stages mid-run. You can see where each number comes from in the new Outcome breakdown card, EDR tabs scoped to the hosts each EDR covers, and test pages with a briefing and per-stage fleet results.

### Upgrade notes
- **Scores move after the first enrichment passes.** Each EDR's enrichment pass re-checks stored results once within its 90-day lookback (stage-own prevention, late actions, the single-test stage rule), so the Defense Score, the Outcome breakdown, technique views and EDR tabs settle within a few 5-minute passes after the upgrade. In production data, 65 Defender and 6 Sophos stages went from Detected to their real verdict, and 38 error-coded stages started counting as protected. The SentinelOne sync re-reads stored threats once (sync version 4).
- **EDR-killed agent runs from the last 30 days are re-evaluated on the first pass after the backend starts**, with ATT&CK aliases (a SentinelOne kill tagged `T1685` now matches a test that cites `T1562.001`).
- **`DELETE /api/agent/admin/tasks/:id` returns 409 for a pending, assigned, downloading or executing task;** cancel it instead. Deleted tasks are archived in a new `deleted_tasks` table, not discarded.
- **Creating a task or schedule no longer requires `metadata.severity`;** it is still accepted.
- **Installs whose results index predates its mapping:** results that failed to reach Elasticsearch since the cyber-hygiene evidence change stay in the database. After upgrading, reset their retry count (see `backend/scripts/backfill-results.ts`) so they are sent again.
- **Render Blueprint:** `render.yaml` moves the backend from the `starter` to the `standard` plan (2 GB / 1 CPU) and sets `BUILD_NICE=15`; a starter instance was being recycled mid-build under load. Review the plan before syncing the Blueprint.
- **Agent 0.7.3** (released alongside) removes test leftovers from `C:\F0`. Build it with **Build from source** (version `0.7.3`) on each install; agents on 0.7.2 keep working.
- **`backend-serverless` (Vercel)** keeps scoring error-coded stages by exit code and has no task archive.

### Added
- **Test pages read as a briefing.** `/tests/:uuid` is a tabbed page with a persistent header: an Overview built from the test's own documentation (what it does, techniques, sources), the documents at the app's type scale, and the build and deploy panels for builders. (#726, #727)
- **Per-stage fleet results on the test Overview:** "chain stopped on X of Y hosts" for multi-stage tests and "X of Y control checks passing on N hosts" for cyber-hygiene bundles, on the same latest-basis pairs as the Defense Score (`GET /api/analytics/test-results/:uuid/stages`, backend-only). (#728)
- **Cyber-hygiene results keep their compliance evidence:** endpoint context, benchmark identity, applicability, evidence source, observation time and remediation are stored on each control result. Sophos and SentinelOne posture is evaluated centrally per endpoint where a snapshot exists; a central-only control with no evidence stays UNKNOWN instead of passing on a local service or a tenant-wide policy. (#719)
- **The SentinelOne alert drawer labels an analyst's Deep Visibility response** (*Analyst response (Deep Visibility)*, neutral, with a tooltip) where a prevention badge would be, since such a threat is not counted as SentinelOne prevention. (#750)

### Changed
- **A stage an EDR stopped now counts in the Defense Score even when the test reported an error.** When an EDR kills a stage, the test often exits with an error code (999, or Falcon's `0xE0000027`). The Executions view already labelled such a stage **Prevented** when the EDR's own alert on that stage said it killed, quarantined or blocked it, but the Defense Score, the Outcome breakdown and the error rate only scored exit codes 101/105/126/127, so the save was left out and a newer killed run could even leave an older unprotected result standing. These stages now count as protected (on the combined side, not the strict "blocked" count) in both score bases, the trend, the per-category/test/technique breakdowns and the Outcome breakdown (as Prevented). They no longer count as test errors in the error rate. Chain depth puts the chain in the bucket of the stage where the EDR stopped it, instead of calling the run inconclusive. Expect scores to rise where EDRs stop stages mid-run. The Vercel backend keeps scoring by exit code.
- **Campaigns moved from the sidebar into Tasks.** The Tasks page has three sections on its title row, **Runs**, **Schedules** and **Campaigns** (`/tasks`, `/tasks/schedules`, `/tasks/campaigns`), so they take no room from the task list. Schedules is always shown now, even before the first schedule exists, instead of a pill that appeared only once one did. Campaign runs live at `/tasks/campaigns/runs/:id`; old `/campaigns` links, including those in notice emails and bookmarks, redirect there. Deployments without campaigns (Vercel) show only Runs and Schedules.
- **Test severity is gone from the UI.** The test library is dropping the `severity` field, so the Analytics Severity filter, the severity badges and pills (test page, search, run drawer, execution detail, printed report), and the Severity column and sort in the Executions table no longer appear. An old `?severities=` link still loads and the parameter is ignored. Creating a task or schedule (`POST /api/agent/admin/tasks`, `/schedules`) no longer requires `metadata.severity`; it is still accepted. EDR alert severity is unchanged.
- **The Analytics dashboard's "Results by error type" card is now "Outcome breakdown".** It splits the latest result of each test and host into Protected, Prevented (the EDR stopped it), Detected only and Silent, so you see how deep detection goes rather than which errors occurred. Clicking an outcome in the legend opens the Executions tab filtered to that outcome, with a chip to remove the filter. Cyber-hygiene bundles are left out. Backends that don't offer the endpoint keep the old card.
- **The Tasks page shows the 7-day numbers as one line, lets you see what is behind them, and gives the list and detail the whole window.** The tiles became a line of text. **Protected** and **No verdict** open a menu of the exit codes behind the number, and choosing a row filters the task list to it (`breakdown` on `GET /api/agent/admin/tasks/grouped`; the metrics response gains `task_outcomes_7d.breakdown`). Schedules moved from a block above the filter bar into a **Schedules** pill. On a large screen the task list and the selected task's detail now fill the rest of the window and scroll independently, with pagination pinned under the list. A filtered batch's header says how many of its agents are listed (`1 of 5 agents`); a network error while filtering keeps the filter instead of clearing it; and a new `tasks(status, completed_at)` index keeps the 7-day scans behind the numbers and the filter from reading every task row.
- **Unprotected on the Tasks page opens an exit-code menu like Protected:** `Unprotected` and `Unprotected · stage ran`, each filtering the task list. (#734)
- **Render Blueprint backend plan `starter` → `standard`, with build subprocesses at lower CPU priority (`BUILD_NICE`).** Under concurrent analytics, syncs and Go builds the 512 MB / 0.5 CPU instance failed its health check and was recycled mid-build ("Build was interrupted because the server restarted"). (#721)

### Fixed
- **A stage is no longer marked Detected by an alert that lists several tests' files.** Defender's *A suspicious file was observed* alerts list every flagged file on a disk. Earlier runs leave their test binaries in `C:\F0`, so one such alert can name the binaries of four to seven different tests, and each of those tests' stages counted it as its own detection. A LockBit stage showed 22 of them, created both before the run started and after it ended. An alert whose evidence names the binaries of two or more different tests now never counts as evidence for a stage; it still counts for the test as a whole. The stage's evidence list in the Executions view leaves these alerts out too. Stages flagged before this change are checked once and lose their stage flags only when every stage alert still in the index names several tests. In production data this applied to up to 65 Defender stages (44 that ran to completion, which move from Detected to Unprotected) and 6 Sophos stages; CrowdStrike and SentinelOne alerts never name several tests. Expect Defender's per-stage and technique detection numbers to drop accordingly.
- **Deleting a task no longer erases it, and only finished tasks can be deleted.** `DELETE /api/agent/admin/tasks/:id` removed the row outright, with no record of who deleted it, and accepted a task in any status even though only finished ones were meant to be deletable. A deleted run also lost its evidence: a LockBit run that SentinelOne stopped by killing the agent was deleted from the list, and with no task row it could never be recorded as Protected. A delete now moves the task into an archive (`deleted_tasks`) with who deleted it and when, and logs it. The task leaves every list as before, but a run that failed because the agent went offline is still recorded as Protected once an EDR's alert proves it stopped the test. Pending and running tasks are refused (409); cancel them instead. The Tasks page only offers Delete on finished tasks, and bulk delete skips active ones. The Vercel backend is unchanged.
- **A SentinelOne analyst's Deep Visibility mitigation no longer counts as SentinelOne preventing a test.** When an analyst mitigates a process from a Deep Visibility hunt, SentinelOne creates a Threat whose kill starts at the same moment, so it passed the rule that only SentinelOne's own immediate response counts. It is a person responding, not the EDR stopping the test: such Threats (`initiatedBy` `dv_command`) now count as detected only, everywhere prevention is read (stage verdicts, EDR-killed agent runs, launch blocks, the SentinelOne tab). Threat documents record `initiated_by`, and the SentinelOne sync re-reads stored Threats once (sync version 4) so older ones are corrected. Threats from the agent policy and from the organization's STAR active rules still count.
- **An EDR alert that uses a newer ATT&CK technique id now matches the test's older id.** MITRE revokes techniques and reissues them under new ids (for example `T1562.001` "Disable or Modify Tools" is now `T1685`), and EDRs adopt the new ids before test libraries do. SentinelOne reported killing the agent during an Akira ransomware run as `T1685`, while the test cited `T1562.001`, so the run stayed a failed task instead of becoming Protected. Every place that matches an alert's techniques against a test's (EDR-killed agent runs, each EDR tab's technique coverage, the alert technique filters, the related-alerts lookup and the execution report's alert correlation) now treats a revoked id and the id that replaced it as one technique, using MITRE's own revoked-by data (149 pairs, generated into `attackTechniques.ts`). Affected runs from the last 30 days are converted by the first agent-kill pass after the upgrade (the pass a backend start runs looks back 30 days). Technique rows may count a few more alerts, for example `T1574.002` (DLL Side-Loading) now also counts alerts tagged `T1574.001`, which MITRE merged it into.
- **A stage an EDR stopped now shows Prevented even when the EDR reported the action after its first alert, for every EDR.** EDRs often add the action later: Defender updates an alert's remediation status (in production, a Defender "blocked" landed 23 minutes after the alert), SentinelOne adds mitigation entries, Sophos sends the remedy in a later event. Once a stage was marked Detected it was never looked at again, except for Sophos (24 hours). Every EDR now re-checks a detected stage for 72 hours, Defender now runs on the same shared enrichment pass as the other three, and an action is found even when more than five alerts match a test. Results enriched before this release are re-checked once within the 90-day lookback, so affected stages (for example error-coded stages whose Defender alert said "blocked") change from Detected to Prevented after upgrading.
- **An error-coded stage (for example exit 999) is credited as Prevented only when the EDR's alert on that stage carried the action.** The stored action could come from an alert that named only the test as a whole, such as the kill of a later stage, and was then credited to every errored stage of the run. The enrichment pass now writes `f0rtika.<vendor>_stage_prevented` (`true` when an alert naming the stage's own binary carried a kill, quarantine or block), and the console, execution report, campaigns and notice emails use it. Results without the field keep the previous rule until they are re-checked. A few stages may change from Prevented to Detected.
- **ATT&CK technique views no longer mark a technique covered because a different stage of the same chain was detected.** When an EDR alert named a multi-stage test, the enrichment pass flags every stage of that run as "the vendor saw this bundle" (`<vendor>_detected`), and the per-stage views read that flag as if each stage had been detected itself. A technique whose own stage ran without any alert could therefore show 100% protected in the technique distribution and the ATT&CK outcome matrix. A stage now counts as detected only on its own evidence: the vendor's stage match (`<vendor>_stage_detected`), or, for a single-binary test, the test's own detection. The same rule now applies to the execution activity counts and to chain depth's "EDR alerted, didn't block" (an alert must be on a stage before the block, not only on the chain). Chain-level verdicts are unchanged: the Defense Score, the Outcome breakdown and "end to end, detected" still count an alert that named the chain. Expect lower protected shares for techniques whose stages EDRs did not alert on.
- **Each EDR tab's Detected / Prevented now counts only the hosts that EDR covers, and includes the runs it stopped at launch or by killing the agent.** The tile divided by every test result in the fleet, so in an install where each EDR protects its own group of hosts, an EDR on a few hosts looked like it missed almost everything (for example 4% detected, when it detected far more on its own hosts). The tab now counts the hosts in the EDR's own host list (SentinelOne agents, Sophos endpoints) or, for CrowdStrike and Defender, the hosts that raised one of its alerts in the last 90 days, and the tile says which ("on 4 hosts with a CrowdStrike alert in 90 days"). Runs the EDR blocked at launch or stopped by killing the agent were left out of the totals; they now count as prevented, but still under no technique. The tile says "test results" rather than "executions", because a multi-stage test counts once per stage. `GET …/correlation/technique-coverage` adds `scope: { source, hosts }` and counts agent kills (`edr_terminated_vendors`) as prevented. Both backends share the query; the Vercel backend has no host lists, so it keeps counting every host and says so.
- **Test results reach Elasticsearch again on installs with an older results index.** Since the cyber-hygiene evidence change, the backend sent the whole results mapping to an existing results index before its first write. When that index had mapped a field with a different type, which happens when results were first written before the mapping was defined (for example `event.ERROR` as `integer` instead of `long`), Elasticsearch rejected the update with `illegal_argument_exception` and every result write failed. Results stayed in the task list but never reached Analytics. Now only the fields the index lacks are added, fields with a different type are logged and left as they are, and a failed mapping update no longer blocks writes. Results that failed in the meantime are kept in the database. After upgrading, reset their retry count (see `backend/scripts/backfill-results.ts`) so they are sent again.
- **The frontend Docker image builds on servers that can't reach the Alpine package mirror.** Its nginx stage ran `apk add jq`, which downloads from `dl-cdn.alpinelinux.org`. A server whose firewall allows Docker Hub and npm but not that mirror could rebuild only while Docker had the layer cached, so a new `nginx:alpine` base image broke the build (`TLS: unspecified error`, `jq (no such package)`). The entrypoint now JSON-encodes `env-config.js` values with the image's own `awk`, with the same output as `jq`, and the image installs nothing.
- **A failed test or agent build now says why, even when the build script wrote its error to standard output.** The build error only showed standard error, so a `build_all.sh` that printed its failure to standard output (often bash: an error printed inside `$(...)` just before `set -e` exits) showed only `Command failed: bash …/build_all.sh`, printed twice. The error now names the exit code (or the signal, for a build that ran into its time limit), shows the last 40 lines of standard error, or of standard output when standard error is empty, and drops terminal colour codes.

## Agent [0.7.3] - 2026-11-07

### Fixed
- **Test binaries no longer pile up on endpoints.** Orchestrators extract their stage binaries into the shared `C:\F0` (`/tmp/F0` on Linux and macOS), and almost none removed them, so the binaries of every test ever run stayed on disk. EDR file alerts then listed several tests at once, and a run the EDR killed left its `C:\F0\tasks\task-*` folder behind. The agent now removes a test's binaries (only `<test uuid>[-<control>].exe`, never its own files, logs or outputs) when the run ends. At startup it also removes run folders and test binaries left by runs that died more than an hour earlier. (#754)

### Security
- **The cleanup only deletes inside a folder the agent trusts.** `/tmp/F0` sits in world-writable `/tmp`, so a local user could create it first or point it elsewhere with a symlink. The agent cleans a folder only when it is a real directory (not a symlink or junction), and on Linux and macOS owned by root or the agent and not writable by group or others. It re-checks the folder after opening it and deletes only through that opened handle, so a path swapped in between can't redirect a deletion. (#754)

## [2.9.1] - 2026-11-02

**Security patch. Upgrade promptly.** It fixes a credential leak that affects every install: any signed-in user, including one with no role, or any `read` API key could make *Test connection* in the Elasticsearch settings send the install's saved Elasticsearch credentials to a host of their choice. This release also limits users and API keys in a Clerk organization to their own organization's agents, tasks, schedules and results, lets only administrators outside any organization change install-wide configuration, and fixes the CLI for users without an organization. One install per organization is the supported separation model; sharing one install between organizations is not supported (#715).

### Upgrade notes
- **Elasticsearch settings:** when you change the Elasticsearch URL or Cloud ID, enter the credentials again; blank fields keep the saved ones only for the same cluster. *Test connection* now needs `analytics:settings:write` (admin), like *Save*.
- **If untrusted users could sign in to your install,** rotate the Elasticsearch API key or password after upgrading.
- **Installs without Clerk organizations** (the console's default) behave as before.
- **Installs with Clerk organizations:** users and API keys in an organization see and act on only their own organization's data, and get `403` when changing agent versions, the Elasticsearch connection, index creation or agent key auto-rotation; those need an administrator outside any organization.
- **No agent release is needed;** agents stay on 0.7.2.

### Fixed
- **CLI users without a Clerk organization see their whole install again.** The CLI's device sign-in records `default` as the organization of a user who has none, and the backend took that as a real organization. Since the organization scoping of agents, tasks and schedules, such a CLI user only saw agents enrolled under `default` and was refused tasks on the others, unlike the same user in the browser. A CLI token (and an API key created through the CLI) with `default` now carries no organization, exactly like the browser session.

### Security
- **The saved Elasticsearch credentials can no longer be sent to another host.** *Test connection* (`POST /api/analytics/settings/test`) and *Save* fill blank credential fields with the saved ones, so the form can be edited without retyping secrets. That fill-in only checked for a change of connection type: a request that kept the type but named a different node URL or Cloud ID got the saved API key, username, password and CA certificate, and *Test connection* sent them to that host. *Test connection* needed only `analytics:settings:read`, which every role has (including users with no role) and every `read` API key, so any signed-in user could collect the install's Elasticsearch credentials. Saved credentials are now reused only when the request targets the saved cluster (same connection type, Cloud ID and node URL); a new target starts from the credentials the request supplies. *Test connection* now needs `analytics:settings:write`, like *Save*. `GET /api/analytics/indices` lists Achilles indices only (`achilles-*`, `archived-achilles*`), not any index pattern in the cluster. When you change the Elasticsearch URL or Cloud ID in Settings, enter the credentials again. If untrusted users could sign in to your install, rotate the Elasticsearch API key or password after upgrading. Both backends.
- **Analytics and reports show a user in a Clerk organization only that organization's results.** `/api/analytics/*` and `/api/reports/*` filtered by organization only when the request named one (`?org=`), so a user or API key in an organization that left it out read every organization's results, hosts and scores. Four lists took no filter at all (organizations, available tests, executed test UUIDs, available techniques), and archiving by run or by date moved every organization's results. Now, for a caller in an organization, a missing `?org=` means its own organization and any other value is refused (403); the four lists and both archive actions are limited to it. Results carry the organization of the task that produced them, and since the previous fix a user in an organization can only create tasks under its own, so its results always carry its own Clerk organization ID. Users without an organization are unchanged unless `REQUIRE_ORG_ISOLATION=true`, which now also rejects them here (the Elasticsearch connection settings and index management stay reachable: they are install configuration). `/defense-score/by-org` returns only the caller's own organization, and the test and technique lists of `/filter-options` are limited to it too. Not covered yet: the EDR tabs (Defender, CrowdStrike, SentinelOne, Sophos) show install-wide alerts, and their correlation views (Defense Score against the EDR score, technique coverage, detection rate) still combine every organization's results. If you turn on Clerk Organizations on an install that already has results, users who join an organization see only results produced under it from then on; earlier results stay visible to users without an organization. Both backends.
- **Only administrators outside any organization can change install-wide configuration.** Agent versions are shared by the whole install: every agent updates to the newest version registered for its platform. Registering, uploading, building or deleting a version only checked the role, so an administrator (or `admin`-scope API key) in one Clerk organization could register a binary that every organization's agents installed on their next update check. The same applied to the Elasticsearch connection (where every organization's results go), index creation and agent key auto-rotation. These writes now return `403` for a user or API key in an organization; reads stay available, and organizations still update their own agents. Users without an organization keep this access, also with `REQUIRE_ORG_ISOLATION=true`. Installs without Clerk organizations are unaffected. Both backends.
- **Users and API keys in a Clerk organization are limited to their own organization's agents, tasks and schedules.** The agent, task and schedule admin routes refused an `org_id` that wasn't the caller's, but a request that left `org_id` out, or named a row by id, was not checked. So a member of one organization could list every organization's agents, read, cancel, retry, delete or annotate another organization's tasks, read, change or delete its schedules, and create tasks for its agents. That included shell commands for an `admin`-scope API key, because no task or schedule creator checked that the target agents belonged to the request's organization. Now, for a caller in an organization: lists and fleet metrics cover its own organization only; another organization's task or schedule is "not found" (404), as if it didn't exist; and every agent a task (test, batch, command, update, uninstall) or schedule targets must belong to the caller's organization, or the request is refused with 404 `Agent not found` and nothing is created. Users without an organization (single-organization installs, which is how the console runs today) see and do what they did before, unless `REQUIRE_ORG_ISOLATION=true`, which now also rejects them on these routes. Also for a caller in an organization: every `org_id` a request supplies must be its own (a query `org_id` used to hide a different body `org_id`, which let a new schedule be filed under another organization); retrying a task or pausing/resuming a schedule is refused when its agent is in another organization, so rows recorded before this fix can't be re-armed; and another organization's agent by id is a 404 `Agent not found`, like an unknown id, instead of a 403 that confirmed it exists. The fleet-health MTBF figure is limited to the organization too, and a filter by organization no longer fails with `no such column: a.org_id`. Installs that mix users with and without an organization: tasks a user without an organization creates are recorded under `default`, so users in an organization no longer see them. Both backends.

## [2.9.0] - 2026-11-01

**Performance & Scale.** This release is about growing agent fleets on small instances. On a backend capped at 0.5 CPU / 512 MB (the smallest hosted instance size), 3,000 simulated agents run at p95 3 ms, and restarting the backend with all of them connected marks none offline; before, agents started dropping offline after every deploy at about 110 agents. On live installs, an agent poll went from 728 ms to 2–3 ms, selecting a run in Executions from three requests of 1.2–1.8 s to one of 370 ms, and the Secure Score trend loads ~80× less data. Also in this release: SQLite retention, paced test-binary handouts, Elasticsearch indices that stay green on single-node clusters, rate limits that no longer throttle agents behind one NAT, and CrowdStrike and Sophos alert correlation through process lineage. Reproduce the capacity numbers on your own hardware with `backend/scripts/load/agent-fleet-sim.ts`.

### Upgrade notes
- **First start after upgrading:** each agent's next request runs one bcrypt check to record its key digest; after that, restarts cost nothing. Small fleets finish in seconds; about 1,000 agents on half a CPU take ~6 minutes, during which some may briefly show offline. Upgrade large fleets off-hours.
- **Existing Elasticsearch indices** keep their replica setting. Run the one-time `_settings` command under *Fixed* to turn a single-node cluster green.
- **Daily write-index rollover** creates an index per testing day. On small or shared clusters choose **Monthly** or **None** in Analytics settings.
- **New optional settings** (safe defaults): `TASK_OUTPUT_RETENTION_DAYS` (90), `AGENT_EVENT_RETENTION_DAYS` (90), `AGENT_DOWNLOAD_BUDGET_MB_PER_MIN` (1500), `ES_TIMING_LOG`.
- **Known limitation:** *Update All* agent updates aren't paced yet (#703); on large fleets, update in batches.
- **No agent release is needed;** agents stay on 0.7.2. Rolling back to 2.8.0 keeps agents authenticating: their bcrypt key hashes are untouched.

### Added

- **Agent fleet load test.** `backend/scripts/load/agent-fleet-sim.ts` simulates N agents at the real poll and heartbeat cadence against a backend and reports per-minute latency, errors and agents silent past the 180 s offline threshold. `--seed-only` seeds a fresh database and refuses `~/.projectachilles` or any database holding real agents. The README has the measured results and how to cap the backend like a small hosted instance. (#697)
- **Elasticsearch time per API request.** Every API response that queried Elasticsearch carries a `Server-Timing` header (number of calls, time spent waiting for them, and the `took` Elasticsearch reports), and the backend logs one `[es-timing]` line for it. The gap between the wait and `took` is network and connection setup, which tells a slow query apart from a distant cluster. Set `ES_TIMING_LOG=off` to drop the log line. Both backends.

- **Old task output and agent events are pruned.** The SQLite database grew without bound: every task result keeps its full stdout (about 15 KB each) and every agent logs about ten events a day. Hourly, finished tasks older than `TASK_OUTPUT_RETENTION_DAYS` (default 90, `0` disables) lose their stdout, keep the last 400 characters of stderr, and lose each stage's `details`. Test results are compacted only once they are in Elasticsearch; agent update and uninstall output, which never goes to Elasticsearch, is compacted after the window too; admin shell-command (`execute_command`) output is never compacted, because it is audit-relevant. The exit code, error, EDR-kill marker and per-stage results stay, so verdicts and the campaign matrix do not change, and the Tasks page notes when the output was removed. Agent events older than `AGENT_EVENT_RETENTION_DAYS` (default 90) are deleted, except each agent's latest went-offline event, so an agent that has been offline longer than the window is not reported as going offline again. A failure in one job no longer skips the other. The file does not shrink, but freed pages are reused. Backend only.
- **Test binary handouts are paced.** When a schedule or Run Now targets many agents, every agent used to download its test binary within one poll window, a burst that could exceed the agent's download timeout on a small instance. The backend now hands out test binaries at a per-minute budget (`AGENT_DOWNLOAD_BUDGET_MB_PER_MIN`, default 1500 MB, `0` = unlimited); agents over the budget get "no task" and retry at their next poll. Agent update tasks are not paced. At the default, a 30-minute pre-execution notice pickup window covers about 2,600 agents with a 17 MB binary (about 1,100 with 40 MB); raise the budget or the window for more. Backend only.

### Security

- **Failed agent authentication is limited per IP.** A request with a random `ak_` key and a made-up `X-Agent-ID` costs the backend one bcrypt cost-12 compare (about 0.2–0.5 s of main-thread CPU), and nothing limited such requests per IP: the agent device limiter is keyed on the client-chosen agent ID, so changing it on every request escaped it, and the CLI and UI limiters skip agent device routes. The backend now counts, per IP, authentication failures from agent IDs it doesn't know, at the moment it finds the ID is unknown; after 60 in a minute, further agent requests from that IP get 429 "Too many failed agent authentication attempts" (with `Retry-After`) before any bcrypt work, until the minute is over. Nothing else counts: successful requests, requests still in flight (such as long binary downloads) and failures by enrolled agents (decommissioned, stale key, clock skew; already capped per agent) never do, so agents behind one NAT aren't throttled by their neighbours. The 401 response is unchanged. Backend only.
- **Case-variant admin paths no longer skip the dashboard rate limit.** The global UI limiter skipped agent device routes by a case-sensitive path check, so a Clerk session calling `/api/agent/ADMIN/...` (Express routing is case-insensitive) bypassed its per-user budget. The UI and CLI limiters now share one case-insensitive device-route check. Backend only.
- **Agent API keys are no longer sent to Clerk.** Clerk's Express middleware treats a Bearer token that starts with `ak_` (Clerk's own API-key prefix) as a Clerk API key and verifies it with `POST api.clerk.com/api_keys/verify`, and it can't be configured not to. Agent keys use the same prefix, so every agent poll and heartbeat sent the agent's key to Clerk, adding ~140 ms each. Clerk now only sees JWT-shaped Bearer tokens (session and CLI tokens); for any other Authorization header the request is signed out to Clerk and the header is passed on unchanged to the agent / API-key authentication. Both backends.

### Fixed
- **Agents behind one IP are no longer throttled by the CLI bearer rate limiter.** Agent requests (`Bearer ak_…`) counted against the 60 requests/minute per-IP budget meant for CLI tokens, so more than about 20 agents behind one office NAT, proxy or VPN got 429 on heartbeat and poll and were marked offline after 180 s. Agent device routes (`/api/agent/*` except `/api/agent/admin/*`) now skip that limiter; they keep their own per-IP-and-agent limiter, and `ak_` tokens on any other path are still counted. Backend only.
- **New Elasticsearch indices no longer leave an unassignable replica on single-node clusters.** Achilles created its indices without a replica setting, so Elasticsearch used its default of 1 replica; on a one-node cluster that replica can never be assigned (the cluster stays yellow, and the shard count and heap grow with every index). All Achilles indices (results, archive, Defender, CrowdStrike, SentinelOne, Sophos, risk acceptance) are now created with `index.auto_expand_replicas: 0-1`: no replica on one node, one replica when a second data node exists. Clusters that reject the setting (Elastic Cloud Serverless) get the index without it. The Write index rollover setting now warns that Daily costs memory on small clusters. Both backends. Indices that already exist are not changed by this release; to fix them, run this once in Kibana Dev Tools:

  ```
  PUT achilles-*,archived-achilles*/_settings
  {"index.auto_expand_replicas":"0-1"}
  ```

  or with `curl`:

  ```bash
  curl -X PUT "$ES_URL/achilles-*,archived-achilles*/_settings" \
    -H "Authorization: ApiKey $ES_API_KEY" -H 'Content-Type: application/json' \
    -d '{"index.auto_expand_replicas":"0-1"}'
  ```
- **Auto-resolve says why a pass failed.** When SentinelOne refused to resolve alerts (HTTP 403: the API token's user had the Viewer role, which can't change incident status), the backend logged only `errors=1` and the settings card showed nothing. The Defender, CrowdStrike, SentinelOne and Sophos auto-resolve cards now show the last pass's errors: the counts, the first error and how many more there are. SentinelOne and Sophos also log the errors (up to five per pass) next to the count, as Defender and CrowdStrike already did.
- **Sophos XDR detections raised on a process a test started now correlate.** A detection's main entity list names only the process it fired on (`cmd.exe`, `powershell.exe`, `rundll32.exe`). The test's stage binary that started it is listed in the detection's `source_entities`, which the sync didn't request. On a live tenant, a blocked LNK, a headless-conhost launch and a rundll32 CPL launch matched no stage. The sync now reads the File source entities into the evidence, and stage attribution takes the stage binary. The Sophos sync version moves to 2, so the next poll clears the checkpoints once and backfills, and existing detections correlate on the following pass. The SIEM↔XDR merge is unchanged on the live capture.
- **One malformed stage no longer fails the whole related-alerts batch.** `POST …/correlation/alerts-for-tests` rejected the entire Executions row with a 400 when any stage failed validation (how the #678 long-label bug blanked every stage). Each stage is now validated on its own: an invalid one comes back as `null` with its reason in `errors`, and the other stages are still answered. A missing or empty `items` list, or more than 100 items, is still a 400.
- **A failed related-alerts lookup no longer reads as "No related alerts".** When the alert request for a run failed (an HTTP error, for example), the run drawer showed the same text as a run with no alerts, and the failure was remembered until the page was reloaded. The drawer now says "Couldn't load <EDR> alerts. Select the run again to retry." in the vendor's section and in a stage's EDR evidence. Only successful lookups are kept, so selecting the run or stage again asks again.
- **The Secure Score trend loads ~80× less data.** Each daily Secure Score document also stores every control's score, and the trend query (Dashboard, Analytics, the Defender tab and the Defense vs Secure Score chart) fetched whole documents: 588 KB for 30 days on a live tenant, against 7 KB for the four fields it uses. With the cluster far from the backend that transfer took over a second. Both Secure Score readers now request only their fields. Both backends.
- **CrowdStrike auto-resolve closes alerts again.** Every `PATCH /alerts/entities/alerts/v3` failed with HTTP 400 "failed to read and parse request", because the status and comment were sent as top-level `update_status` / `append_comment` keys. The v3 API takes them as `action_parameters: [{ name, value }]` (CrowdStrike's Swagger reference and FalconPy). Nothing was ever closed in Falcon while the mode was **Enabled**. Once you upgrade, the next pass closes up to 30 correlated alerts, and later passes work through the rest. Both backends.
- **Runs whose test lists long-form technique labels show their EDR alerts again.** The new batch related-alerts route rejected any technique longer than 50 characters, and some tests list labels like `T1562.001 (Impair Defenses: Disable or Modify Tools)` (52). One such label returned 400 for the whole run, so every EDR section read "No related … alerts" even when alerts were correlated. Techniques now get the same 300-character limit as the other fields.
- **Selecting a run in Executions asks each EDR once, not once per stage.** The related-alerts panel fetched every stage of the selected run separately for every configured EDR (Defender, CrowdStrike, SentinelOne, Sophos), each lookup up to three searches in a row: about 80 requests for a 40-control bundle with two EDRs. A new `POST …/correlation/alerts-for-tests` per vendor answers all stages with one Elasticsearch `msearch` per fallback tier, and the lookup no longer repeats its technique-plus-host search as a third tier (same query, always the same empty answer). The console falls back to per-stage requests on backends without the new route.
- **The Analytics filter dropdowns load with one request.** The page asked ten `available-*` endpoints for its filter lists, each a separate Elasticsearch query; with the cluster far from the backend they all paid the round trip and most needed a new connection. `GET /api/analytics/filter-options` returns all ten lists from one query (the old endpoints still work). Both backends.
- **CrowdStrike alerts raised on a process a test started now correlate.** Tests act through Windows binaries, so most behavioural Falcon alerts fire on `cmd.exe`, `powershell.exe` or `conhost.exe`. The test binary carrying the test UUID is that process's parent or grandparent. The sync kept only the triggering process, so those alerts matched no test. It now also stores the parent and grandparent file names and paths that Falcon sends with every alert. Stage attribution takes the nearest stage binary. The alert sync version moves to 3, so the next poll re-reads the last 90 days once and existing alerts correlate on the following enrichment pass. Both backends.
- **A standalone test's run drawer shows its EDR alerts.** The drawer listed only stage-attributed alerts, and a standalone test has no stages and no bundle-level section, so a correlated alert (the test binary's own) was hidden behind "No stage-specific … alerts. See the bundle-level alerts above." Standalone runs now list every correlated Defender, CrowdStrike, SentinelOne and Sophos alert.
- **The Analytics dashboard loads its data once, and the EDR cards no longer wait for it.** Each EDR's "configured" check answers just after the page opens, and that re-ran all 13 dashboard requests, so every load queried Elasticsearch twice. The Defender, CrowdStrike, SentinelOne and Sophos summaries now load on their own, in parallel with the dashboard instead of one after another once it finishes, and only reload when the date range changes, not on every filter change.
- **Agent requests no longer cost a bcrypt check each, even after a restart.** The backend remembered a verified agent key in memory for only 30 seconds, the agent's poll interval, so nearly every `GET /api/agent/tasks` re-ran a cost-12 bcrypt compare: about 0.7 s on a half-CPU instance, in slices that held up every other request for up to ~100 ms. After each restart or deploy every agent's next request ran one at the same moment, and a few hundred agents could hold up the event loop long enough to be marked offline. The backend now stores an HMAC-SHA256 digest of each proven agent key in a new `agent_key_digests` table (with a write-through copy in memory), keyed by and bound to the key hash it was checked against, so a poll needs no bcrypt and a restart costs one SQLite read per agent. A newly enrolled agent's digest is recorded at enrollment, and requests that arrive together with the same key share one bcrypt compare. The digest is never used while a key rotation is pending, and a replaced key or a deactivated agent still takes effect within 30 seconds. `agents.api_key_hash` is unchanged, so rolling back to an earlier release is safe.
- **A section that kept failing to load in one browser now repairs itself.** nginx sent the year-long `immutable` cache header on 404 responses too, so a browser that once asked for a code chunk an instance did not have (while a deploy switched instances) kept that 404 and never asked again: every page importing the chunk failed in that browser, reloads included. Missing chunks now get a `no-store` 404, and before reloading, the console re-downloads any cached chunk in the failed page's imports that isn't JavaScript, which repairs browsers already affected. On Vercel, a missing chunk returns 404 instead of the app's `index.html`.
- **A failed page load after a deploy no longer leaves the console on an error page.** When a section's code chunk fails to load, the console reloads itself to pick up the current build. It allowed one reload per 15 seconds, so a second failure right after the reload stopped on "Something went wrong", and its Try Again button could not recover (the failed import is kept until the page reloads). The console now reloads up to twice a minute, and the error page's button for this error is **Reload page**, which does a full reload.
- **No more error-page flash while the console updates itself.** During that automatic reload the console briefly showed "Something went wrong: Cannot read properties of undefined (reading 'default')" until the new page arrived, most visibly on hosted installs after each frontend deploy. It now shows "Updating to the latest version…" until the reload finishes.
- **The Defender tab's top-controls card makes one request instead of ten.** It asked `/controls/correlation` once per listed control, so every Defender tab load sent ten requests in the same second on top of the other tiles. It now calls the new `GET /api/analytics/defender/controls/correlations` (up to 20 controls, one Elasticsearch `filters` query with the same clauses, so each count is unchanged). The single-control route stays. Both backends.
- **The EDR analytics tabs (Defender, CrowdStrike, SentinelOne, Sophos) reuse one Elasticsearch connection.** Every request on those tabs built a new Elasticsearch client, so each one paid a DNS lookup, TCP connect and TLS handshake (about 165 ms to Elastic Cloud from a distant site, against 1–3 ms for the query itself) and stalled for seconds whenever the network dropped one; the clients were never closed. They now share one kept-open client, rebuilt when the analytics connection settings change (the old one is closed a minute later). The auto-resolve status and receipts routes, posture tiles and the campaign/notice EDR lookups use it too. (#668)
- **A brief DNS or connection failure no longer fails a whole Sophos sync.** The Sophos client retried HTTP 429 and 5xx responses but not network errors, so one slow DNS answer for `id.sophos.com` or `api.central.sophos.com` failed the poll with "whoami: fetch failed". Failures before the request is sent (DNS, refused, connect timeout) are now retried on the same backoff for every method; a connection dropped mid-request is retried only for reads. The final error names the host. (#667)
- **"Sophos sync failed" clears once a later sync succeeds.** An error from the steps before the alert, SIEM and XDR pulls (such as whoami) stayed on the Sophos tab until the backend restarted, however many syncs succeeded after it. SentinelOne had the same problem when its `threats` source was turned off. (#667)
- **Network errors say what failed.** The Sophos and SentinelOne sync status showed only "fetch failed"; it now adds the system error, for example `fetch failed (EAI_AGAIN: getaddrinfo EAI_AGAIN id.sophos.com)` for a DNS timeout or `SELF_SIGNED_CERT_IN_CHAIN` for TLS inspection. (#667)

### Changed
- **Render can be deployed from GitHub Actions.** Render's "After CI checks pass" auto-deploy waits on the commit's combined status, so an unrelated failing status (a rate-limited Vercel preview) held four merges off a hosted install with no error shown. `.github/workflows/deploy-render.yml` deploys each Render service through its deploy hook once `CI` passes on `main`, pinned to the tested commit and limited to services whose files changed. Opt-in: add the `RENDER_DEPLOY_HOOK_BACKEND` / `RENDER_DEPLOY_HOOK_FRONTEND` secrets and turn Render's auto-deploy off; without them it does nothing. See the Render guide.
- **The execution report names the organization from the console identity.** The cover, the scope table and the page headers print the full name saved in Settings → General, then `CONSOLE_ORG_NAME`, then `ORGANIZATION_NAME`, so a name set in the console no longer needs a redeploy to reach the PDF. A saved identity replaces the environment values, as it does in the console. Names are still cut to 56 characters in the report. `backend-serverless/`, which has no console identity, keeps reading `ORGANIZATION_NAME`. (#666)

## Agent [0.7.2] - 2026-10-31

### Security
- **`--install` refuses an agent folder a non-administrator created, and locks it before writing anything into it.** Any signed-in Windows user can create `C:\F0` and, as its owner, keep `WRITE_DAC` over it, so they could swap the binary the service runs as SYSTEM. Before enrolling (`--enroll --install`) and again before placing the binary, the agent refuses a `C:\F0` that is a link or junction or isn't owned by SYSTEM or Administrators (on Linux and macOS, an `/opt/f0` not owned by root), applies the agent's folder lock, checks the owner again, and fails instead of warning. A binary already in place with an untrusted owner is rewritten as a new file, and the installed binary's owner is set to Administrators. These are the checks the Windows enrollment command has run since platform 2.8.0. (#652)

### Fixed
- **`--install` puts the agent in `C:\F0` (Windows) or `/opt/f0` (Linux, macOS).** The service ran the binary from wherever `--install` was run, and an elevated PowerShell starts in `C:\Windows\System32`, so an agent could run outside the per-rule ASR exclusion, the folder lock and every exact-path EDR rule. `--install` now copies the running binary to `C:\F0\achilles-agent.exe` / `/opt/f0/achilles-agent` and registers the service from there. The copy goes through a temporary file checked against the source's SHA-256; if the swap fails, the previous binary is put back, and if the copy fails, nothing is registered. The file that was run stays where it is. `--install` on its own re-registers an enrolled agent without enrolling it again. At startup the agent logs a warning when it runs from anywhere else; it never moves itself. On Linux a re-install restarts the service, and on macOS it unloads the old plist first, so the new binary takes over. (#652)
- **`--install` run from an agent binary with an untrusted owner told operators to delete the binary the service runs.** The binary is rewritten as a new file, and `--install` printed that `C:\F0\achilles-agent.exe` "is no longer used and can be deleted". On Windows it also waited 10 seconds and left `achilles-agent.exe.replaced` behind. It now prints "Rewrote … as a new file", and the agent deletes the leftover file when it starts. (#663)

### Changed
- **Exit 260 is described as "blocked before execution by an EDR/AV or app control"**, not as a Defender ASR block only, because an EDR's static or ML prevention denies process creation the same way. The result text says the console counts the run as Protected when a connected EDR's own alert confirms the block, and keeps the ASR remediation. (#655)
- **The ASR hints in the exit-260 reason and the update-rollback message recommend excluding the `C:\F0` folder from rule `01443614` only**, instead of `C:\F0\tasks` or the agent binary path. That one exclusion covers the agent, its task folders and the stage binaries multi-stage tests extract into `C:\F0`. (#612)

Agents update to 0.7.2 as usual. Self-update never moves an agent, so an agent installed outside `C:\F0` stays there until `--install` is run from the new binary; see Endpoint Prerequisites → *Agent outside C:\F0*.

## [2.8.0] - 2026-10-30

### Added
- **Console identity: an organization code, name and colour on every page.** Operators who work across several Achilles installs could not tell the consoles apart, and ran tests or changed agents in the wrong one. Admins now set a code (e.g. `ACME`), an optional full name and a colour in **Settings → General** (live preview). The browser tab title and favicon, a sidebar plate, a thin top ribbon, every page header, the mobile top bar and the CLI authorization card show it. Env fallback: `CONSOLE_ORG_CODE`, `CONSOLE_ORG_NAME` (else `ORGANIZATION_NAME`), `CONSOLE_ORG_COLOR`. With no code set the console looks as before. Backend-only (`consoleIdentity: false` on Vercel hides the tab).
- **Day-before advance digest for pre-execution notices.** Each organization gets one email at 09:00 (in a configurable digest timezone) listing every scheduled run due the next day: test, techniques and tactics, endpoints and window. Randomized schedules show only the day's window, never the per-host times. The digest is informational: it never holds, delays or releases a test, and the test-day notice is unchanged.
- **Randomized timing for one-off (Once) schedules.** A Once schedule can now run the fleet together at one random time on the chosen date, or each endpoint once at its own random time (the schedule shows Completed after the last endpoint's turn). The window is weekdays 09:00–17:00 and all day at weekends, in the schedule's timezone; a date whose window has passed is refused with `400`. Existing Once schedules are unchanged. Not offered on Vercel.
- **Easier agent tagging.** Agent rows show their tags (remove with ×), **+ tag** opens a label menu with suggestions, and the selection bar's **Tags** menu edits many agents at once, with group counts and Undo. The tag filter now matches exact tags.
- **Tasks: who requested each task, task type pills, and copyable output.** The task details show **Requested by** (the person or API key behind the task); the list opens on **Security tests**, with pills for the other task types, so agent-update batches no longer bury test runs; STDOUT/STDERR have a Copy button.

- **A test an EDR blocks at launch now counts as Protected, when the EDR's own alert proves it.** When CrowdStrike, SentinelOne or Sophos blocks a test binary as it starts (static or ML prevention), Windows refuses to start it and the agent reports exit `260`, which was always inconclusive because Defender ASR produces the same code. After every EDR poll a new pass looks for a prevention alert (quarantined, process killed or blocked) on the same host that names the run's own task folder (`C:\F0\tasks\task-<task id>-<n>\`) or the test's `<uuid>.exe` within the correlation window, and rewrites that `260` result in place as `126` Protected, credited to the EDR, with the original code and the proving alerts kept in `f0rtika.launch_block`. Defender alerts never count (an ASR prevalence block is exactly what `260` is for). It counts in the Defense Score for the test but never for a technique (technique coverage, ATT&CK matrix, report technique/tactic counts, vendor detection rate and overlap all leave it out), multi-stage tests join their bundle pair, and chain depth counts them as blocked at stage 1. Executions shows "Blocked before it ran by <EDR>" with the proving alerts, campaign evidence names the EDR, and the proving alerts are linked to the test so auto-resolve can resolve them. An alert proves at most one run: it gets a receipt naming that run, and an alert that only names the binary never goes to a `260` run when another run of the test on that host is as near. Results from the last 90 days are reconciled after the upgrade. These whole-test results are not in the SB-PC-2026-001 export, which reads only per-control stage documents. Known limitations: the Tasks page (rows and 7-day tiles) keeps the agent's raw result (Not run), and a Finished email sent before the next EDR poll still shows the run as not run (there is no Finished-email hold for `260`). Backend-only: `backend-serverless/` is unchanged.
- **EDR integrations check their Elasticsearch access on Save and Test.** Saving Defender, CrowdStrike, SentinelOne or Sophos now checks the Elasticsearch API key and creates the integration's indices before it reports the result. If the key is missing a grant, the integration is still saved and its Settings card shows a red **Saved, but not syncing** notice naming each missing privilege and index (including `write` on the results index, which the verdict flags need). The notice re-checks once a minute and clears on its own once the key is fixed. **Test Connection** runs the same check read-only; env-var credentials are checked at startup. Previously a key without the grants saved fine and the sync failed silently in the background. New `GET /api/integrations/edr/:vendor/elasticsearch`; save responses gain an `elasticsearch` field.
- **Sophos Central integration.** Connect one Sophos tenant credential (Service Principal Read-Only for sync and posture; Service Principal Management or Super Admin only for auto-resolve writes) and Sophos counts everywhere the other EDRs do: Executions, stage verdicts, campaigns evidence, notice emails, the execution report, SB export and the Defense Score. Sources: Common Alerts (90-day first backfill), SIEM events (Sophos keeps 24 hours, so a gap shows a warning with the exact missing period), and XDR detections over GraphQL with a REST v1 fallback (the only source of ATT&CK techniques; tenants without XDR still get alerts, SIEM prevention evidence and posture). One row per Sophos detection; Prevented means Sophos' own automatic response (remedy items, legacy cleanup within 15 minutes), a failed cleanup or an XDR detection is detected only. The Sophos Analytics tab shows the Achilles average of the Sophos Health Check scores (30 days of history imported, then a snapshot every 6 hours), endpoint health, policy deviations, and critical findings when a Sophos allow-list entry matches the Achilles signing certificate or an exclusion covers `C:\F0` / `/opt/f0` or the agent. Opt-in auto-resolve (dry run, then on) acknowledges matched alerts and resolves matched XDR detections as `TRUE_POSITIVE_BENIGN` after re-checking Sophos, never sending clean, allow-list or isolation actions. Achilles stays within 50 of the tenant's 100 requests per minute. Backend-only (`GET /api/capabilities` reports `sophos: false` on Vercel). With `REQUIRE_ORG_ISOLATION=true` every Sophos write route is 403 from the UI; use `SOPHOS_CLIENT_ID`, `SOPHOS_CLIENT_SECRET`, `SOPHOS_PERMISSION_MODE` and `SOPHOS_LABEL`.
- **Endpoint Prerequisites: Sophos install fails behind TLS inspection.** A troubleshooting item for a Sophos Central installer that exits `1` within seconds with `PrecheckFailed` after an SSL certificate validation error: a firewall's SSL/TLS inspection re-signs Sophos traffic, and Sophos pins its own chain. Exempt the Sophos domains from TLS inspection (not just allow-list them) and keep the exemption, since the endpoint reports over the same connections.
- **CrowdStrike Falcon section in the Endpoint Prerequisites guide:** add nothing by default; a Falcon block of a test binary (exit `260`, Machine Learning detection on the test) is a result, not a reason for an exclusion. Only if Falcon convicts the agent file itself: one exact-file ML exclusion for the agent (detections and preventions only, Achilles host groups only) or an IOC Allow by SHA-256 per agent version, with a list of exclusions (sensor visibility, certificate, `C:\F0` folder, agent as parent) that would exempt every test. Unverified Falcon behaviour is marked pending validation.
- **Sophos Intercept X section in the Endpoint Prerequisites guide:** add nothing by default; allow the agent by SHA-256 (never by certificate) only if Sophos convicts the agent file, with a list of exclusions and allows that would exempt every test. Statements about Sophos runtime behaviour are marked pending validation.
- **SentinelOne section in the Endpoint Prerequisites guide:** add no SentinelOne exclusion of any kind for ProjectAchilles. SentinelOne applies a path exclusion to every threat group rooted at the excluded file, and every test's process tree starts at the agent, so even an exact-file Suppress Alerts exclusion on the agent would exempt the tests; certificate, hash and `C:\F0` exclusions are ruled out too. The section explains what a SentinelOne kill of the agent looks like (agent restarts, run recorded as Protected with stages unknown once the alert syncs), the recommended policy set-up, and troubleshooting. Unverified SentinelOne behaviour is marked pending validation.
- **Endpoint Prerequisites guide.** A new wiki page (Deployment → Endpoint Prerequisites) collects what an organization sets up on Windows endpoints before the first test: the code-signing certificate and how to get its public part onto endpoints (Intune or GPO), the per-rule Defender ASR exclusion for `C:\F0` (prevalence rule `01443614` only), the `C:\F0` folder lock it relies on, WDAC/AppLocker publisher rules, EDR expectations, and a pilot verification checklist. It also states plainly what code signing does and doesn't get past.

### Changed
- **Tasks show the security-test outcome instead of Failed.** A finished test showed FAILED with a red ✕ for any non-zero exit, although `126` means protected and `101` is a valid Unprotected result. Task rows now show the outcome (Protected, Unprotected, Not run, Test error); the Tasks tiles and the dashboard's cadence line and failed-tasks chip count 7-day test outcomes with the same rules, so an EDR-killed run no longer counts as an agent failure and an empty window no longer reads 0%.
- **Quieter attention indicators.** The dashboard's full-width amber "Needs attention" banner, and the Agents page attention and outdated-agent banners, are rows of small clickable count chips; outdated agents are counted fleet-wide.
- **Enrollment and dialogs.** Install commands sit in per-platform tabs, the CrowdStrike and SentinelOne logos are brighter, dialogs are lifted off the page, and the older form kit (settings dialogs, Enroll agent, Create Task, Settings → Agent) now uses the console's type scale and controls.
- **The SB-PC-2026-001 export lists every technique a stage executes, and the alert techniques next to them.** `techniques` now holds the result's own technique plus every technique the test library declares for that stage in its info card heading (`### Stage 1 — … (T1059.001, T1562.001, T1112)`), so the LockBit export meets the bulletin's per-objective minimums (two techniques for objectives 1 and 2, T1486 plus one recovery-inhibition technique for objective 5). The list is read from the library when the export is generated, so past runs get it too; a test without the heading keeps its single technique. A new additional field, `detectedTechniques`, lists the ATT&CK techniques on the alerts that named the stage's own binary, for each EDR that detected that stage (the bulletin accepts additional fields and doesn't evaluate them). The library's Browser metadata gains `stages[].techniques`.
- **Launch-blocked runs explain their result code.** A run Achilles changed from the agent's 260 to 126 because an EDR's own alert proved the block now says so under the result code ("Agent reported 260 (BlockedPreExecution); set to 126 by the EDR's alert"), and its evidence lists the alert itself (severity, action, title, time and console link) instead of the raw alert id once the run's alerts are loaded.
- **Exit 260 is described as "blocked before execution by an EDR/AV or app control"**, not as an ASR block only, in the console, campaign and email reasons and the agent's own result text (the agent wording ships with the next agent release).
- **The recommended ASR exclusion is now the `C:\F0` folder, for rule `01443614` only**, replacing the agent-binary-only exclusion. No certificate satisfies that rule, so it blocked every test as well as agent updates; the folder lock in agent 0.7.1 and the bootstrap script makes the folder exclusion safe. Docs and the agent's exit-260 / update-rollback hints now say so.

### Security
- **Dependency updates for advisories published on 2026-10-30.** `node-forge` 1.4.0 → 1.4.2 in both backends (PEM-decode ReDoS, PKCS#12 MAC forgery with a zero iteration count, TLS record denial of service, X.509 basicConstraints bypass; it also fixes the RSA PKCS#1 v1.5 signature flaw that was allow-listed as unfixed, so the audit allow-list is now empty), `follow-redirects` 1.16.1 → 1.16.2 in every package (credentials could follow a cross-realm redirect), and `joi` 17.13.8 → 17.13.9 in the wiki build (email-validation denial of service).
- **Enrollment tokens are scoped to the caller's organization.** An admin of one organization could list and revoke another organization's enrollment tokens; the token list and revoke routes now only see the caller's own.
- **Pre-execution notice errors no longer show recipient addresses to readers without `integrations:read`.** A delivery error can name the addresses the mail server refused (`not accepted: a@corp, b@corp`). The notices routes and the grouped task list, which analysts and read-scope API keys can call, now return a redacted error (`2 recipients not accepted`, `delivery failed`) unless the caller has `integrations:read`.
- **SentinelOne client no longer follows HTTP redirects, and a changed console URL no longer reuses the saved API token.** Requests to the console now use `redirect: 'manual'`; a 3xx is an error, so the `Authorization: ApiToken` header can't be replayed to a host outside the `*.sentinelone.net` / `*.s1gov.net` allowlist and SSRF check (the `Location` value is not echoed). Error bodies are redacted of the token before truncation. Saving settings with a different `base_url` and no new `api_token` now returns `400` (enforced in both the route and the settings service), matching Test Connection.
- **Some test-library tests installed an unconstrained "F0RT1KA Security Testing Framework" root CA into `LocalMachine\Root`** on the endpoints where they ran (thumbprint `CAE0B62C1BEB703F5A2C34BC841E806D6AC8F3B4`). The install code has been removed from the test library; the Endpoint Prerequisites page explains how to find and remove the root across a fleet.
- **The Windows enrollment command refuses a `C:\F0` that a non-administrator created, and locks it before downloading the agent.** Any signed-in user can create `C:\F0`; as its owner they could swap the agent binary between the download and `--install`, and the service would run theirs as SYSTEM. The command (one script block that stops at the first error) now: refuses an existing `C:\F0` that is a link or not owned by SYSTEM/Administrators; sets owner Administrators and the agent's SID-based lock; refuses links or foreign-owned items directly inside; deletes any old binary so the download is a new file inheriting the lock. **With the next agent release** `--install` does the same before enrolling (refuses a foreign-owned `C:\F0` or non-root `/opt/f0`, locks, re-checks the owner, and fails instead of warning), rewrites a binary in place that has an untrusted owner, and sets the installed binary's owner to Administrators.

### Fixed
- **Coloured borders render again.** Since the f0 restyle every coloured border in the console (active nav item and pills, status badges, destructive buttons) drew as the plain default border, because one unlayered CSS rule overrode the Tailwind border-colour utilities.
- **SentinelOne is in every EDR vendor list.** Each list (notice EDR context, report default vendors, verdict flags, settings and index maps) now derives from one vendor registry, `backend/src/services/outcomes/vendors.ts` and its frontend mirror (a parity test diffs the two), so a list can no longer miss a vendor and show its detections as undetected, as happened to SentinelOne in the notice EDR context and the report's default vendor list.
- **SentinelOne detection alerts on a tool a test drops now correlate with the run.** When a stage drops a tool under a fixed name (for example `C:\F0\tailcat.exe`) and a STAR rule fires on it, the alert's source and target processes are the tool and its child, so nothing in its evidence named the test and the run showed no SentinelOne detection. The sync now also keeps the source's parent process, which is the stage binary (`<test uuid>-<technique>.exe`), so the alert correlates with the run and with that stage. The sync version goes to 3, so the first sync after the upgrade re-reads every stored alert; no manual Re-backfill is needed.
- **The SB-PC-2026-001 export no longer reports a stage as DETECTED because another stage of the run was.** It counted the run-wide `<vendor>_detected` flag, which every stage of a run carries once any alert names the run, so an exfiltration stage that the console showed as Unprotected could be exported as DETECTED instead of EXPOSED. DETECTED (and Defender's `preventedBy` credit) now needs the stage's own `<vendor>_stage_detected` flag, the rule Analytics already uses. Backend-only: the `backend-serverless/` export is unchanged.
- **EDR launch blocks: the evidence search failed on a live cluster.** The pass that turns an EDR-confirmed exit-260 launch block into Protected sent Elasticsearch a file-name pattern with a leading `*` before 32 single-character wildcards; Elasticsearch 8 refuses to build it ("Determinizing automaton … more than 10000 effort"), so every pass logged `search_phase_execution_exception` for each EDR and resolved nothing. The pattern no longer starts with `*` (evidence file names are bare names).
- **Sophos: one row per block when Sophos reports it through XDR and SIEM.** When Sophos blocked a file a test stage dropped, the Sophos tab listed the same block two or three times: the XDR detection (for example `Tailcat: File activity blocked (C:\F0\tailcat.exe)`) and one or two SIEM events for that file (`PUA cleaned up: 'Tailcat' at 'C:\F0\tailcat.exe'`). A SIEM event that matches no Common Alert is now folded into the XDR detection on the same host when every file path it names is in the detection's evidence and the two are within 5 minutes (live gaps were up to about 2 minutes). The XDR row keeps its ATT&CK techniques and stage process and gains the SIEM event ids and Sophos' remedy (prevention within the 15-minute rule), whichever arrives first and across polls; the SIEM row is deleted, and a link to an Achilles test it already had moves to the XDR row so auto-resolve still sees it. A Common Alert match keeps priority, and two XDR detections never merge. Rows synced earlier fold when their XDR detection is re-read; run **Re-backfill** to fold older ones.
- **Agents are always installed in `C:\F0` (Windows) or `/opt/f0` (Linux, macOS).** The Windows command in **Agents → Enrollment** downloaded the agent into PowerShell's current folder, and an elevated PowerShell starts in `C:\Windows\System32`, so the service could run from there: outside the per-rule ASR exclusion, the `C:\F0` folder lock and every exact-path EDR rule. The generated commands now download straight into `C:\F0\achilles-agent.exe` / `/opt/f0/achilles-agent` and run `--install` from there (Linux and macOS run every step with `sudo`). **Ships with the next agent release:** `--install` copies the agent into that folder (verified by SHA-256, the previous binary restored if the swap fails, nothing registered if the copy fails) and registers the service from there; `--install` on its own re-registers an enrolled agent without re-enrolling it; the agent logs a warning at startup when it runs from anywhere else. It never moves itself; Endpoint Prerequisites → *Agent outside C:\F0* explains how to fix existing endpoints. On Linux a re-install now restarts the service and on macOS unloads it first, so the new binary takes over.
- **Sophos: tests now match XDR detections that Sophos completes after creating them, and Sophos gets credit for its own blocks.** Sophos adds the process that wrote a blocked file to an XDR detection a few minutes after creating it; a poll in between stored a copy naming only the dropped tool, which never matched its test stage. XDR detections are now re-read for 30 minutes. XDR "<threat>: File activity blocked (…)" and "Cleanup succeeded: File cleanup result: Success (…)" now count as Sophos prevention (`blocked` / `quarantined`), so the SB-PC-2026-001 export credits Sophos for those stages. XDR entities `processImagePath` and `programName` are read too. Run **Re-backfill** once to refresh detections stored earlier.

## [2.7.0] - 2026-10-27

### Added
- **Windows Hyper-V appliance — a new deployment target.** A prebuilt, sealed Ubuntu VM image (Packer-built, boot-tested in CI) that boots to a console wizard — keyboard, admin password, network — via `achilles-installer firstboot`, with a login menu, console banner, and root-filesystem auto-grow. `Import-Achilles.ps1` verifies the download against its published checksum and imports, creates and starts the VM on a Hyper-V host. Each release's image is published to Cloudflare R2, with `appliance-SHA256SUMS` and `Import-Achilles.ps1` attached to the GitHub release. User guide: Deployment → Appliance.
- **EDR-killed agent runs count as protected.** When a connected EDR terminates a test mid-execution, that run is recorded as a whole-test Protected result (reconciled after each EDR sync), scored in its bundle pair and chain depth, kept out of technique-coverage views, shown in the UI as protected with stages unknown, and reflected in campaigns and Finished emails. Implemented across the backend, analytics, frontend, reports, and the serverless fork.

### Fixed
- **Analytics were empty on a fresh install.** The results index is now created with its field mapping, so aggregations (defense scores, heatmaps, treemaps) work on a brand-new deployment. (#605)
- **A stage an EDR blocked with an error code** is credited as prevented/detected rather than counted as an error. (#606)
- Numerous appliance and installer robustness fixes: sealed-image verification fails closed, first-boot draws reliably on tty1 and recovers without DHCP, restore works onto a server that was never installed, and the image version is stamped from platform tags only.

## Agent [0.7.1] - 2026-10-27

### Security
- **Test binaries and updates can no longer be swapped by a local user on Windows.** The agent never locked its own folder. Created under `C:\`, `C:\F0` inherits *Modify* for every signed-in user, and the agent downloads test binaries into `C:\F0\tasks`, checks their SHA256 and then runs them as SYSTEM (the updater stages new binaries in `C:\F0` too), so a local user could replace a file after the check and get code run as SYSTEM. At every startup the agent now locks the folder the way `bootstrap-windows.ps1` does (owner Administrators; SYSTEM and Administrators only, by well-known SID; inherited by the work dir and everything in it). It only does this in the standard layout (work dir directly inside the folder holding the binary) and never on a junction; otherwise it logs a warning. Endpoints enrolled with `bootstrap-windows.ps1` or with `C:\F0` locked by GPO were not exposed.
- **Agent files are locked down on non-English Windows.** The agent restricted its config (agent key, server URL) and binary with `icacls` using English account names; on localized Windows (e.g. Spanish `BUILTIN\Administradores`) `icacls` failed (exit 1332), changed nothing and only logged a warning, so both kept their inherited ACL. The agent now uses well-known SIDs and re-locks the config at every startup. (#607)

Both fixes apply on the first start after updating; no re-enrollment needed.

### Fixed
- **Windows test binaries without `.exe` are launchable.** A legacy `binary_name` lacking `.exe` gets one appended on Windows (complements the per-OS dispatch in platform 2.3.1). (#544)

## [2.6.1] - 2026-10-26

### Fixed

- **SentinelOne Endpoint Protection score stuck at 0% on laptop fleets** (#597). Two of its checks failed every agent for reasons that aren't protection gaps. *Reporting* used SentinelOne's live online flag, so a snapshot taken while laptops were closed failed all of them, although an offline agent keeps protecting its endpoint. It is now **Checked in (7 days)**: online, or last checked in within 7 days. *Firewall control* failed every agent on consoles without SentinelOne Firewall Control (a separate license); when no agent has it on, the check is now skipped as not deployed. Agent snapshots now also keep each agent's last check-in time.

### Documentation

- **Server Installer: trusting the on-prem root CA** (#596). The trust section and the GPO steps now say plainly that without the root in `LocalMachine\Root` agents can't enroll (`x509: certificate signed by unknown authority`), what the GPO changes in the domain (one certificate, nothing else), and how to roll it out: a dedicated GPO under Computer Configuration, piloted on one OU, with how to undo it and which ASR, PowerShell, AppLocker/WDAC and firewall policies still apply. Adds a troubleshooting row for the enrollment `x509` error.

## [2.6.0] - 2026-10-25

### Added

- **SentinelOne integration** (#566, contributed by Max Garcia and Joan Cruz). Pulls threats and detection alerts from the SentinelOne Management API v2.1 (read-only by default) and matches them to test executions, so SentinelOne counts in Analytics, the Defense Score, campaign evidence and pre-execution notice emails. Adds a SentinelOne Analytics tab, a 6-hourly posture pass (policies, agent health, exclusion gaps), optional auto-resolve of test-matched incidents, and optional automatic mitigation (off by default: kills or quarantines test threats SentinelOne left unmitigated, audited, and never counted as SentinelOne prevention). Docker, Render and Fly.io backends; hidden on Vercel. Docs: wiki User Guide → Integrations → SentinelOne.
- **SentinelOne Endpoint Protection score** (#594). SentinelOne has no posture score like Defender's Secure Score or CrowdStrike's Zero Trust Assessment, so Achilles computes one every 6 hours from the posture pass: the share of agents that pass seven checks (reporting, Protect mode, agent up to date, no active threat, anti-tamper on in the effective policy, firewall control on, disk encrypted). It leads the SentinelOne Analytics tab with its three weakest checks and a trend, and is the posture series in the Defense Score comparison. API: `GET /api/analytics/sentinelone/posture/protection-score`. A check the console doesn't report is skipped, not failed. Firewall Control needs its own SentinelOne license; without it that check fails on every agent.
- **Auto-resolve tile on the SentinelOne tab** (#591), as on the Defender and CrowdStrike tabs: the mode, incidents resolved in the last 24 hours / 7 / 30 days, and a warning when auto-resolve is enabled with a read-only API token.

### Changed

- **EDR integration settings are deployment-wide.** Defender, CrowdStrike and SentinelOne settings were saved under the admin's Clerk org, but sync, enrichment and auto-resolve read only the deployment-wide settings, so with an active org the saved credentials never synced and the toggles never took effect. They are now one deployment-wide configuration, as on Vercel. Alerts, pre-execution notices and Azure stay per org.
- **Multi-tenant: shared EDR settings are read-only from the UI.** With `REQUIRE_ORG_ISOLATION=true`, saving or deleting EDR settings, changing the auto-resolve mode, SentinelOne automatic mitigation and re-backfill return 403, so one tenant's admin can't change what runs for every tenant. Use the `DEFENDER_*`, `CROWDSTRIKE_*` and `SENTINELONE_*` environment variables there.
- **backend-serverless:** `@vercel/node` 13 → 15 (the Vercel build runtime).

### Fixed

- **Integration settings survive a corrupt `integrations.json`.** When the file couldn't be parsed (a truncated write, a hand edit), the next settings write, including the 5-minute Defender and CrowdStrike sync timestamps, replaced the whole file and dropped every other integration's credentials and the pre-execution notice settings. Writers now refuse to overwrite a file they can't read.
- **Alert drawers:** Defender, CrowdStrike and SentinelOne alert details no longer say "Auto-resolved by Achilles" for dry runs or for alerts the auto-resolve pass skipped.
- **Vercel:** the Alerts & Notifications settings card and the top-bar bell's alert calls are hidden; the serverless backend has no alerting, and every call returned 404.
- **Settings → Users:** removing a role now says the user becomes read-only; the option read "No role (full access)".
- **installer:** `status`, `upgrade`, `backup` and `restore` now refuse to run without root and print the `sudo` command to use. Before, `status` as a normal user reported a healthy install as broken (`Containers unavailable`, `no AchillesDomain in deploy.config.env`), because the configuration files and the Docker socket are root-only. The wizard's Done screen now shows the commands as `sudo ./achilles-installer …`.
- **installer:** the preflight no longer warns on a fresh server because Docker isn't installed yet (the install adds it). It now warns only when Docker is installed but its daemon isn't answering, which would make the install fail.

### Security

- **AES-GCM tag length pinned** for pending agent API keys (both backends). This decrypt didn't fix the tag length, so a truncated 4-byte tag authenticated (2^32 forgery work instead of 2^128). It now requires 16 bytes, like the other GCM decrypts.
- **SentinelOne console URL rebuilt from validated parts**, so nothing in the configured URL can change the host server-side requests go to.
- **Code scanning is real again.** Semgrep had been scanning 0 files while reporting no findings; it now runs (0 findings across 701 files, `backend-serverless` included), and fork PRs get CodeQL, Semgrep and Claude reviews.
- **Slack webhooks only go to Slack** (#592). Threshold alerts, pre-execution notices and the Test button posted to whatever webhook URL was saved, so an admin could point the server at any public host. Webhook URLs must now be `https://hooks.slack.com/services/…` or `https://hooks.slack.com/workflows/…`: other URLs are rejected when saved and never contacted, and Slack redirects aren't followed. (CodeQL js/request-forgery)
- **Test build file names** use only the base name of the test UUID, so a crafted UUID can't place the signed binary outside the build directory (#592; CodeQL js/path-injection).
- **Dependencies** (#593): `zod` 4.6.7 in the CLI ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), high: memory exhaustion validating oversized collections) and `serialize-javascript` 7.1.3 in the wiki build ([GHSA-m5mm-p8h7-m29v](https://github.com/advisories/GHSA-m5mm-p8h7-m29v), low).

### Upgrade notes

- **EDR settings saved under an org** were never synced, and still aren't. At startup the backend now logs a warning for each one: re-enter those credentials once in Settings → Integrations, where they are saved deployment-wide. They aren't migrated automatically.
- **Slack webhook URLs that aren't `hooks.slack.com`** (a relay or proxy) stop receiving alerts and notices, and **Test Channels** reports the URL as invalid. Enter a Slack incoming-webhook or workflow URL in Settings → Integrations → Alerts & Notifications.

### Documentation

- **Clerk secret key.** The Clerk Setup guide now says to create a new secret key (**Add new key** → **Copy key and close**): Clerk shows a key in full only when it's created, and selecting an existing one can open the paid IP-allowlist dialog instead of copying it.
- **Wiki callouts render again.** Since the Docusaurus 3.10.2 upgrade, every titled callout (`:::warning Title`, 160 on 61 pages) showed as raw text; they now use the `:::warning[Title]` syntax.
- **Clerk Setup guide.** A new wiki page, Deployment → Clerk Setup, walks through the Clerk Dashboard with screenshots: create the app, copy the keys, the session token claim, Invite-only sign-ups, the first admin, and the production instance (text). Prerequisites now summarises it, and every deployment guide links to it.
- **Clerk roles in every deployment guide.** The session token claim (`{"metadata": "{{user.public_metadata}}"}`), the first admin's `{"role": "admin"}` and an invite-only sign-up mode are now one section in the wiki's Prerequisites, and every deployment guide (Docker Compose, Server Installer, Public and On-Prem Server, Fly.io, Render, Railway, Vercel, the production checklists) points to it. Before, only the Server Installer and local quick start mentioned them.
- **Server Installer page for on-prem and cloud.** The wiki page moved to `deployment/server-installer` and comes first among the server guides; sections are shared or marked *On-prem LAN* / *Cloud server* instead of cloud being appended at the end. The full reference is now `docs/deployment/SERVER_INSTALLER.md` (`ON_PREM_LAN.md` points to it).
- **Alert feed docs.** The CrowdStrike and Defender Analytics pages no longer say that feed rows and the alerts tile open the alert drawer: a row's link icon opens the alert in the console, and the tile scrolls to the feed.

## [2.5.0] - 2026-10-24

### Added

- **Installer on cloud servers.** `achilles-installer` now recognises a public IP on the chosen interface (DigitalOcean, Hetzner) and offers **Let's Encrypt HTTP-01** (`TLS_MODE=acme-http`), recommended there. It skips the LAN-subnets question, asks for the A record at your DNS provider instead of in AD DNS, and explains the DNS mismatch behind 1:1 NAT (AWS, Azure, Google Cloud). HTTP-01 is also offered on a LAN for names under a public domain. Ubuntu 26.04 LTS passes preflight. Guide: `docs/deployment/ON_PREM_LAN.md` section 15.
- **Installer: first admin.** The Login screen asks for the first admin's email (`ADMIN_EMAIL`, optional). After the install, the installer invites that address through the Clerk API with the admin role, or adds the role to an existing account; a re-run doesn't send the email again. Without it, the Done screen gives the manual steps. Guide: `docs/deployment/ON_PREM_LAN.md` section 4.1.

### Fixed

- **Roles without the Clerk session token claim.** The backend read roles only from the session token's `metadata` claim, which a new Clerk instance doesn't have until someone customises its session token in the dashboard (Clerk has no API for it). Until then every admin action returned 403 "Insufficient permissions" while the UI showed the user as admin. The backend now looks the role up in Clerk when the token has no `metadata` claim (cached for a minute per user). Only browser sessions get this lookup: Clerk API keys and OAuth tokens stay read-only, as before. The claim is still recommended. Docker and Vercel backends.
- **Demo data in Analytics → All Executions.** The seeded results index was created without the results mapping, so the Executions table showed "0 groups (N documents)" while the dashboards had data. The seed now maps the index it writes to, and no longer adds another 1000 results each time the installer (or `deploy-server.sh`) runs again. Existing installs: see Troubleshooting in `docs/deployment/ON_PREM_LAN.md`.
- **Installer Done screen.** The agent enroll command no longer wraps in the middle of `--server` on narrow terminals.

## [2.4.0] - 2026-10-24

### Upgrade notes

- **Rebuild cross-platform tests.** Dispatch now picks each agent's binary by OS from a per-OS map in `build-meta.json`. A test built before this release has no map and keeps the old single-binary behaviour until it is rebuilt (#544).
- **New tables are created on startup.** `campaigns`, `campaign_runs` and `run_notices`, plus nullable `tasks.notice_id` and `tasks.campaign_run_id` columns, are added automatically when the backend starts. The change is additive; existing data is untouched.
- **Threshold alerts saved from the UI start firing.** Before #546 the email and Slack channels configured in the UI were never marked configured, so alerts silently never went out. After upgrading, tenants with alerts set up in the UI will begin receiving them.
- **Pre-execution notices are off by default.** Before enabling them, confirm **Test Channels** in Settings → Integrations → Alerts & Notifications succeeds from the server: an outbound firewall that blocks the SMTP port holds every test run until the max wait, then marks it "Not run".
- **"Started by" names**: campaign runs and notice emails look the user up in Clerk, so no session-token change is needed. Campaign runs started before this release show the name when displayed.
- **Campaign CSV**: `stages` and `edr` columns are appended at the end, and `outcome` gains `prevented` and `detected`. Parsers that read by column position keep working.
- Campaigns and pre-execution notices are backend-only; the Vercel (`backend-serverless/`) deployment hides them.

### Highlights

- **Security test campaigns**: save a set of tests × hosts, run it with one click, and get an evidence page (matrix, % protected, notice record, CSV, print) that uses the same outcome labels as Analytics (#549, #554).
- **Pre-execution notices**: email the security engineers before every test run and hold the tests until the mail server accepts the notice, so the SOC knows the activity is a test (#545, #547, #553, #555, #556).
- **Scheduler fixes**: viewing schedules no longer skips most scheduled runs, and randomized schedules no longer run twice on the same day (#548).

### Added

#### Campaigns
- **Campaigns** (`/campaigns`, `/api/campaigns/*`): saved, org-scoped test plans of up to 100 tests and a set of agents, with a preflight check that lists pairs that can't run, an explicit "Run the rest" for partial runs, and one transaction for the whole launch (#549)
- **Evidence page**: tests × hosts matrix with the Analytics outcome labels (Protected, Prevented, Detected, Unprotected, Error, Not run, N/A), a reason for every cell, per-stage results on hover, per-host and per-test totals, the notice record, "started by", an as-of time, CSV export and a print layout (#549, #554)
- **Immutable run snapshots** and a run history per campaign plus an All runs view that keeps runs of deleted campaigns (#549)

#### Pre-execution notices
- **Notice email before every test run** (Run Now, retry, schedules, campaigns), with a lead time of 0–5 minutes after the mail server accepts it, a bounded wait, a pickup window, an ICS calendar file, a CSV of hosts past 50, and an optional Finished email (#545)
- **Delivery failures are loud**: retries with backoff, a console banner, Slack alert, and "Not run: notice not delivered" when the max wait runs out (#545)
- **Per-organization settings** with fallback to the deployment-wide settings (#545)
- **Email content**: header `ProjectAchilles | f0_csv`, the triggering user's name and email, tests with UUID and stage count (or a bundle's control count), column headers, and a "Finding this activity in your security tools" section that names the test UUIDs and task folders (#553, #556)
- **Release without notice from the UI**: Settings → Integrations → Pre-execution notices lists runs whose tests are held and releases one with a recorded reason; `GET /api/notices?state=` (#556)

### Changed

- **Campaign % protected** counts Prevented and Detected as protected, the Defense Score's basis (#554)
- **Finished email** counts outcomes with the same labels as Analytics, including EDR prevention and detection (#555)
- **Campaign matrix** puts the longer list (usually hosts) down the side, with a sticky first column and header (#554)
- **Notice badge** reads "Sending notice…" while the email is being delivered (#550)

### Fixed

- **Schedules skipped most runs while a page was open**: listing or viewing schedules advanced an overdue `next_run_at` before the scheduler could fire it (#548)
- **Randomized schedules could run twice on the same day** (#548)
- **Late per-machine runs expired as "host offline"** when they joined a day notice that had already closed; they now get their own notice (#547)
- **Alert channels configured in the UI never sent** because their `configured` flag was never set (#546)
- **Alerts Test Channels failed after reopening the dialog** ("Missing credentials for PLAIN"); saved credentials are now reused while the SMTP host is unchanged (#551)
- **Campaign print added a blank page** and clipped wide matrices (#554)
- **Campaign "Started by"** showed a raw user ID (#554)
- **The calendar file told the SOC to search for the run tag**, which never reaches the hosts (#556)
- **Cross-platform tests sent the Linux binary to Windows agents**, which failed at once with exit -1 "executable file not found in %PATH%". Each agent now gets the binary built for its OS, and an agent whose OS was not built fails the dispatch with a 422 (#544)

#### Installer and deployment
- **Server installs pin their compose project name** in the root `.env` (`COMPOSE_PROJECT_NAME`). Compose used the checkout's directory name, so an install in `/opt/projectachilles` and a dev clone also called `projectachilles` shared one project: `up` recreated the other stack's containers and mounted its volumes. New installs use `achilles-server`; existing installs keep the name they already run under, so no data moves. The engine refuses to start when another checkout's containers use the name, and `restore` keeps the live project name instead of the backup's (#558)

### Security

- **Pre-execution notices could silently switch off**: one undecryptable credential in `integrations.json` made the notice setting read as disabled, so tests ran unannounced. The gate now reads its section without decryption and keeps the last good settings if the file is unreadable (#556)
- **Re-saving the Alerts dialog overwrote the stored SMTP username with its masked value**, which would break alert and notice emails; masked values are now ignored (#551)
- **Test Channels can't send the stored SMTP password to another host**: saved credentials are reused only when the host matches the saved one (#551)
- **Cross-platform builds whose primary OS was Linux shipped an unsigned Windows binary**; the signing certificate is now passed whenever Windows is a target (#544)
- Closed CodeQL `js/path-injection` findings on the per-OS build paths (#544)
- **Dependency advisories patched**: body-parser 1.20.9 (GHSA-27r3-jxmh-p828) and multer 2.5.0 (GHSA-q7qp-rjg7-q26m), both request-reachable denial of service in the backend, plus undici 6.29.1 (GHSA-xjj6-f33q-929c, GHSA-4qv8-2p9j-2685) and zod 4.6.7 (GHSA-mrhx-c7xc-m3w5) (#560)

### Documentation

- Run Command tasks are not covered by pre-execution notices; the guide says so (#552)

### Agent

- No new agent release. The agent source now appends `.exe` to an extension-less test binary on Windows (#544); it ships with the next agent release. Agents 0.7.0 are already covered by the server-side dispatch fix.

## [2.3.1] - 2026-10-22

Security patch. The 2.3.0 backend image ran Node.js 22.22.2, which is affected by the [October 21, 2026 Node.js security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases). This release moves the Docker images to Node.js 22.23.4 and picks up the month's minor/patch dependency updates, including a critical Next.js fix for the blog. There are no application code changes.

### Upgrade notes

- **Rebuild your images.** The Node.js version comes from the digest-pinned Dockerfile, so a restart or `docker compose pull` alone keeps the old runtime:
  - Docker Compose: `git pull && docker compose build --pull && docker compose up -d`
  - Server installs: re-run `./scripts/deploy-server.sh`, or `achilles-installer upgrade` on LAN installs
  - Render and Fly.io redeploy from `main` automatically
- **Native (non-Docker) installs** run the host's Node.js and need it upgraded separately, e.g. `apt-get install --only-upgrade nodejs` for NodeSource installs, then a backend restart.
- **Vercel** (`backend-serverless/`) uses Vercel's managed Node.js 22 runtime. Confirm the project's Node.js version is 22.x.

### Security

- **Node.js 22.23.4 base images** for the backend runtime and the frontend build stage. This fixes CVE-2026-111497 (Brotli decoder out-of-bounds write, possible RCE), the TLS hostname-verification bypasses CVE-2026-106069 and CVE-2026-106072, `dns.resolve` NUL truncation (CVE-2026-105482), the `crypto.randomUUID()` snapshot entropy reuse (CVE-2026-106074), and the bundled OpenSSL, c-ares, SQLite, undici and CA-store updates. The backend does not decompress Brotli request bodies (Express 4 accepts only gzip/deflate), so the Brotli flaw was reachable only through outbound `fetch()` responses from integrations (#537)
- **Dependabot now updates Docker base images weekly**, so digest pins pick up runtime security patches (#537)
- **Blog: Next.js 16.4.2**, which fixes GHSA-2464-fhr4-w9xw (critical, unauthenticated RCE in the Image Optimization API with SVG files) and GHSA-p3m5-59mp-jv5r (high, Server Actions denial of service). The same group bumps nodemailer, @vercel/blob, React 19.3.1 and the Radix UI primitives (#538)

## [2.3.0] - 2026-10-22

Integrations, installer and insight release. CrowdStrike Falcon joins Microsoft Defender as a first-class EDR integration, an on-prem LAN installer with its own name-constrained CA ships, the dashboards now score the latest result per test and endpoint, and a print-ready execution report is available. Dependency and path-containment vulnerabilities were remediated.

### Upgrade notes

- **Server installs (deploy-server.sh):** after pulling this release, re-run
  `./scripts/deploy-server.sh` (or `achilles-installer upgrade`) — Caddy config
  is now rendered into `deploy/caddy/rendered/`.
- **Stage descriptions and exit code 260 need agent 0.7.0.** The platform handles both; endpoints keep working on older agents but will not report them.

### Highlights

- **CrowdStrike Falcon integration**: alert sync, test correlation, optional auto-resolve, Zero Trust Assessment scores, and vendor-confirmed prevention detection (also added for Defender).
- **On-prem LAN installer (`achilles-installer`)**: a terminal wizard with a name-constrained ProjectAchilles CA, LAN-scoped firewall rules, one-command bootstrap, upgrade, backup and restore, and fingerprint-pinned endpoint bootstrap scripts (#534).
- **Dashboards score what is true now**: Defense Score uses the latest result per test and endpoint, with new cadence, threat-actor readiness, ATT&CK and chain-depth widgets and a time range shared by Dashboard and Analytics.
- **Run detail and test library**: ordered stages with plain-language verdicts and an attack-chain strip; a list view with fleet results on the Tests page.
- **Execution report**: a print-ready PDF report with executive verdict, kill-chain, timeline and findings.
- **Security hardening**: critical/high dependency advisories patched across all npm roots, agent binary paths confined, CodeQL alerts cleared, and a dependency-audit CI gate.

### Added

#### Integrations
- **CrowdStrike Falcon integration** with alert sync, correlation to Achilles tests, auto-resolve and ZTA scores
- **Vendor-confirmed prevention** for CrowdStrike and Defender: a stage the EDR reports as prevented is credited as protected; EDR-killed stages are eligible for correlation
- **Defender re-fired alerts** are re-admitted through a resolution watermark
- **CrowdStrike and Defender tabs** share one layout: full-width alert feed with source/severity filters, linked/organic timeline, evidence-based technique coverage (prevented / detected only / missed), driven by the page date range
- **SB-PC-2026-001 compliance export** (JSON, with JSON Schema), honouring analytics scope filters

#### Analytics
- **Defense Score on latest-result basis** (`basis=latest`) for the dashboard and Analytics, with latest breakdowns for category, host, technique and coverage (both backend forks)
- **Dashboard widgets**: testing cadence, threat-actor readiness, ATT&CK outcome matrix, and chain depth (replaces score by category), with rows that fill their height
- **Shared time range** between Dashboard and Analytics
- **Execution report** at `/analytics/report` and `GET /api/reports/executions`, opened from the Export menu; names the deployment via `ORGANIZATION_NAME`
- **Run detail**: bundle stages in order, per-stage description, plain-language verdicts, ATT&CK technique names, attack-chain strip
- **Tests page list view** with per-test fleet results, progressive columns and honest empty states

#### Installer and deployment
- **`achilles-installer` TUI** (preflight, network/DNS, certificates, Clerk key checks, progress, status, upgrade, backup/restore), release binaries, and a Windows installer CI job
- **Name-constrained CA** with renewal, CA rotation (`CA_ROTATE`), `HOSTS_ENTRY`, `CADDY_BIND_IP`, and LAN-scoped firewall rules that never lock out SSH
- **Async test builds**: Build runs in the background with polling, resumes after a refresh, and Build All runs one test at a time
- Backend warns when git sync is off and the local tests folder is missing
- **On-prem LAN deployment guide** (repo + wiki) for the installer, managed CA and Windows rollout (#535)

### Changed

- **Defense Score tile and trend now share a basis**; trend extends to now and empty windows show as gaps instead of 0 (the CLI shows a dash)
- **ATT&CK technique charts score per stage**, so a sibling stage never marks a technique protected
- **Chain depth** buckets a blocked chain at its first blocked stage, and separates detected/undetected chains, pre-execution blocks ("Stage not run") and stage errors
- **Test filter rail** is quieter; severity dropped from the test library
- **"All time" preset** now queries all data (was 7 days)
- **Installers** use the real repository URLs, a persistent Go build cache, and a root `.env` Clerk key
- Defense Score exit-code and outcome rules documented in a canonical Exit Codes and Outcomes reference

### Fixed

#### Analytics
- **Stage documents are no longer dropped** when exit codes exceed int32
- **Alert correlation**: terminal alerts cannot re-enter correlation windows; coverage "detected" excludes sibling bundle stages; strict ISO window params; facet counts ignore severity
- **Cadence counts** exclude skipped stages and upload confirmations
- **Execution report** accuracy fixes: truncated (not rounded) rates, silent-run counts, DST-safe timelines, partial shard failures and alert budgets surfaced instead of read as "no alerts"

#### Integrations
- **Defender sync no longer fails silently** on least-privilege ES keys; Sync Now is authenticated and shows errors
- **CrowdStrike ZTA** uses the real `queries/assessments/v1` endpoint; a 404 is treated as not licensed; the `achilles-crowdstrike` index is created by init helpers

#### Frontend
- Build All stops when the drawer closes and backs off on 429; inconclusive tests are no longer labelled "not run"; technique chips and test list fit laptop widths

#### Installer and deployment
- **Docker/installer**: Clerk key is accepted and never overwritten by the placeholder, long builds pass the nginx proxy, Fly deploys stamp the commit, existing server installs stay upgradable
- **Windows installer** runs on PowerShell 5.1 and no longer crashes in Phase 4
- **Backend** falls back to the global platform setting on conflicting build tags

### Security

- **Registered agent binary paths and build outputs are confined** to the binaries directory (CodeQL path-injection fixes)
- **Critical/high dependency advisories patched** in backend, backend-serverless, frontend, blog and wiki (Docusaurus 3.10.2)
- **CrowdStrike client** CodeQL SSRF and ReDoS alerts resolved
- **Dependency-audit CI gate** fails on high/critical advisories with an expiring allow-list
- **Installer hardening**: Windows bootstrap locks `C:\F0` and the agent ACL before use, imports the CA root from verified bytes, backup restore has containment checks and a pinned helper image

## Agent [0.7.0] - 2026-10-22

### Added
- **Per-stage descriptions.** The agent carries each stage's plain-language `description` from `bundle_results.json` to the platform, shown in run detail (requires platform 2.3.0)

### Fixed
- **Defender ASR pre-execution blocks are recorded as a result, not a failed task.** When ASR rule `01443614` (or an application-control policy) denies launch of a fresh, low-prevalence test binary (`ACCESS_DENIED` at process creation), the agent now reports exit code `260` (`BlockedPreExecution`) with a reason naming the rule and the `C:\F0\tasks` per-rule exclusion remedy, instead of failing the task and leaving it stuck in `executing`. The backend classifies `260` as `inconclusive`, excluded from the Defense Score and Error Rate.

### Changed
- Updated `golang.org/x/sys`

## [2.2.0] - 2026-09-24

Reliability and reach release. The agent update pipeline was hardened end to
end after a fleet outage: a mislabelled binary put agents into an install
loop, and Defender ASR then blocked freshly built updates, taking endpoints
offline. Also: the console works on phones and tablets, a new public landing,
`/api/health` reports what is actually deployed, and Dependabot noise is down
from ~5 PRs a week to ~3 a month without weakening security updates.

### Added

#### Console
- **Responsive layout for phones and tablets.** Below `lg`: the Tests facet
  rail becomes a filter sheet, test detail goes content-first with a files
  sheet, the Agents page stacks with row cards, stream rows use a two-line
  layout, toolbars and headers wrap, and controls are at least 40 px on
  coarse pointers. Desktop layouts are unchanged (`useMediaQuery` /
  `useIsDesktop` hooks)
- **New public landing**: the open-source ecosystem page (six tools across
  Validate / Deceive / Test with local AI agents), English and Spanish

#### Agents
- **Upload Agent Binary signs with a tenant certificate**, the active one or
  any stored certificate picked from a dropdown. Signing is fatal by default;
  unsigned registration needs an explicit opt-in
- **Automatic key rotation is on by default** for new installs, now that the
  sweep only targets agents with a recent heartbeat and rotations resolve on
  the key the agent presents. An explicitly saved preference still wins
- **Build Agent Binary records its source commit** in the version's release
  notes (`Built from source (windows/amd64) at 1bbe749`)

#### Platform
- **`/api/health` reports the real version and commit** of the running
  deployment (both backend forks), instead of a hardcoded `1.0.0`

### Fixed

#### Agent updates
- **Uploads are rejected (422) when the binary's embedded version differs**
  from the version entered, or the binary has no version stamp. A 0.6.3 build
  registered as 0.6.4 made every agent install it, restart still reporting
  0.6.3, and reinstall it in a loop. The check runs in `registerVersion()`, so
  it covers upload, register-by-path and build, on the final signed file
- **Build Agent Binary fetches the latest agent source before every build.**
  The clone was made once at startup and never pulled, so after an agent-only
  merge that didn't redeploy the backend (Render's `buildFilter`), Build
  compiled old code under a new version number. A failed refresh now fails
  the build
- **Update All no longer queues duplicate update tasks**: an agent with an
  open `update_agent` task reuses it
- Uploaded Windows binaries were reported unsigned because the signature check
  misread `osslsigncode` output

### Changed
- **Render**: both Blueprint services deploy only after the commit's GitHub
  checks pass (`autoDeployTrigger: checksPass`), matching Fly's test-first
  deploy. Applies to Blueprint-managed services; dashboard-created services
  keep their own setting
- **Dependabot**: one grouped PR per ecosystem per month (npm across all four
  roots, Go, Actions) with a cooldown (npm/Go: patch 3 d, minor 7 d, major
  30 d; Actions 7 d). Security updates are unaffected. Auto-merge now works:
  it queues minor/patch PRs, which merge after a human approval and the
  required `Test backend` / `Test frontend` checks
- The agent release workflow now reports clearly when it publishes an unsigned
  Windows binary instead of printing a single easy-to-miss line

### Security
- **All GitHub Actions are pinned to commit SHAs**; the last seven mutable tags
  (`setup-node`, `setup-go`, `checkout`, `upload-artifact`,
  `download-artifact`) are gone
- **`main` requires `Test backend` and `Test frontend` to pass**, pinned to the
  GitHub Actions app so another app can't satisfy them
- `cert_id` on binary upload is validated against the certificate store rather
  than sanitised (CodeQL `js/path-injection`)

## Agent [0.6.7] - 2026-09-24

Update-safety release. After this version, an update that can't run is rolled
back and reported, and the agent stays online. Numbered 0.6.7 because tenants
built 0.6.4–0.6.6 from source during the incident, so a lower official
version would be refused as a downgrade.

> **The update to 0.6.7 still runs the previous version's updater**, which
> doesn't have the launch check. On Windows endpoints with the Defender ASR
> rule "block executables unless they meet a prevalence, age, or trusted list
> criterion" (`01443614-cd74-433a-b99e-2ecdc07bfc25`) in Block mode, add a
> per-rule exclusion for exactly `C:\F0\achilles-agent.exe` **before** agents
> pick up this version. See Agent Self-Updates → Endpoint security.

### Fixed
- **Launch check with rollback**: after swapping in a new binary the agent runs
  `<final path> --version`. If Windows refuses to run it (Defender ASR returns
  Access Denied) or it reports a different version than advertised, the agent
  restores `<path>.old`, keeps running, and fails the update task with the
  reason. Previously it exited for a restart that could never succeed
- **Fallback restart works on non-US locales**: the Windows `AchillesAgentRestart`
  task is registered with a `[DateTime]` trigger via `Register-ScheduledTask`.
  `schtasks /SD` parsed a US date in the machine locale, failing on `en-GB`
  with "Incorrect Start Date" for day > 12 and scheduling the wrong month
  otherwise
- **Repeat-install guard**: the agent won't reinstall the same artifact
  (version + SHA256) that didn't change its version, stopping an install loop
  caused by a mislabelled binary
- **Update task results are accepted**: they now carry `os`, `arch`, hostname
  and timestamps. Before, the server rejected them (400) and every
  admin-triggered update stayed "Executing"
- Go dependency: `golang.org/x/sys` 0.47.0 → 0.48.0

## [2.1.0] - 2026-09-01

Interface release. The console was rebuilt on the **f0 design language** — a
single dark theme replacing three selectable ones — the three module dashboards
were replaced by one unified Security Dashboard, and navigation flattened to six
destinations. Alongside it: API keys, two new self-hosted deployment targets,
write-index rollover, Defender auto-resolve, and a rate-limiter recalibration.

### Added

#### Console & Navigation
- **f0 design language** as the single theme — one dark palette (`#060906` ground, `#3ef08a` accent), Inter for prose and JetBrains Mono for machine-shaped values, self-hosted as variable fonts
- **Unified Security Dashboard** at `/dashboard` — attention banner (offline agents, stale agents, 24 h task failures, outdated binaries, sync failures), six-KPI strip, trend overview, severity mix, ATT&CK coverage, category breakdown, fleet health, recent executions
- **7d/30d/90d range selector** on the dashboard, independent of the Analytics window
- **Flat six-destination navigation** — Dashboard, Tests, Analytics, Agents, Tasks, Settings — with global search and notifications docked in the sidebar; the top bar is gone
- **Keyboard shortcuts** — `1`–`6` for destinations, `/` for page search, `⌘K` for global search, `?` for the reference; guarded against firing inside inputs and dialogs
- **Tests page** rebuilt as a facet rail (category, severity, platform, threat actor, "not run yet") beside category-grouped cards
- **Executions master-detail** — grouped runs beside per-control results, keyboard selection, and a deep-linkable `?expanded=<id>`
- **Agents utility rail** — fleet-pulse ring, attention strip, version rollout, groups, key rotation, and per-platform binary downloads as native cards
- **Task stream** — chronological view with date markers, status glyphs, collapsible batch rows, and a detail panel; stdout/stderr open in a full-width dialog
- **Configurable wordmark** via `VITE_BRAND_WORDMARK` / `VITE_BRAND_TAGLINE`, rendered two-tone with a cursor
- Legacy route redirects for every pre-2.1 path (`/browser`, `/browser/test/:uuid`, `/endpoints/*`, `/favorites`, `/recent`, `/analytics/setup`)

#### Platform
- Blog at [blog.projectachilles.io](https://blog.projectachilles.io) — Next.js 16 + MDX, Spanish/English auto-translation workflow, RSS/sitemap, tag archives; linked from the landing nav and footer
- API keys v1 for programmatic access — `pa_` bearer tokens with scoped read/read-write permissions, Settings → API Keys tab, `POST`/`GET`/`DELETE /api/api-keys`
- `admin` scope for API keys, for headless automation (an upcoming MCP server) that needs `endpoints:tasks:command` — remote command execution as root/SYSTEM on any enrolled agent. Deliberately excludes `settings:users:manage`, so an admin-scope key can never create/revoke other API keys or manage human accounts; that stays a Clerk-session-only action
- Unified `achilles deploy` CLI TUI for guided multi-target deployment (interactive or headless)
- Public and on-prem single-server deployment targets behind Caddy TLS with four certificate modes (`docker-compose.server.yml`, `scripts/deploy-server.sh`, `deploy-remote.sh`, `deploy-do.sh`)
- DigitalOcean tenant deployer with phased, resumable provisioning (`scripts/deploy-do/`)
- Interactive architecture diagram suite under `docs/architecture/`
- `GET /api/agent/admin/agents/heartbeats` — bulk hourly heartbeat buckets for the whole fleet in one request, replacing one request per agent behind the sparkline column
- `POST /api/agent/admin/tasks/:id/retry` — re-dispatch a terminal `execute_test` task, linked to the original through `original_task_id`; not capped by `max_retries`, and command tasks are rejected so it can't sidestep `endpoints:tasks:command`
- Rate-limiting architecture reference (`docs/rate-limiting.md`) and LAN development agents guide (`docs/deployment/LAN_DEV_AGENTS.md`)

#### Analytics
- Write-index rollover — ingestion routes through dated write indices (`achilles-results-<date>`) with daily/monthly/static modes, configurable in Analytics settings or via `ELASTICSEARCH_WRITE_INDEX_*` env vars
- Defender tab redesign — hero row, correlation timeline, alert drill-down drawer, per-execution Defender detection rate with MITRE roll-up, control ↔ alert linking, server-side technique filter
- Defender auto-resolve — programmatic resolution of Achilles-correlated alerts with disabled/dry-run/enabled modes, per-alert receipts, and audit-trail comments
- Per-stage Defender alert attribution and stage-specific enrichment
- Certificate authentication (JWT client assertion) for the Microsoft Defender and Azure/Entra ID integrations, as an alternative to client secrets
- Self-signed Elasticsearch support (custom CA + insecure-skip) and admin endpoint to drain the ingestion backlog

#### Frontend
- "Has binary" filter on the Browse tab, backed by new `GET /api/tests/builds` endpoint
- Governed chart color tokens with WCAG AA contrast enforcement and a drift-guard test
- Honest task status — completed tasks with non-zero exit codes now display as Failed across all task tables
- Skeleton loaders for dashboard cards; redesigned bilingual landing page
- Test library sorts newest-first; agents page shows total count with full pagination

#### Agent
- Per-machine schedule randomization mode — each agent gets an independent randomized next-run
- `--reload` flag for in-place config refresh
- EDR-block badge for blocked tasks plus WDAC operations runbook
- Split short-request vs streaming HTTP timeouts (v0.6.1)

### Changed
- **Analytics defaults to a 90-day window** (was 30) — weekly and monthly bundle schedules produced empty 30-day charts on healthy programmes
- **Analytics posture section** rebuilt in analyst columns: a Defense Score ledger (Actual / EDR-only / Risk-accepted / Inconclusive) and Secure Score on the left, trend overview on the right. Actual Score renders as a neutral dashed reference line instead of a fourth green series
- Coverage and by-host charts flattened to bar lists; the Test Breadth by Host treemap renders at a fixed height again
- Scheduled Tasks on the Tasks page is collapsed by default
- Documentation site restyled to the f0 design language and reorganised around the new navigation
- Rate limiters re-keyed from IP to principal (agent ID / Clerk user): agent device 30/min, enrollment/download 300/15min, global UI 1000/15min per user — fixes NAT collapse for real fleets (see `docs/rate-limiting.md`)
- Manual index creation removed from Analytics settings — write indices are auto-created on first ingest with the canonical mapping
- Target Index defaults to the global write index; per-task picker moved under Advanced
- Performance: bcrypt verdict caching on the agent auth hot path (HMAC-SHA256 cache key)

### Fixed
- SPA self-heals stale code-split chunks after deploys (chunk-reload guard + nginx/Vercel cache headers)
- Durable result ingestion with bounded retry; idempotent result submissions via deterministic document IDs
- Scheduler ISO/space datetime mismatch; `expireOverdueTasks` now covers `assigned` tasks
- Defender alerts whose timestamps drift out of the correlation window after resolution still correlate
- Executions grouped by exact event time instead of 30-minute buckets; defense-score query requests uncapped totals
- Full build errors shown instead of clamping to 3 lines; agent target pickers show the full active fleet

### Removed
- Theme selector and the Default / Neobrutalism / Hacker Terminal themes — the console ships a single dark theme and stored preferences are ignored
- The per-module Browser, Analytics, and Agent dashboards, superseded by the unified Security Dashboard
- The top bar — search, notifications, and sign-out moved into the sidebar

### Security
- Patched Clerk auth bypass (CVE-2026-41248 + GHSA-vqx2-fgx2-5wq9)
- Closed cross-tenant IDOR in risk-acceptance by-id endpoints; Defense Score risk-acceptance exclusion filter scoped by org
- Patched axios cluster (prototype pollution, header injection, SSRF) and closed 60+ Dependabot alerts via overrides and direct bumps
- Closed CodeQL path-injection findings (`fileService.readFileContent`, `findTestDir`, `metaPath`/`ensureBuildDir`)
- Purged inlined Elasticsearch API keys from docs and added a documentation hygiene rule
- Rate-limited `pa_` bearer authentication with uniform 401 responses

## Agent [0.6.3] - 2026-09-01

Reliability release. Closes two ways an endpoint could lose its credential and
be locked out permanently, plus the resilience and transport work accumulated
since 0.6.0.

### Fixed
- **A rotated key is adopted only once it is durably on disk.** The heartbeat
  handler switched the in-memory key first and merely logged a warning if the
  write failed, so the agent authenticated with a key its config did not hold.
  The server saw proof of possession, promoted it, and dropped the old key —
  then the next service restart loaded the stale key and 401'd forever. On a
  failed write the agent now keeps its previous key; the server cancels the
  unclaimed rotation and re-arms it later
- **Config writes are atomic.** `os.WriteFile` truncated the file before
  writing, so a crash, power loss, or full disk mid-write left a truncated
  config and an agent with no loadable key. Now written to a temp file in the
  same directory, fsynced, permissions applied before it is reachable at its
  final name, then renamed into place
- `agent/main.go` reported version `0.6.0` regardless of the Makefile, which
  had drifted to `0.6.2`. The LDFLAGS stamp masked this for `make` builds but
  a plain `go build` produced a binary that misreported itself
- Typed errors in the reporter; `queue.Drain` deletes permanently-rejected
  results instead of retrying them forever
- `bundle_id` mismatches are logged rather than silently dropping the data

### Added
- `--reload` flag for in-place config refresh
- Split short-request vs streaming HTTP timeouts — `httpQuick` (30 s) for JSON
  calls, `httpStream` (no overall timeout, 30 s response-header timeout) for
  binary downloads, so a large test binary on a slow link is no longer killed
  by the JSON budget (0.6.1)

### Changed
- Go toolchain to 1.25.9; `golang.org/x/sys` 0.40.0 → 0.47.0

## Agent [0.6.0] - 2026-04-03

First tagged release of the Achilles Agent binary.

### Added
- Custom Go agent with enrollment, heartbeat, task execution, and self-updating
- Cross-platform support: Windows (amd64), Linux (amd64), macOS (amd64 + arm64)
- System service installation (systemd on Linux, SCM on Windows, launchd on macOS)
- Token-based enrollment with configurable TTL and max uses
- Heartbeat monitoring with real-time system metrics (CPU, memory, disk, uptime)
- Task queue with priority-based execution and state machine
- SHA256 binary verification before execution
- Self-update mechanism — agents poll for new versions and auto-apply
- Remote uninstall with two-phase cleanup (stop service + remove files)
- Enhanced `--status` diagnostics: service state, connection health, config validation
- Async task execution with Windows Job Objects for orphan process cleanup
- Azure/Entra ID credential flow for identity-tenant tests
- Bundle results fan-out for cyber-hygiene and intel-driven multi-stage controls
- Ad-hoc code signing for macOS via rcodesign

## [2.0.0] - 2026-04-03

Complete platform overhaul — custom agent system, multi-deployment support, Microsoft Defender integration, and release automation.

### Added

#### Agent System
- Custom Go agent (`agent/`) with enrollment, heartbeat, task execution, and self-updating
- Token-based enrollment with configurable TTL and max uses
- Heartbeat monitoring with real-time system metrics (CPU, memory, disk, uptime)
- Task queue with priority-based assignment and state machine (pending → assigned → downloading → executing → completed)
- SHA256 binary verification before execution
- Stdout/stderr capture with 1MB limit per execution
- Agent tagging system for filtering and bulk operations
- Agent admin dashboard with search, filtering, and status indicators
- Agent soft-delete and status management (active/inactive)
- Silent auto-polling on Agents and Tasks pages
- Self-update mechanism — agents poll for new versions and auto-apply
- System service installation (systemd on Linux, SCM on Windows)
- Cross-platform support: Windows/Linux × amd64/arm64
- Agent API key authentication middleware (separate from Clerk)
- Public binary download endpoint with rate limiting (10 req/15min)
- macOS support (darwin/amd64, darwin/arm64) with launchd service and ad-hoc code signing via rcodesign
- Remote uninstall with two-phase cleanup (stop service + remove files)
- Enhanced `--status` diagnostics: service state, connection health, config validation
- Async task execution with Windows Job Objects for orphan process cleanup
- Azure/Entra ID credential flow for identity-tenant tests
- Bundle results fan-out for cyber-hygiene and intel-driven multi-stage controls

#### Build System
- On-demand Go cross-compilation from the UI
- Target platform selection (Linux/Windows × amd64/arm64)
- Windows Authenticode code signing via osslsigncode
- Multi-certificate management — upload PFX/P12 or generate self-signed (up to 5)
- Active certificate tracking with label editing
- Embed dependency detection (`//go:embed` directive scanning)
- Embed file upload for tests that embed resources
- Build caching in `~/.projectachilles/builds/`
- Build metadata tracking (platform, filename, signed status, file size, timestamp)
- Certificate storage in `~/.projectachilles/certs/cert-<timestamp>/` subdirectories
- Legacy flat-file certificate migration on first `listCertificates()` call

#### Task Scheduling
- Recurring test execution schedules (once, daily, weekly, monthly)
- Timezone-aware scheduling with DST handling
- Randomized execution time option (office hours weekdays, anytime weekends)
- Per-task Elasticsearch index targeting for result isolation
- Task notes with version tracking and edit history
- Copy-to-clipboard for stdout/stderr in task detail view
- Schedule pause/resume and soft-delete
- Background scheduler processing with automatic next-run calculation

#### Analytics
- 30+ analytics query endpoints covering defense scoring, coverage, and error analysis
- Defense score trend with rolling-window aggregation (1–90 day windows)
- Defense score breakdowns by test, technique, category, hostname, severity, and organization
- Host-test matrix endpoint for heatmap visualization
- Threat actor coverage metrics
- Error rate trend analysis with stacked area chart
- Canonical error code mapping and redesigned error type chart
- Three-state result classification (Protected / Unprotected / Inconclusive)
- Paginated execution results with advanced multi-field filtering
- Available-values catalog endpoints (tests, techniques, hostnames, categories, severities, threat actors, tags, error names, error codes)
- Multi-index management — list indices, create indices, set active index pattern
- Canonical test count with rolling 90-day window for stable coverage denominators
- Nested donut chart for category/subcategory breakdown
- Clickable hosts in "Others" aggregation with drill-down
- Forward-fill (LOCF) for defense score trend gaps
- Environment variable support for Elasticsearch configuration
- User-configured settings take priority over environment variables
- Auto-test connection on save for immediate UX feedback
- Fire-and-forget result ingestion — agent results auto-ingest to ES asynchronously
- Microsoft Defender integration — Secure Score, Alerts v2, Control Profiles via Graph API
- 9 Defender analytics endpoints (secure-score, alerts, controls, cross-correlation)
- Test-alert detection correlation between F0RTIKA results and Defender alerts
- Dual Defense Score display with real score trend line overlay
- Risk acceptance for individual security controls
- Archive executions feature
- Shared FilterBar across Analytics Dashboard tabs

#### Alerting & Notifications
- Threshold-based trend alerting with configurable score drop/absolute thresholds
- Slack alerting via Block Kit formatted messages
- Email alerting via Nodemailer with HTML templates
- Alert settings UI with Slack webhook and SMTP configuration
- NotificationBell component with alert dropdown in top bar
- Alert dispatch hooked into result ingestion pipeline

#### Browser
- Git-synced test library with automatic repository sync
- Favorites and recent views with localStorage persistence
- Version, author, and Git modification dates on test cards
- Copy-to-clipboard for detection rules and test artifacts
- Build, sign, and download test binaries from test detail pages
- Searchable test selector in task creation dialog
- MITRE ATT&CK coverage matrix with visual technique heatmap
- Browse overview dashboard with 3-tab layout (overview, matrix, list)
- Execution drawer for running tests directly from browse page
- Category legend and metric card subtitles on overview

#### Docker & Deployment
- Docker Compose support with multi-service configuration (frontend, backend)
- Optional Elasticsearch profile (`--profile elasticsearch`)
- Elasticsearch seeding service with 1000 synthetic results
- Interactive setup wizard (`setup.sh`) with TUI (whiptail/dialog)
- Non-interactive setup mode for automation
- ngrok tunnel support with configurable domains
- ENCRYPTION_SECRET for stable encryption across container restarts
- Health checks for backend and Elasticsearch services
- Go toolchain and osslsigncode in Docker image for builds
- Fly.io deployment with custom domains, volumes, and documentation
- Render.com deployment with Blueprint and persistent disk
- Railway deployment with private networking and AGENT_REPO_URL git sync
- Vercel serverless deployment with Turso, Vercel Blob, and Crons
- Backend-serverless (`backend-serverless/`) — independent fork for Vercel
- Pure-JS certificate generation via node-forge for serverless environments
- Client-side Blob upload for large binaries on Vercel
- Upload pre-built binary support for all deployment targets

#### Frontend
- Collapsible sidebar layout
- Dark/light theme improvements with consistent text colors
- Responsive design updates across all modules
- Endpoints dashboard redesign with donut charts, task activity, and version metrics
- Fullscreen expand dialog for task output
- Collapsible Scheduled Tasks section on Tasks page
- Rich test info modal in Executions detail panel

#### Visual Themes
- Neobrutalism visual theme with hot pink/magenta accent
- Hacker Terminal visual theme with phosphor scanline effects
- Green/amber phosphor variant toggle for Hacker Terminal
- Theme selector in settings

#### Authentication
- Clerk authentication with social login (Google, Microsoft, GitHub)
- `RequireAuth` component for route protection
- `useAuthenticatedApi` hook for automatic JWT injection
- Session isolation per authenticated user
- Rate limiting on authentication endpoints (20 req/15min)

#### Release Management
- Semi-automated release flow with Claude Code `/release` command
- GitHub Actions release workflows for platform and agent binary releases
- Conventional commit validation hooks
- CHANGELOG generation from commits via `/changelog` command
- Pre-push tag consistency validation

### Changed
- **BREAKING**: Removed LimaCharlie integration — replaced by custom agent system
- **BREAKING**: All routes now require Clerk authentication (Browser was previously public)
- **BREAKING**: Endpoints module replaced by Agents module
- Replaced stacked bar charts with horizontal single-bar layout for clarity
- Replaced dashboard widgets with simpler alternatives
- Migrated charts to consistent UI patterns
- Redistributed analytics filters — date range in tab bar, filter panel in table toolbar
- ASCII banner updated from "PROJECT" to "ACHILLES"
- Start script supports `--daemon` mode for background operation and `-k` flag for killing existing processes

### Fixed
- SQLite UTC timestamp parsing in `timeAgo` display
- Docker env file no longer overrides `AGENT_SERVER_URL` from env_file
- Agent build copies source to temp directory for read-only Docker mounts
- Elasticsearch field mapping queries for enriched fields
- Index pattern selection persistence across sessions
- Stacked bar charts showing all data series correctly
- Analytics setup redirect loop
- Tab parameter preservation when syncing filter URL params
- Non-conclusive results excluded from defense score calculations
- Dashboard data refresh when credentials or index pattern change
- Non-test data filtered from analytics queries
- LOCF threshold logic for sparse trend data
- Synthetic data generator error code distribution
- Local Docker ES support with no-auth and correct field mappings
- Elasticsearch Python client pinned to v8 for ES 8.17 compatibility
- Setup script guarded `&&` conditionals against `set -e`
- Setup wizard plain-text newline rendering
- Delete filter alignment in agent management
- Windows SCM handshake in agent service installation
- Agent version reporting
- Task creator dialog effect stabilization and checkbox visibility
- Tag API route alignment between frontend and backend
- Stale task detection — tasks auto-fail when agent goes offline during execution
- Group-aware pagination for Executions table (replace ES collapse with terms agg)
- Exclude cyber-hygiene from detection rate calculation
- Cap Secure Score category percentages at 100%
- Exclude deprecated controls from Secure Score category maxScore
- Async task execution with Windows Job Objects for orphan process cleanup
- Action buttons column moved to left side of table for discoverability
- Agent update tasks patched to executing status before running
- nginx host-not-found crash on PaaS without Docker Compose DNS

### Security
- Upgraded React to 19.2.3 (CVE-2025-55182 patch)
- Code signing for test binaries with Authenticode
- Certificate password encryption at rest
- Enrollment token validation with TTL and usage limits
- Agent API key authentication (separate from web UI)
- SHA256 binary verification in agent executor
- Resolved all Dependabot security vulnerabilities
- Added Dependabot configuration for automated dependency updates
- Semgrep SAST in CI with 11 community rulesets + 5 custom rules
- Microsoft Defender integration credentials encrypted at rest (AES-256-GCM)
- Alert service credentials (Slack webhook, SMTP password) encrypted at rest

## [1.0.0] - 2024-12-10

### Added

#### Core Platform
- Unified startup script (`start.sh`) with smart port detection and fallback
- Frontend/backend architecture with API proxying
- Dark/light theme support with system preference detection
- Error boundary for graceful error handling

#### Browser Module
- Security test browsing and viewing
- Test detail pages with metadata display
- File viewer for test artifacts
- Search and filtering capabilities

#### Analytics Module
- Elasticsearch integration for test results
- Settings-based authentication flow
- Dashboard with defense score metrics
- Trend visualization over time
- Technique breakdown analysis
- Test execution history

#### Endpoints Module
- LimaCharlie integration for endpoint management
- Session-based authentication with rate limiting
- Organization management
- Sensor inventory and status monitoring
- Real-time endpoint telemetry

#### UI Components
- Shared component library (Button, Card, Input, Select, Tabs, Badge, Alert, Spinner)
- Responsive layout with mobile support
- Accessible UI following WCAG guidelines

#### Developer Experience
- TypeScript throughout (frontend and backend)
- Path aliases (`@/` for imports)
- Hot reload for development
- Comprehensive CLAUDE.md for AI-assisted development

### Security
- Helmet.js for security headers
- CORS configuration
- Rate limiting on authentication endpoints
- Secure session management
- Input validation with Zod

---

## Version History

| Version | Date | Description |
|---------|------|-------------|
| 2.3.0 | 2026-10-22 | CrowdStrike Falcon integration, on-prem LAN installer, latest-result Defense Score, execution report, security hardening |
| Agent 0.7.0 | 2026-10-22 | Per-stage descriptions, ASR pre-execution blocks reported as exit 260 |
| 2.2.0 | 2026-09-24 | Agent update hardening, responsive console, new landing, real `/api/health` version, Dependabot and CI supply-chain hardening |
| Agent 0.6.7 | 2026-09-24 | Launch check with rollback, locale-safe fallback restart, repeat-install guard, update task results accepted |
| 2.1.0 | 2026-09-01 | f0 console restyle, unified Security Dashboard, flat navigation, API keys, self-hosted targets |
| 2.0.0 | 2026-04-03 | Custom agent, multi-deployment, Defender integration, release tooling |
| Agent 0.6.3 | 2026-09-01 | Key-rotation and config-write durability fixes; HTTP timeout split |
| Agent 0.6.0 | 2026-04-03 | First tagged agent binary release |
| 1.0.0 | 2024-12-10 | Initial release |

[Unreleased]: https://github.com/projectachilles/ProjectAchilles/compare/v2.12.0...HEAD
[2.12.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.11.0...v2.12.0
[2.11.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.10.1...v2.11.0
[2.10.1]: https://github.com/projectachilles/ProjectAchilles/compare/v2.10.0...v2.10.1
[2.10.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.9.1...v2.10.0
[2.9.1]: https://github.com/projectachilles/ProjectAchilles/compare/v2.9.0...v2.9.1
[2.9.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.8.0...v2.9.0
[2.8.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.7.0...v2.8.0
[2.7.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.6.1...v2.7.0
[2.6.1]: https://github.com/projectachilles/ProjectAchilles/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.3.1...v2.4.0
[2.3.1]: https://github.com/projectachilles/ProjectAchilles/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.2.0...v2.3.0
[Agent 0.7.6]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.7.4...agent-v0.7.6
[Agent 0.7.4]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.7.3...agent-v0.7.4
[Agent 0.7.3]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.7.2...agent-v0.7.3
[Agent 0.7.2]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.7.1...agent-v0.7.2
[Agent 0.7.1]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.7.0...agent-v0.7.1
[Agent 0.7.0]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.6.7...agent-v0.7.0
[2.2.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.1.0...v2.2.0
[Agent 0.6.7]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.6.3...agent-v0.6.7
[2.1.0]: https://github.com/projectachilles/ProjectAchilles/compare/v2.0.0...v2.1.0
[Agent 0.6.3]: https://github.com/projectachilles/ProjectAchilles/compare/agent-v0.6.0...agent-v0.6.3
[Agent 0.6.0]: https://github.com/projectachilles/ProjectAchilles/releases/tag/agent-v0.6.0
[2.0.0]: https://github.com/projectachilles/ProjectAchilles/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/projectachilles/ProjectAchilles/releases/tag/v1.0.0
