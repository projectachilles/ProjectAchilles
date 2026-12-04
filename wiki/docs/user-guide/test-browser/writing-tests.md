---
sidebar_position: 8
title: "Writing Tests for Achilles"
description: "What a security test must contain for ProjectAchilles to list, build, run and score it: layout, metadata, exit codes, multi-stage results, embedding, builds and signing."
---

# Writing Tests for Achilles

This page is for people who write security tests in their organization's own Git repository (see [Your Own Test Library](./own-test-library.md)) or in the local custom folder (see [Custom Tests](./custom-tests.md)). It says what a test must contain, and why: what the console reads to list a test, how it builds it, and how the test's exit code becomes a score.

A test is a Go program mapped to MITRE ATT&CK. The console syncs the repository, builds each test for its target operating system, signs it, sends it to the agents and runs it. The agent reports the test's **exit code** (and, for a multi-stage test, a `bundle_results.json` file), and the console turns that into the result that the Defense Score counts.

## Start from the template

The test library template, `projectachilles/test-library-template` on GitHub (it will be published there), is a repository to copy. It holds:

- the layout the console reads (`tests_source/` with the four category folders);
- the shared test kit (the logger and the organization resolver) and `KIT_VERSION`;
- two sample tests, a single-binary one and a multi-stage one with `build_all.sh` and `bundle_results.json`;
- `scripts/new-test.sh`, which starts a new test from an existing one (the same rules as `achilles tests new`);
- `AGENTS.md`, the authoring contract in full, for people and for AI coding assistants;
- `.github/workflows/validate.yml`, which checks every push and pull request with the console's own rules and compiles the tests that changed.

To start a test, copy the one closest to what you need under a new UUID:

```bash
achilles tests new intel-driven --from <uuid-of-a-sample> --name "My attack chain"
# or, without the CLI:
scripts/new-test.sh intel-driven <uuid-of-a-sample> "My attack chain"
```

Before you push, check the repository offline: `achilles tests validate .` (see [Test Commands](../cli/test-commands.md)). It applies the same checks as the console, so what it reports is what the console's library report will show, build failures aside (see [Library Problems](./library-problems.md)).

## The test folder

Each test is a folder named with its UUID (lower case), inside a category folder: `tests_source/<category>/<uuid>/`. The categories are `cyber-hygiene`, `intel-driven`, `mitre-top10` and `phase-aligned`. A folder whose name is not a UUID is not a test, and a test folder that is a symbolic link is not read.

