---
paths:
  - "backend/src/services/about/**"
  - "backend/src/api/about.routes.ts"
  - "backend/src/lib/buildInfo.ts"
  - "backend/src/data/releaseInfo.ts"
  - "docs/CHANGELOG.md"
  - "scripts/generate-release-info.mjs"
  - "frontend/src/components/layout/{AboutDialog,ReleaseNotes}*"
  - "frontend/src/**/ReleaseNotes.tsx"
---

# About dialog and release check

### About dialog & release check
`GET /api/about` (any signed-in user, backend-only, capability `about`) feeds the sidebar's About dialog. User doc: `wiki/docs/user-guide/console/about.md`.
- **`backend/src/data/releaseInfo.ts` is generated** from `docs/CHANGELOG.md` (`node scripts/generate-release-info.mjs`; the image is built from `backend/` alone, so the changelog isn't in it). Run it in every release PR after the changelog is written: a backend test fails when the file is stale or its version differs from `package.json`. `[Unreleased]` entries don't affect it.
- **"Official release" needs evidence**, never the version string (it stays the same on every commit until the next release PR): `GIT_TAG === v<version>`, or GitHub's compare saying the commit is the tag. `resolveReleaseStatus()` in `lib/buildInfo.ts` is the one place that decides.
- **`GIT_TAG` is a run-time variable**, set by `scripts/deploy-server.sh` from the checkout on every run and passed under `environment:` in `docker-compose.server.yml`. Don't make it a build arg: the script reuses images built earlier from the same commit (the appliance's included), so a baked value would be stale or missing.
- **The release check never runs on a request path** (`services/about/releaseCheck.ts`): one minute after start, then daily, result in memory. Two anonymous GETs to a fixed host and repository, with `Accept` and `User-Agent` only. Never add a token (not `GITHUB_TOKEN`) or anything that identifies the install. `RELEASE_CHECK=off` disables it.
- **Release notes from GitHub are untrusted markdown** (`ReleaseNotes.tsx`): no raw HTML, images dropped, links in a new tab. Agent release pages start with install commands; only the part after the `---` line is shown.
- "Agent update available" compares the official agent with what the install has **registered**, in the frontend; the endpoint has no fleet data.
