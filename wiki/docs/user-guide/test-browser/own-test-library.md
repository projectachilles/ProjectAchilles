---
sidebar_position: 6
title: "Your Own Test Library"
description: "Use your organization's own Git repository as the test library, in place of f0_library or beside it."
---

# Your Own Test Library

An organization can keep its security tests in its own Git repository. There are two setups:

1. **Replace f0_library.** Point `TESTS_REPO_URL` at your repository. The console reads only your tests.
2. **Add your repository beside f0_library.** Keep f0_library and set `CUSTOM_TESTS_REPO_URL` to your repository. The console reads both and merges them into one library.

## Getting started

From nothing to a built test of your own, beside f0_library:

1. **Create your repository from the template.** On GitHub, open [`projectachilles/test-library-template`](https://github.com/projectachilles/test-library-template), click **Use this template**, then **Create a new repository**. Make it private: it will hold your organization's tests. On another Git host, clone the template and push it to a new, empty repository.
2. **Create a read-only token** for the new repository (see [Tokens](#tokens)). A public repository needs none.
3. **Point the console at it:**

   ```bash
   CUSTOM_TESTS_REPO_URL=https://github.com/example-org/achilles-tests.git
   CUSTOM_TESTS_REPO_TOKEN=<token>
   ```

   On a server install, put these lines in `deploy.config.env` and run `achilles-installer upgrade` (or `./scripts/deploy-server.sh`) again: a key set only in `backend/.env` is lost on the script's next run. On other installs, set them in the backend's environment and restart the backend.
4. **Sync.** On the Tests page, click **Sync**. The test count now includes the template's two sample tests, and the **Source** filter lists **Your library** beside f0_library:

   ![Tests page filtered to Your library: the two sample tests from the template, one built and Up to date, with the Source filter listing f0_library and Your library](/img/screenshots/tests-source-filter.png)

5. **Read the report.** Open Settings, then Tests, then **Test library**. It lists every source with its commit and test count, the tests of yours that override another, and the problems found in each test, each linked to its fix in [Library Problems](./library-problems.md):

   ![Test library card: the local folder with a misspelled category folder, Your library and f0_library with their commits and test counts, an override, problems per test, and Not in the library](/img/screenshots/test-library-card.png)

6. **Build a sample.** Open a sample test and click **Build & Sign**. Its **Version** card compares the build with your repository: the commit published, the commit synced, and the commit the binary was built from (signed only when the console has a signing certificate):

   ![A sample test from your library after a build: the Version card reads Up to date, with the same commit published, synced and built](/img/screenshots/test-detail-version-own.png)

7. **Write your own test.** In your repository, `achilles tests new intel-driven --from 3b741daf-7a43-453e-b436-2639877f26fa --name "My attack chain"` starts a test by copying one of the template's samples under a fresh UUID, and `achilles tests validate` checks the library with the console's own rules before you push (the template's CI runs the same check on every push). See [Writing Tests for Achilles](./writing-tests.md) and [Test Commands](../cli/test-commands.md). Push, then **Sync**.

## Repository layout

:::tip[Start from the template]
The quickest start is a copy of the test library template, [`projectachilles/test-library-template`](https://github.com/projectachilles/test-library-template) on GitHub: the layout below, the shared test kit, two sample tests, a script that starts a new test, and a CI workflow that checks every push with the console's own rules. [Writing Tests for Achilles](./writing-tests.md) explains what a test must contain, and [Test Commands](../cli/test-commands.md) the offline check (`achilles tests validate`) and `achilles tests new`.
:::

Both setups use f0_library's layout. The tests live under a **top-level `tests_source/` folder**: category folders (`cyber-hygiene`, `intel-driven`, `mitre-top10`, `phase-aligned`) inside it, and one folder per test in a category, named with its UUID:

```
security-tests/                  # your repository
├── tests_source/                # the console reads tests from here only
│   └── intel-driven/
│       └── 3f6c1a2e-8b4d-4c5e-9a7f-1d2e3f4a5b6c/
│           ├── 3f6c1a2e-8b4d-4c5e-9a7f-1d2e3f4a5b6c.go
│           └── README.md
├── preludeorg-libraries/        # optional: shared Go code the tests import
└── utils/                       # optional: shared build helpers
```

The console checks out only `tests_source/`, `preludeorg-libraries/` and `utils/`. Anything else in the repository is not read. See [Writing Tests for Achilles](./writing-tests.md) for what goes in a test folder and the metadata the console reads (a local folder has the categories at its top; a repository has them inside `tests_source/`).

:::warning[Tests outside tests_source/]
A repository with its category folders at the top, and no `tests_source/` folder, still syncs, but it lists **0 tests**. Settings, then Tests, then **Test library** shows `source_root_refused` on that source: the console found no usable `tests_source/` folder (missing, or a link). Move the category folders into `tests_source/`, push, and click **Sync**.
:::

Settings are environment variables on the backend. On a server install they live in `deploy.config.env` (run `achilles-installer upgrade` or the deploy script after changing them); elsewhere, restart the backend after changing them.

## Setup 1: your repository replaces f0_library

```bash
TESTS_REPO_URL=https://git.example.com/example-org/security-tests.git
TESTS_REPO_BRANCH=main
TESTS_REPO_TOKEN=<token>
```

The backend clones it on start and **Sync** pulls it. Nothing from f0_library is read.

## Setup 2: your repository beside f0_library

```bash
# main library: unchanged (f0_library by default)
CUSTOM_TESTS_REPO_URL=https://git.example.com/example-org/security-tests.git
CUSTOM_TESTS_REPO_BRANCH=main
CUSTOM_TESTS_REPO_TOKEN=<token>
```

`CUSTOM_TESTS_REPO_BRANCH` defaults to `main`. Your repository is cloned into its own folder, separate from the main library's clone, so the two never share files.

You can also combine the two settings: a private main library (`TESTS_REPO_URL` plus `TESTS_REPO_TOKEN`) and an own repository beside it.

## Environment variables

| Variable | Purpose |
|----------|---------|
| `TESTS_REPO_URL` | Main library repository. Default: the public f0_library. Empty turns Git off (see `TESTS_SOURCE_PATH`) |
| `TESTS_REPO_BRANCH` | Branch of the main library (default `main`) |
| `TESTS_REPO_TOKEN` | Access token for the main library |
| `TESTS_REPO_USERNAME` | User name sent with the token (default `x-access-token`) |
| `TESTS_LOCAL_PATH` | Folder the main library is cloned into |
| `CUSTOM_TESTS_REPO_URL` | Your own repository, read beside the main library |
| `CUSTOM_TESTS_REPO_BRANCH` | Branch of your repository (default `main`) |
| `CUSTOM_TESTS_REPO_TOKEN` | Access token for your repository |
| `CUSTOM_TESTS_REPO_USERNAME` | User name sent with the token (default `x-access-token`) |
| `CUSTOM_TESTS_REPO_LOCAL_PATH` | Folder your repository is cloned into (default: `data/custom-library`, beside the main library's clone) |

## Tokens

Public repositories need no token. For a private one, create a read-only access token on your Git host and set it in `*_REPO_TOKEN`:

- **GitHub**: a fine-grained personal access token limited to the repository, with the repository permission **Contents: read**, or a classic token authorised for your organization's SSO.
- **GitLab**: a token with the `read_repository` scope whose user is a member of the project (a project access token is).

The backend sends it to Git as HTTP Basic credentials, `<username>:<token>`. It tries the repository **without** the token first and uses the token only when anonymous access fails, so an expired token never breaks a public repository.

Hosts want different user names. Set `*_REPO_USERNAME` when the default does not fit:

| Git host | `*_REPO_USERNAME` |
|----------|-------------------|
| GitHub | `x-access-token` (the default) |
| GitLab | `oauth2` |
| Azure DevOps | any non-empty name |
| Bitbucket | `x-token-auth` |
| Gitea | the account name |

Tokens are sent only over `https://`:

- A token on an `http://` own repository: the own repository is **not synced**, and the backend logs a warning.
- A token on an `http://` main repository: the token is not used. Git stays on and syncs anonymously, with a warning.

:::note[A valid token can still read as "not found"]
GitHub and GitLab answer "repository not found" to a token that is valid but cannot read the repository, so the console shows **The test repository or branch was not found** for a token without access. Check the token's repository access. On GitHub: the repository list of a fine-grained token and its **Contents: read** permission, or the SSO authorisation of a classic token. On GitLab: the `read_repository` scope, and that the token's user is a member of the project.
:::

### `GITHUB_TOKEN`

`GITHUB_TOKEN` is used for the main library only when `TESTS_REPO_TOKEN` is unset and `TESTS_REPO_URL` is an `https://` address on `github.com`. It is never used for your own repository.

:::warning[Upgrading with a non-GitHub main repository]
If your main repository is not on github.com and you relied on `GITHUB_TOKEN` to reach it, the token is no longer sent. The backend logs a start-up warning. Set `TESTS_REPO_TOKEN` (and `TESTS_REPO_USERNAME` if your host needs another name).
:::

## Which test wins

The library reads its sources in this order, and the first source that has a test UUID wins:

1. The local folder (`CUSTOM_TESTS_PATH`, see [Custom Tests](./custom-tests))
2. Your own repository (`CUSTOM_TESTS_REPO_URL`)
3. The main library

A test in your repository with the same UUID as an f0_library test therefore **replaces** it. Remove it from your repository and sync to get the f0_library version back.

If `CUSTOM_TESTS_REPO_URL` and `TESTS_REPO_URL` name the same repository and branch, your repository is ignored, with a warning.

## What Sync does

**Sync** on the Tests page (`POST /api/browser/tests/sync`) pulls the main library, then your own repository, and re-reads every source. One repository failing does not stop the other: the answer says "Sync completed with errors", the failed repository keeps the tests it had, and the sync chip on the Tests page shows that source in error (hover it for every source). Sync fails as a whole only when every repository fails. Sync status (`GET /api/browser/tests/sync/status`) lists each source in `sources`: its repository (without credentials), branch, commit, last sync time, status and test count.

A failed source carries one fixed reason, never Git's own message: **The test repository rejected the credentials**, **Could not reach the test repository**, **The test repository or branch was not found** or **The sync failed**. A token that is valid but cannot read a private repository shows as not found (see Tokens). A repository whose sync failed keeps its last published-version check: it never reads as freshly checked.

Git error messages are cleaned of tokens before they are logged or shown.

On github.com repositories reached over https with a token, the console also reads modification dates from the GitHub API. Other hosts show no such dates.

## Switching libraries

When you move an install to another library (for example from f0_library to your own repository), schedules and campaigns that use tests the new library does not have are not removed or paused. The console marks them so you can decide.

1. Set the repository keys (`TESTS_REPO_URL`, `CUSTOM_TESTS_REPO_URL` and, for a private repository, the token) in your configuration.
2. Run the deploy script again, or restart the backend.
3. Click **Sync** on the Tests page.
4. Schedules and campaigns that use a test no source has any more now show **Not in the library**: see Tasks, then Schedules, and Tasks, then Campaigns. The backend also logs `[library] Not in the library: …` at start-up and after each sync.
5. Open Settings, then Tests, then **Test library** to see the sources, the problems found in your tests and **Not in the library**. Schedule and campaign entries there link to the **Schedules** and **Campaigns** lists, not to each item; build folders left from tests no source has are listed by UUID, without a link.
6. Pause or remove those schedules and campaigns, or add the tests back to your repository and sync again.
7. Rebuild the tests from the new library, because earlier builds came from the old one.

Nothing is paused or deleted automatically. A schedule marked **Not in the library** stays as it is until you act on it.