| File | What the console does with it |
|------|-------------------------------|
| `<uuid>.go` | The test's main file. Its metadata header names the test. Required. |
| `README.md` | The `## Overview` section is the test's description; it holds the test score. Required. |
| `<uuid>_info.md` | The info card: a score heading, stage headings, validator descriptions. |
| `test_logger.go`, `test_logger_<os>.go`, `org_resolver.go` | The shared kit, copied unchanged. The console reads their kit markers. |
| `go.mod`, `go.sum` | The test's module. |
| `stage-<technique>.go` | One per stage of a multi-stage test. |
| `build_all.sh` | When present, the console runs it instead of `go build`. |
| `<uuid>_references.md` | Shown in the **References** tab. |
| Detection and defense files | Shown in the **Detection** and **Defense** tabs (see [below](#detection-and-defense-files)). |
| `*.html` | Diagrams: `<name>_attack_flow.html` and `kill_chain.html` get their own tabs. |

The console reads files at the top of the test folder. What the tabs show is described in [Test Detail Pages](./test-detail-pages.md).

## Metadata header

The first `/* ... */` comment of `<uuid>.go` is the metadata header, one `KEY: value` per line. A build tag above it is fine; any other block comment above it is read instead of it.

```go
//go:build windows

/*
ID: 3f6c1a2e-8b4d-4c5e-9a7f-1d2e3f4a5b6c
NAME: Credential dumping through LSASS memory access
TECHNIQUES: T1003.001, T1562.001
TACTICS: credential-access, defense-evasion
SEVERITY: high
TARGET: windows-endpoint
COMPLEXITY: medium
THREAT_ACTOR: N/A
SUBCATEGORY: credential-theft
TAGS: lsass, minidump
AUTHOR: example-org red team
CREATED: 2026-12-04
*/
package main
```

| Field | What the console does with it |
|-------|-------------------------------|
| `ID` | Must equal the folder's UUID (otherwise the `id_mismatch` warning) |
| `NAME` | The test's name. Without a `NAME:` line the header is not recognised (`no_metadata_header`) |
| `TECHNIQUES` | ATT&CK technique IDs, comma-separated (`T1003.001`) |
| `TACTICS` | Tactic names in kebab case, comma-separated (`defense-evasion`) |
| `SEVERITY`, `TARGET`, `COMPLEXITY`, `THREAT_ACTOR`, `SUBCATEGORY`, `TAGS`, `AUTHOR`, `CREATED`, `UNIT` | Read and kept with the test. `THREAT_ACTOR: N/A` means none |
| `INTEGRATIONS` | Integrations the test needs. With `azure`, the console passes the Azure integration's credentials to the test as `AZURE_*` environment variables |
| `ISACA_CONTROLS`, `CISA_DOMAINS`, `COBIT_OBJECTIVES` | Compliance mappings, comma-separated; `N/A` means none |

Field names are not case-sensitive. A field the console does not know (for example `SOURCE_URL`) is ignored, and a malformed value is dropped without an error. Never write `*/` in a value: it ends the comment.

## README, score and info card

`README.md` needs an `## Overview` section and a score line. The first paragraph of the overview is the test's description in the console.

```markdown
# Credential dumping through LSASS memory access

**Test Score**: **8.5/10**

## Overview

Opens a handle to LSASS and writes a minidump, the way common credential
stealers do. Checks whether endpoint protection stops the access.
```

The score rates the test (its realism and quality), not the endpoint. The colon is outside the bold markers: `**Test Score**: **8.5/10**`. The info card can carry the score instead, as a heading: `## Test Score: 8.5/10`. When both have one, the info card's wins. A test with neither reads `no_score`.

A line in the README of the form `**T1003.001**:` also adds that technique to the test, as does `**MITRE ATT&CK**: T1003.001, T1562.001` in the info card. The console lists the union of the header's, the README's and the info card's techniques.

The info card (`<uuid>_info.md`) is optional for the contract check, but it is where the console reads two more things:

- **Stage headings**: `### Stage 1 — Process access (T1003.001, T1562.001)`. When the heading names the stage's own technique, the other techniques in the line are added to that stage, and the title names the stage when its source file has no `STAGE <n>:` comment.
- **Bundled validators** (cyber-hygiene bundles): a `## Bundled Validators` section with `### 1. Validator name` headings. The first line under each heading is that validator's description.

## Exit codes

The exit code is the result. Decide it from what happened on the endpoint.

| Code | Return it when | In the Defense Score |
|------|----------------|----------------------|
| `101` | The technique ran to completion and nothing stopped it | Unprotected, or Detected when a connected EDR's own alert names the run (Detected is counted as protected in the combined score) |
| `105` | A file the test wrote was removed by protection (quarantined), confirmed by checking for it after a short wait | Protected |
| `126` | An action was blocked, and the test has positive evidence of the block | Protected |
| `127` | A binary the test started was quarantined on execution | Protected |
| `999` | The test could not run: a prerequisite is missing, or something failed unexpectedly | Not scored; counted in the error rate. Scored as Prevented when a connected EDR's own alert on that stage shows it killed, quarantined or blocked it |

**Positive evidence only.** Return `105`, `126` or `127` only when the test saw protection act: its own file is gone, an operation that normally succeeds failed with the error a protection layer gives, a process was killed. An unexplained failure is `999`, never a block code. A test that falls back to "blocked" claims an endpoint stopped an attack when nothing did.

The vendored Prelude endpoint library maps `Endpoint.UnexpectedTestError` to exit code `1`, not `999`. Define your own constant (`const ExitTestError = 999`) and use it.

Two codes come from the agent, never from a test:

- **`260`**: on Windows, the operating system refused to start the test binary ("Access is denied"): an EDR or antivirus, or an application-control rule such as Microsoft Defender ASR, blocked the launch. The technique never ran, so it is not scored, unless a connected EDR's own alert proves the EDR blocked it: then it becomes `126`. Microsoft Defender never supplies that evidence, so a launch blocked by a Defender ASR rule stays `260`.
- **`259`**: the run exceeded its time limit. Counted in the error rate.

`0` and `1` from a test are not results either: they count in the error rate. The full reference, with EDR correlation and every label, is [Exit Codes & Outcomes](../analytics/exit-codes-and-outcomes.md); how the score is computed is [Defense Score](../analytics/defense-score.md).

## Multi-stage tests and `bundle_results.json`

A test of one or two techniques is one binary. For a chain of three or more, use an orchestrator and one stage binary per technique: a block is then attributed to one technique, and a stage that protection quarantines does not take the others with it. The multi-stage sample in the template shows the pattern.

- Stage sources are `stage-<technique>.go` (`stage-T1082.go`). The console lists each as a stage of the test, with the `STAGE_ID` constant as its number and a `STAGE <n>: <name>` comment as its name.
- Stage binaries are built and embedded by the test's `build_all.sh` (see [Builds](#how-the-console-builds-a-test)).

To get one result per stage, the test writes `bundle_results.json`. Each entry in `controls` becomes a result of its own, stored under the test ID `<uuid>::<control_id>`, with its own exit code and techniques. Cyber-hygiene bundles use the same file with one entry per configuration check.

```json
{
  "schema_version": "1.0",
  "bundle_id": "3f6c1a2e-8b4d-4c5e-9a7f-1d2e3f4a5b6c",
  "bundle_name": "Credential dumping through LSASS memory access",
  "bundle_category": "intel-driven",
  "bundle_subcategory": "credential-theft",
  "overall_exit_code": 126,
  "controls": [
    {
      "control_id": "T1003.001",
      "control_name": "Process access",
      "exit_code": 126,
      "compliant": true,
      "severity": "high",
      "category": "intel-driven",
      "techniques": ["T1003.001"],
      "tactics": ["credential-access"],
      "skipped": false,
      "details": "OpenProcess on lsass.exe was refused",
      "description": "Opens a handle to LSASS with read access"
    }
  ]
}
```

- `bundle_id` must equal the test's UUID. Otherwise the agent ignores the file and the run is one result, from the exit code.
- Each control's `control_id` must be unique in the test; for a stage, use its technique. `category` is the test's category.
- The fields the agent passes on are `control_id`, `control_name`, `validator`, `exit_code`, `compliant`, `severity`, `category`, `subcategory`, `techniques`, `tactics`, `expected`, `actual`, `details`, `skipped`, `error_message` and the optional one-line `description`. Others are dropped.
- A stage that the chain never reached has `"skipped": true` and exit code `0`. It is shown as Skipped and left out of the score and the error rate.
- With a valid file, the controls are the results; the run's own exit code is kept only on the task.

The kit writes this file for you: `WriteStageBundleResults(...)` in `test_logger.go`, called on every exit path once the chain has ended. It turns a stage that ran (exit `0`) into `101`, keeps `105`, `126`, `127` and `999`, and marks skipped stages.

**Where the agent reads it.** The agent gives each run a folder of its own in the `F0_BUNDLE_DIR` environment variable and reads `bundle_results.json` there first. Then it reads it from the log folder (`C:\F0`, `/tmp/F0`, where the kit writes it), but only from a real folder (not a link) that, on Linux and macOS, is owned by root or the agent and not writable by group or others. The file must be a regular file of at most 16 MiB.

## Embedded files

A test is one binary: everything it needs on the endpoint is embedded with `//go:embed`. Three rules follow from how the console reads those lines.

**Name what the build makes, or it must be uploaded.** The console lists each embedded file of a test, from the first name on each `//go:embed` line. A file that is not in the repository must be built by `build_all.sh` or uploaded in the console before **Build & Sign** is available. In a test with a `build_all.sh`, the console treats a file as built by the script (shown as Auto-built) when its name matches a Go source of the test: `foo.exe` for `foo.go`, `validator-defender.exe` for `validator_defender.go`, or `<uuid>-T1082.exe` (and `.exe.gz`) for `stage-T1082.go`; or when `build_all.sh` names it in `go build -o <name>`, or creates it with `mkdir` (an embedded folder). Put a file that must be uploaded on its own `//go:embed` line, by its exact name: a pattern or a second name on the line is not listed for upload, and an uploaded file is tracked for versions only when it is listed.

**Never embed a file the version fingerprint leaves out.** Every test has a version, a fingerprint of its build inputs (see [Test Versions](./test-versions.md)). Documentation and detection content is left out of it: files ending in `.md`, `.html`, `.kql`, `.yar`, `.yara` or `.ndjson`, and the files named `<uuid>_sigma_rules.yml`, `<uuid>_dr_rules.yaml`, `<uuid>_hardening.ps1`, `<uuid>_hardening_<word>.ps1` and `<uuid>_hardening_<word>.sh`. A test that embeds one of them, by name, through a pattern such as `*.ps1`, or inside an embedded folder, gets the `embeds_left_out` warning: its builds read **Unknown build** and its results **version unknown**, and rebuilding does not help. Give an embedded script a name that is a build input, for example `apply_hardening.ps1`.

**Shared code changes every test that uses it.** For a test synced with Git, the fingerprint also covers `preludeorg-libraries/`, the category's `shared/` folder, `utils/resolve_org.sh` and `utils/codesign/`. A change there makes every test that builds with them read **Rebuild needed** after the Sync. Tests in the local custom folder are fingerprinted from their own folder only.

Never commit build outputs (`*.exe`, `*.exe.gz`, `build/`).

## Target operating system

The console builds a test for one operating system, from its Go build tags:

1. the `//go:build` line of `<uuid>.go`;
2. else, when the test's other `.go` files are tagged for exactly one operating system, that one;
3. else (no tags, or tags for several systems), the **Target Platform** set in **Settings → Tests** (Windows by default).

Only the first word after `//go:build` is read, and it must be `windows`, `linux` or `darwin`, within the first 20 lines of the file. The architecture always comes from **Settings → Tests**. A `build_all.sh` that produces binaries for several systems can ship one per system: the console keeps each one whose system the build tags name, and sends each agent the one for its own system.

| System | Build tag | Binary | Log folder (`LOG_DIR`) | Decoy folder (`ARTIFACT_DIR`) |
|--------|-----------|--------|------------------------|-------------------------------|
| Windows | `//go:build windows` | `<uuid>.exe` | `C:\F0` | `c:\Users\fortika-test` |
| Linux | `//go:build linux` | `<uuid>` | `/tmp/F0` | `/home/fortika-test` |
| macOS | `//go:build darwin` | `<uuid>` | `/tmp/F0` | `/Users/fortika-test` |

The kit's `test_logger_<os>.go` files declare `LOG_DIR` and `ARTIFACT_DIR`; copy the one for each system the test targets. Before and after every run the agent empties the top level of the log folder and the decoy folder. In the log folder it keeps undo files (a name containing `cleanup`, `restore`, `backup` or `state`, in any case) and, after the run, `test_execution_log.json`, `test_execution_log.txt` and `bundle_results.json`. A test that leaves a file to undo its changes later must name it that way and keep it in the log folder: nothing is kept in the decoy folder.

## How the console builds a test

**Without `build_all.sh`**, in the test folder: `go mod init` when there is no `go.mod`, then `go mod tidy`, `go mod download` and `go build -o <output> .`, with `GOOS`, `GOARCH` and `CGO_ENABLED=0` set. The whole folder is one program, so it must hold exactly one `main()`. The console puts the test's `go.mod` and `go.sum` back as they were afterwards.

**With `build_all.sh`**, the console runs it with `bash`, for a test in a category folder from the repository root (the folder that holds `tests_source/`), with the same `GOOS`, `GOARCH` and `CGO_ENABLED=0`. Find files from the script's own location, not the working folder. The script must leave the final binary at `build/<uuid>/<uuid>.exe` (or `<uuid>` for Linux and macOS) inside the test folder (or the repository root), or as `<uuid>.exe` in the test folder; otherwise the build fails with `build_all.sh completed but output binary not found`.

**The environment is an allowlist**, never the backend's own environment, so the backend's secrets are not in it. It holds the process basics (`PATH`, `HOME`, `USER`, `TMPDIR`, locale), the Go toolchain variables (`GOPATH`, `GOCACHE`, `GOPROXY`, `GOPRIVATE`, `GOFLAGS` and the like), proxy and CA settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`), `JAVA_HOME`, and names starting with `LC_`, `DOTNET_` or `NUGET_`. An administrator adds names with `BUILD_ENV_PASSTHROUGH` (comma-separated) on the backend. It is not a sandbox: the script runs as the backend's user.

**Signing variables.** When Windows is one of the test's target systems and the console has an active signing certificate, `build_all.sh` also gets:

- `F0_SIGN_CERT_PATH`: the path of the certificate (a PFX file);
- `F0_SIGN_CERT_PASS_FILE`: a temporary file holding its password, removed when the script ends. Pass it to `osslsigncode` with `-readpass`, never on a command line.

Sign every stage binary with them **before** embedding it. Without them (a local build, or CI), build unsigned and say so.

Each build step (`go mod`, `go build`, the script) has five minutes.

## Signing

The console signs the binary it built: Windows binaries with Authenticode (`osslsigncode` and the active certificate), macOS binaries ad hoc (`rcodesign`). Linux binaries are not signed. A signing failure does not fail the build; the binary is kept unsigned. A binary that the test embeds, and a Windows binary that `build_all.sh` makes beside the binary for another system, are signed only if the script signs them. See [Building & Signing](./building-signing.md) and, for what signing does and does not get past on an endpoint, [Endpoint Prerequisites](../../deployment/endpoint-prerequisites.md).

## Detection and defense files

Ship with each test the rules that detect it and the changes that defend against it. The console shows them by file name:

| Tab | File names |
|-----|------------|
| **Detection** | `<uuid>_sigma_rules.yml`, `<uuid>_elastic_rules.ndjson`, and any `.kql`, `.yar`, `.yara` or `.ndjson` file |
| **Defense** | Names containing `_DEFENSE_GUIDANCE` (for example `<uuid>_DEFENSE_GUIDANCE.md`), `_dr_rules` (`<uuid>_dr_rules.yaml`, LimaCharlie D&R) or `_hardening` (`<uuid>_hardening.ps1`) |

Use these exact names. Under them, editing a rule shows as "documentation changed" and never asks for a rebuild. Under another name, a `.yml`, `.yaml`, `.ps1` or `.sh` file counts as source: each edit makes the test read **Rebuild needed**.

## Kit version and markers

The kit (the logger `test_logger*.go`, the organization resolver `org_resolver.go`, and the results protocol) has a version. The repository says which one it carries in a `KIT_VERSION` file at its root: one positive integer. Each kit file in a test begins with the marker line `// achilles-kit: <n>`, followed by a blank line.

- A repository whose `KIT_VERSION` is missing, unreadable or below the oldest version the console supports is reported as outdated (`kit_outdated`).
- A kit file in a test whose marker is below that version is the `kit_marker_below_min` warning. The console reads the markers of the kit files at the top of the test folder; a kit file without a marker is not reported.

Never edit kit files inside a test. To update a repository's kit, copy from the latest template:

1. Copy `KIT_VERSION`, `preludeorg-libraries/`, `utils/codesign/`, `utils/resolve_org.sh`, `utils/resolve_es.sh`, `scripts/new-test.sh`, `.github/workflows/validate.yml` and `AGENTS.md` over yours, and read the template's `AGENTS.md` for what changed.
2. In each test that should follow the new kit, replace `test_logger.go`, its `test_logger_<os>.go` files and `org_resolver.go` with the template sample's copies, and check that each starts with the new marker.
3. Run `achilles tests validate .` and fix what it reports.
4. Commit, push, **Sync** in the console, then **Build & Sign** the changed tests.

The new kit files change those tests' fingerprints, and a change under `preludeorg-libraries/` or `utils/` changes the fingerprint of every test that builds with it: after the Sync they read **Rebuild needed**. That is expected.

## Before you push

1. `achilles tests validate .` reports nothing (see [Test Commands](../cli/test-commands.md)). The template's CI runs it on every push.
2. The test builds for its target system (`go build .` or `./build_all.sh`).
3. It ran on a test endpoint, and its exit code says what really happened there.
4. The README, the info card and the score agree.
5. No certificate, password, token or build output is staged.
