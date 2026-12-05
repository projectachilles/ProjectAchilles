---
sidebar_position: 7
title: "Library Problems and How to Fix Them"
description: "What the library report says about your own test library, and how to fix each finding."
---

# Library Problems and How to Fix Them

When your organization uses [its own test library](./own-test-library.md), the console checks the library and reports what it finds: the sources it reads, tests that override others, and problems in individual tests. A problem never removes a test from the library. It tells you what to fix so the test is read correctly.

The report is available at `GET /api/browser/library` for anyone who can read the test library. The same report is shown in Settings, then Tests, in the **Test library** card: sources, overrides, problems (each code links to its entry below) and **Not in the library**.

![Test library card marked Needs attention: a near_category_name finding on the local folder, an override, no_overview problems per test, and Not in the library](/img/screenshots/test-library-card.png)

The same checks run offline, before you push: [`achilles tests validate`](../cli/test-commands.md) uses the console's own code, so it finds every problem below that the console finds, except build failures (only a build on the server can fail). Each code links to its entry here from the console and from the command's output.

The card's status says how urgent the report is:

- **Sync failed** (red): a source's last sync failed.
- **Needs attention** (amber): a problem, a layout finding or an outdated kit in a library you write: your own repository, the local folder, or the main library when `TESTS_REPO_URL` names your repository instead of f0_library.
- **OK**: findings about f0_library only. They are still listed, but you do not author that library.
- **No problems**: nothing to report.

## Where the report comes from

- **Sources.** One entry per source (folder, own repository, main library), with its sync state, commit, test count, kit version and layout findings. Your own repository is shown as **Your library** followed by the repository's name. The local folder exists on every install, so the card lists it only when it holds tests or has a finding.
- **Overrides.** Tests of your library that have the same UUID as a test in a source with lower precedence. Yours is the one listed.
- **Problems.** Every listed test with at least one warning, or whose last build failed.

## Layout findings (per source)

| Code | What it means | How to fix | Found by |
|------|---------------|------------|----------|
| <a id="uuid_outside_category"></a>`uuid_outside_category` | A test folder (named by UUID) sits directly in `tests_source/` (or in the local folder) while other folders there are categories. The console reads tests inside category folders only. | Move the folder into a category folder such as `intel-driven/`. | The console and `achilles tests validate` |
| <a id="near_category_name"></a>`near_category_name` | A folder looks like a category but is spelled differently (for example `Intel_Driven`). | Rename it to the exact category name, lowercase with hyphens. | The console and `achilles tests validate` |
| <a id="near_uuid_name"></a>`near_uuid_name` | A folder name is 32 to 40 hex digits and hyphens but is not a valid UUID (wrong length or hyphen placement), so it is not read as a test. | Rename it to the test's exact UUID. | The console and `achilles tests validate` |
| <a id="source_root_refused"></a>`source_root_refused` | The source's root folder does not exist, is unreadable, or is not accepted as a test source: for a Git source, a repository with no top-level `tests_source/` folder, or one where it is a symbolic link or lies outside the clone. The source lists no tests. | Check that the repository synced, and that its tests are under a top-level `tests_source/` folder that is a real folder, not a link. See [Your Own Test Library](./own-test-library#repository-layout). | The console and `achilles tests validate` |

## Test warnings

| Code | What it means | How to fix | Found by |
|------|---------------|------------|----------|
| <a id="no_main_go"></a>`no_main_go` | `<uuid>.go` is missing from the test folder. | Add the test's main Go file, named by its UUID. | The console and `achilles tests validate` |
| <a id="no_metadata_header"></a>`no_metadata_header` | The main Go file has no leading `/* ... */` comment with a `NAME:` line. | Add the metadata header comment with `NAME:` and the other fields. | The console and `achilles tests validate` |
| <a id="id_mismatch"></a>`id_mismatch` | The `ID:` in the header differs from the folder's UUID. | Make the header's `ID:` equal the folder name. | The console and `achilles tests validate` |
| <a id="no_overview"></a>`no_overview` | `README.md` has no `## Overview` section. | Add an `## Overview` section describing the test. | The console and `achilles tests validate` |
| <a id="no_score"></a>`no_score` | No test score was found. | Add `**Test Score**: **n/10**` to `README.md`, or a `## Test Score: n/10` heading to the `<uuid>_info.md` card. | The console and `achilles tests validate` |
| <a id="kit_marker_below_min"></a>`kit_marker_below_min` | A kit file in the test (`test_logger*.go` or `org_resolver.go`) carries a `// achilles-kit: <n>` marker below the minimum. | Update the kit files from the current shared test kit. | The console and `achilles tests validate` |
| <a id="embeds_left_out"></a>`embeds_left_out` | The test embeds a file that the version fingerprint leaves out, so a change to it is not seen as a new version. | Stop embedding the file, or give it an extension the version fingerprint tracks (not `.md`, `.html`, `.kql`, `.yar`, `.yara`, `.ndjson`, and not a `<uuid>_sigma_rules.yml`, `<uuid>_dr_rules.yaml`, `<uuid>_hardening.ps1`, `<uuid>_hardening_<word>.ps1` or `<uuid>_hardening_<word>.sh` name). Otherwise the warning stays and the file's changes are not tracked as a new version. | The console and `achilles tests validate` |

<a id="kit_outdated"></a>

## The shared test kit and `KIT_VERSION`

Tests use a shared kit: the logger and the organization resolver. A library states which kit version it carries in a `KIT_VERSION` file at the repository root (one positive integer). Each kit file in a test also carries a marker line, `// achilles-kit: <n>`. The minimum version is `1`.

A Git source whose `KIT_VERSION` is missing, unreadable or below the minimum is reported as outdated (`kit_outdated`). How to fix: add a `KIT_VERSION` file, or update the kit from the latest template (see [Writing Tests for Achilles](./writing-tests.md#kit-version-and-markers)). A marker below the minimum in one test is the `kit_marker_below_min` warning.

Found by the console (for each Git source) and by `achilles tests validate` (when you give it a repository root, the folder that holds `tests_source/`).

:::note[f0_library]
f0_library is checked like any other Git source; it carries `KIT_VERSION` 1. A console whose copy of f0_library was last synced before that file was added reports it as outdated until the next **Sync**. When f0_library is not your organization's library, that finding is listed but the card stays **OK**.
:::

## Build failures

When a build of a test fails, the console keeps the time and the failure message with the test. The report lists the test under Problems.

:::info[Who sees the message]
Only users who can build tests see the failure message. Everyone who can read the library sees that a build failed and when.
:::

A new successful build is the way to clear it: fix the cause, then build the test again.

Found by the console only: `achilles tests validate` does not build tests.
