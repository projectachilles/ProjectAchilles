---
sidebar_position: 9
title: "Test Commands"
description: "Check your own test repository offline with achilles tests validate, and start a new test with achilles tests new."
---

# Test Commands

The `tests` commands are for people who write security tests in their organization's own repository (see [Your Own Test Library](../test-browser/own-test-library.md) and [Writing Tests for Achilles](../test-browser/writing-tests.md)).

```bash
achilles tests validate [path]
achilles tests new <category> --from <uuid> [--name "<name>"] [--root <path>]
```

Both run **offline**: they read and write the folder only. They need no server URL, no sign-in and no network, so they run the same on a laptop and in CI. Install the CLI from a release binary (see [Overview & Installation](./overview.md#release-binaries)); `achilles tests` with no subcommand prints help.

## tests validate

Checks a test repository with the console's own code: the functions the console runs when it reads a library. A folder that passes here passes the console's checks too, and the codes it reports are the ones the console's library report shows.

```bash
achilles tests validate .                                   # a repository root
achilles tests validate tests_source                        # the tests_source folder
achilles tests validate tests_source/intel-driven/<uuid>    # one test
achilles tests validate /srv/achilles-tests --folder        # a local folder source (CUSTOM_TESTS_PATH)
```

`path` defaults to the current folder. It can be:

| Path | What is checked |
|------|-----------------|
| A repository root: it holds `tests_source`, `.git` or `KIT_VERSION` | `KIT_VERSION`, the layout of `tests_source/`, and every test in it. When `tests_source/` is missing, a symbolic link or a file, the console lists no test from the repository, so this reports `source_root_refused` (path `tests_source`) and lists no test, even when category folders sit at the top of the repository |
| A `tests_source` folder | The layout of the folder and every test in it. When its parent is a repository (`.git` or `KIT_VERSION`) and the folder is a symbolic link, it is refused: `source_root_refused`, no test |
| Another folder of tests, with no `.git` and no `KIT_VERSION` (for example a local custom folder, `CUSTOM_TESTS_PATH`) | The layout of the folder and every test in it, category folders at its top included |
| One test folder (named by its UUID) | That test only |
| Any folder, with `--folder` | The folder as the console's local folder source (`CUSTOM_TESTS_PATH`) reads it: the layout of the folder and every test at its top (in category folders, or directly when there is none). It is never read as a repository root: no `tests_source/` is looked for and `KIT_VERSION` is not checked, as the console does not check it for a folder source |

`--folder` is for a `CUSTOM_TESTS_PATH` folder that is also a Git checkout or holds a `KIT_VERSION` file: without the flag the CLI reads such a folder as a repository root and refuses it (`source_root_refused`), while the console's folder source lists its tests. When the CLI refuses a repository root it says so, and that `--folder` is the way to check a `CUSTOM_TESTS_PATH` folder. A repository synced from Git (`TESTS_REPO_URL`, `CUSTOM_TESTS_REPO_URL`) is checked without `--folder`: the console reads it from `tests_source/` only.

It reports:

- **Layout findings**: `uuid_outside_category`, `near_category_name`, `near_uuid_name`, `source_root_refused`.
- **Test warnings**, per test: `no_main_go`, `no_metadata_header`, `id_mismatch`, `no_overview`, `no_score`, `kit_marker_below_min`, `embeds_left_out`.
- **`kit_outdated`**, for a repository root only: `KIT_VERSION` is missing, unreadable or below the minimum.

Each code is explained, with its fix, in [Library Problems](../test-browser/library-problems.md). The console's library report also lists build failures; this command does not build tests.

The tests found are the ones the console lists: UUID-named folders inside the category folders (or, when there is no category folder, at the top of the folder given). A folder that is a symbolic link is not a test.

### Output

One line per finding, with the code, the path and the link to the code's entry, then a summary:

```
  ⚠ near_category_name  Intel_Driven
      https://docs.projectachilles.io/docs/user-guide/test-browser/library-problems#near_category_name
  ⚠ no_score  tests_source/mitre-top10/af6b2c67-2b9d-42c0-bbee-2a40c03bfb08
      https://docs.projectachilles.io/docs/user-guide/test-browser/library-problems#no_score
  ✗ 2 tests checked, 2 findings
```

Layout paths are relative to the folder whose layout is checked (`tests_source/` for a repository root); test paths are relative to the path you gave.

A path that holds no test and is not recognisably a library (no `tests_source/`, not named `tests_source`, not a test folder) fails with a hint, so a mistyped path is never a silent pass. A repository or `tests_source` folder with no test yet passes: a fresh copy of the template is clean. With `--folder`, an empty folder passes only when a category folder sits at its top.

### Exit codes

| Code | Meaning |
|------|---------|
| `0` | No finding |
| `1` | At least one finding, or no test found in a path that is not a library |
| `2` | The path does not exist |

### JSON

With `--json` the command prints the report itself (not the envelope other commands use):

```json
{
  "root": "/home/user/achilles-tests",
  "kitVersion": 1,
  "minKitVersion": 1,
  "kitOutdated": false,
  "layout": [
    { "code": "near_category_name", "path": "Intel_Driven" }
  ],
  "tests": [
    {
      "uuid": "af6b2c67-2b9d-42c0-bbee-2a40c03bfb08",
      "category": "mitre-top10",
      "path": "tests_source/mitre-top10/af6b2c67-2b9d-42c0-bbee-2a40c03bfb08",
      "warnings": ["no_score"]
    }
  ],
  "ok": false
}
```

| Field | Meaning |
|-------|---------|
| `root` | The absolute path checked |
| `kitVersion` | The `KIT_VERSION` value, or `null` (missing, unreadable, or not a repository root) |
| `minKitVersion` | The oldest kit version the console supports |
| `kitOutdated` | `true` when a repository root's `KIT_VERSION` is missing or below `minKitVersion` |
| `layout` | Layout findings: `code` and `path` |
| `tests` | Every test found: `uuid`, `category` (`null` outside a category folder), `path`, `warnings` (codes) |
| `ok` | `true` when there is nothing to fix; the exit code is `0` exactly then |

A path that does not exist prints `{"error": "Path does not exist: <path>"}` on standard error, with exit code `2`.

## tests new

Creates a test by copying an existing one under a new UUID, ready to edit:

```bash
achilles tests new intel-driven --from 3b741daf-7a43-453e-b436-2639877f26fa --name "My attack chain"
```

| Argument / flag | Meaning |
|-----------------|---------|
| `<category>` | `cyber-hygiene`, `intel-driven`, `mitre-top10` or `phase-aligned`: where the new test goes |
| `--from <uuid>` | The test to copy, in any category of the repository. Required |
| `--name "<name>"` | Written to the `NAME:` line of the new test's metadata header and to the first `# ` heading of its `README.md`. One line, without `*/` |
| `--root <path>` | The repository root, the folder that holds `tests_source/`. Default: the current folder |

What it does:

1. Picks a new random UUID (lower case). The new folder is `tests_source/<category>/<new-uuid>/`.
2. Copies regular files and folders only. Build outputs are skipped and listed: a file named `<from-uuid>` or `<from-uuid>.exe`, any `build/` folder, and any file with a NUL byte in its first 8 KB (a binary).
3. Replaces the old UUID with the new one, in any case, in every file and folder name and in the text of every copied file. Bytes that are not UTF-8 are kept as they are.
4. With `--name`, edits the header's `NAME:` line and the README heading, and says so when either is missing.
5. Writes the copy into a temporary folder beside the target and renames it into place, so a failure leaves no half-written test. The new folder gets the source folder's permissions.
6. Prints the new folder and the [test warnings](../test-browser/library-problems.md#test-warnings) of the copy. Warnings do not fail the command.

It refuses, and writes nothing, when:

- the root (`--root`, or the current folder) has no `tests_source/` folder;
- the category is not one of the four, or `--from` is not a UUID, or no test with that UUID is found;
- the repository keeps its tests directly in `tests_source/`, with no category folders (a new category folder would hide them from the console);
- `tests_source/` or the category folder is a symbolic link or a file;
- the source has a symbolic link or a special file anywhere in it, skipped folders included;
- the target folder already exists;
- `--name` has a line break, contains `*/`, or is empty.

A refusal exits with code `2` and its reason (with `--json`, as `{"error": "..."}` on standard error). On success the exit code is `0`, and `--json` prints:

```json
{
  "uuid": "ccd1c3c7-594e-46b6-98a1-721c442f5bdc",
  "path": "tests_source/intel-driven/ccd1c3c7-594e-46b6-98a1-721c442f5bdc",
  "skipped": [],
  "notes": [],
  "warnings": []
}
```

`skipped` lists the source paths left out, `notes` what `--name` could not change, and `warnings` the copy's test warnings.

The template repository's `scripts/new-test.sh` follows the same rules, for authors without the CLI:

```bash
scripts/new-test.sh intel-driven 3b741daf-7a43-453e-b436-2639877f26fa "My attack chain"
```

## In CI

Run `achilles tests validate` on every push and pull request, and fail the job on a non-zero exit code. The test library template ships a workflow that does this (`.github/workflows/validate.yml`): it checks out ProjectAchilles at the release named by `ACHILLES_REF` and runs the CLI from source with Bun. Move `ACHILLES_REF` forward when you upgrade your console, so the rules match the console's.

With a release binary instead, in GitHub Actions:

```yaml
jobs:
  validate:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    env:
      ACHILLES_REF: vX.Y.Z   # a ProjectAchilles release with CLI binaries, ideally the one your console runs
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: achilles tests validate
        run: |
          base="https://github.com/projectachilles/ProjectAchilles/releases/download/$ACHILLES_REF"
          curl -fsSLO "$base/achilles-cli-linux-x64"
          curl -fsSLO "$base/SHA256SUMS"
          sha256sum -c --ignore-missing SHA256SUMS
          chmod +x achilles-cli-linux-x64
          ./achilles-cli-linux-x64 tests validate .
```

The first ProjectAchilles release to carry the CLI binaries is the next release after this page was written (the one that adds the `tests` commands). Earlier release tags have no `achilles-cli-*` assets, so `ACHILLES_REF` must name that release or a later one. On other CI systems the same five shell lines work on any Linux x64 runner.
