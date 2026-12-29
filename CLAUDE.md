# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

ProjectAchilles is a purple team platform for continuous security validation. It deploys a custom Go agent to endpoints, executes security tests, and measures detection coverage via Elasticsearch analytics.

**Modules:**
- **Browser**: Git-synced test library with MITRE ATT&CK mapping, build/sign/download (Clerk auth)
- **Analytics**: 30+ Elasticsearch query endpoints — defense scores, heatmaps, treemaps, trends (Clerk auth)
- **Agent**: Custom Go agent enrollment, heartbeat monitoring, task execution, scheduling (Clerk auth + SQLite)

## Development Commands

```bash
# Full stack (auto port detection, installs deps)
./scripts/start.sh -k --daemon   # Kill existing processes and start fresh
./scripts/start.sh --stop        # Stop daemon processes

# Individual services
cd frontend && npm run dev       # Vite dev server (port 5173)
cd backend && npm run dev        # tsx watch with hot reload (port 3000)

# TypeScript validation
cd frontend && npm run build     # tsc -b + vite build
cd backend && npm run build      # tsc → dist/, then type-checks scripts/ (tsconfig.scripts.json, no emit)
```

### Testing (Vitest)

```bash
# All tests
cd backend && npm test
cd frontend && npm test
cd backend-serverless && npm test

# Single file
cd backend && npx vitest src/services/agent/__tests__/enrollment.service.test.ts
cd frontend && npx vitest src/hooks/__tests__/useAnalyticsFilters.test.ts

# Filter by test name
cd backend && npx vitest -t "creates a token"

# Watch mode / coverage
cd backend && npm run test:watch
cd backend && npm run test:coverage
```

Test file pattern: `src/**/__tests__/**/*.test.{ts,tsx}`

### Go Agent

```bash
cd agent && make build-all       # Cross-compile Windows/Linux/macOS (amd64 + arm64)
cd agent && make sign-windows    # Build + Authenticode sign (osslsigncode)
cd agent && make sign-darwin     # Build + ad-hoc sign (rcodesign)
cd agent && go test ./...        # Run Go tests
cd agent && go build ./...       # Validate compilation
```

### Release Management (Claude Code Commands)

```bash
/release    # Interactive release flow (platform or agent)
/changelog  # Generate changelog entries from commits
/pr         # Create PR with filled template and pre-checks
```

## Architecture

### Frontend (`frontend/src/`)
- **React 19** + **TypeScript** + **Vite 8** + **Tailwind CSS v4**
- **Clerk** for authentication, **Redux Toolkit** for state, **React Router v7** for routing
- Path alias: `@/` → `src/`

Key directories:
- `pages/` - Module pages (browser/, analytics/, endpoints/, auth/)
- `components/shared/ui/` - Base UI primitives (Button, Card, Input)
- `services/api/` - API client modules
- `hooks/` - Custom hooks (`useAuthenticatedApi` attaches the headers `useAuthHeaders()` returns; with Clerk, the bearer JWT)
- `lib/auth/` - The auth seam (Clerk or OIDC, chosen at start from `GET /api/auth/config`). Import from `@/lib/auth`; only `lib/auth/clerk/` may import `@clerk/react`
- `store/` - Redux slices; use typed hooks `useAppDispatch`/`useAppSelector` (not raw `useDispatch`/`useSelector`)

### Backend (`backend/src/`)
- **Express** + **TypeScript** (ES modules)
- **Clerk** for auth (`@clerk/express`)

Key directories:
- `api/` - Route handlers (`*.routes.ts`)
- `services/` - Business logic organized by module:
  - `agent/` - Enrollment, heartbeat, tasks, schedules, update, database
  - `analytics/` - Elasticsearch queries, client factory, encrypted settings
  - `browser/` - Git sync, test indexing, metadata extraction
  - `tests/` - Go cross-compilation (build service), multi-cert management
  - `identity/` - The identity directory (`getIdentityDirectory()`). Only `middleware/clerk*.ts` and `services/identity/clerk*.ts` may import `@clerk/*`
- `middleware/` - Auth, error handling, rate limiting

### Agent (`agent/`)
- **Go 1.26** — lightweight binary with enrollment, heartbeat, task execution, self-update
- **Platforms**: Windows (amd64), Linux (amd64), macOS (amd64 + arm64)
- Internal packages: `config`, `enrollment`, `executor`, `httpclient`, `poller`, `reporter`, `service`, `store`, `sysinfo`, `updater`
- Platform-specific files use build tags (`//go:build darwin`, etc.) for service management, sysinfo, and binary updates
- **Test leftovers**: around every test run the agent empties `C:\F0` / `/tmp/F0`. A new file the agent writes into its own folder must start with `achilles-` or be added to `isAgentFile` (`executor/cleanstart.go`)
- CGO disabled for static cross-platform binaries
- Version set via LDFLAGS: `-X main.version=$(VERSION)`
- **Service integration**: Windows (SCM via `sc.exe`), Linux (systemd), macOS (launchd plist at `/Library/LaunchDaemons/`)
- **Code signing**: Windows (Authenticode via `osslsigncode`), macOS (ad-hoc via `rcodesign`), Linux (none)

### Database (SQLite)
- **Location**: `~/.projectachilles/agents.db` (better-sqlite3, WAL mode)
- **Schema**: Created via `CREATE TABLE IF NOT EXISTS` in `backend/src/services/agent/database.ts` with incremental migrations (column additions, CHECK constraint updates)
- **Tables and migrations**: a new `tasks` column must also be listed in `recreateTasksTable`'s `optionalCols`; every `ALTER TABLE … ADD COLUMN` goes through `addColumn()`; a CHECK change goes through `recreateIfOutdated()`. Read `.claude/rules/database.md` before touching the schema
- **Settings storage**: `~/.projectachilles/` — `analytics.json` (AES-256-GCM encrypted), `tests.json`, `console-identity.json` (console identity), `test-versions-published.json` (last published-version check; no secrets), `certs/`. The test library is cloned under `backend/data/` (`/app/data` volume in Docker): `f0_library` for the main library and `custom-library` for an own repository (`CUSTOM_TESTS_REPO_URL`)

### API Routes
| Route | Auth | Purpose |
|-------|------|---------|
| `/api/browser/*` | Clerk | Security test browser |
| `/api/analytics/*` | Clerk | Elasticsearch analytics |
| `/api/analytics/defender/*` | Clerk | Defender Secure Score, alerts, controls, cross-correlation |
| `/api/integrations/defender/*` | Clerk | Defender credentials, sync trigger |
| `/api/analytics/sentinelone/*` | Clerk | SentinelOne alerts, correlation, posture (policies, agent health, exclusion gaps); backend-only |
| `/api/integrations/sentinelone/*` | Clerk | SentinelOne settings, background sync, auto-resolve / automatic mitigation; backend-only |
| `/api/analytics/sophos/*` | Clerk | Sophos alerts, SIEM events, XDR detections, correlation, Health Check posture (endpoint health, policies, exclusion gaps); backend-only |
| `/api/integrations/sophos/*` | Clerk | Sophos settings, background sync, auto-resolve (acknowledge / TRUE_POSITIVE_BENIGN); backend-only |
| `/api/analytics/cortex/*` | Clerk | Palo Alto Cortex XDR alerts, correlation, posture (endpoint health, protection score, profiles, exclusion gaps); backend-only |
| `/api/integrations/cortex/*` | Clerk | Cortex XDR settings, connection test, background sync, auto-resolve (resolved as security testing); backend-only |
| `/api/agent/admin/*` | Clerk | Agent management (tokens, tasks, schedules) |
| `/api/agent/*` | Agent key | Device endpoints (enroll, heartbeat, tasks) |
| `/api/campaigns/*` | Clerk | Saved test campaigns (tests x agents), one-click runs, evidence matrix, CSV export; backend-only |
| `/api/tests/*` | Clerk | Build system, certificates |
| `/api/integrations/alerts/*` | Clerk | Alert thresholds, Slack/email config |
| `/api/notices/*` | Clerk | Pre-execution notice settings, status, release |
| `/api/integrations/run-readings/*` | Clerk | Run readings settings, key test, status, preview of what is sent; `/proposals…` is the review queue (what readings propose, and a reviewer's judgment of it; only while the install shows proposals); `/proposals/:id/confirm` and `/overrides…` are the confirmed overrides (confirming is off unless the deployment sets `RUN_READINGS_CONFIRM=true`); a run's reading is `GET /api/agent/admin/tasks/:id/reading` (the explanation only); a change of a run's verdict by hand is `/api/agent/admin/tasks/:id/override…` (off unless the deployment sets `MANUAL_VERDICT_OVERRIDES=true`); backend-only |
| `/api/reports/*` | Clerk | Report payloads: SB-PC-2026-001 JSON export, print-ready execution report (`/executions`) |
| `/api/auth/settings` | A signed-in administrator's session (`settings:users:manage`), OIDC mode only | Read-only view of the sign-in settings (never the client secret). There is no write route. |
| `/api/settings/identity` | Clerk (writes: signed-in session only) | Console identity (code, name, colour): read by all users, edited by admins |
| `/api/auth/config` | none | Which sign-in mode the install runs (`{ mode }`, plus the provider name in OIDC mode) |
| `/api/auth/oidc/login`, `/api/auth/oidc/callback` | none (30 a minute per address) | OIDC mode only: start a sign-in (sealed transaction cookie, redirect to the provider); the provider's callback (session cookie, redirect to `returnTo`, `/no-access` or `/signed-out?reason=`) |
| `/api/auth/session`, `/api/auth/logout` | OIDC session cookie (logout: plus `X-CSRF-Token`) | OIDC mode only: the signed-in user, role, CSRF token and expiry; sign-out (`logoutUrl` when `OIDC_LOGOUT=provider`) |
| `/api/auth/break-glass` | none: a one-time token in `t` (30 a minute per address, with login and callback); the POST must come from the console's origin | OIDC mode only: `GET ?t=` shows a page whose button POSTs the token and spends nothing; `POST` (form body `t`) opens a break-glass session (cookie, 303 to `/dashboard`), a refused link 303s to `/signed-out?reason=break-glass` |

### API Key Scopes

| Scope | Permissions | Notable capability |
|-------|-------------|--------------------|
| `read` | every `Permission` ending in `:read` | analytics, results, catalog |
| `read-write` | `ROLE_PERMISSIONS.operator` | dispatch tests, build, schedule |
| `admin` | `ROLE_PERMISSIONS.admin` **minus `settings:users:manage`** | **`endpoints:tasks:command`** — arbitrary shell command as root/SYSTEM on any agent |

The admin scope's carve-out is deliberate: an API key is a bearer credential
with no MFA/session step-up, so granting it `settings:users:manage` would let
a leaked key mint further API keys and create/promote human Clerk admins —
meaning revoking the leaked key would no longer contain the incident. User and
key management (`/api/api-keys/*`, `/api/users/*`) stay browser-session-only,
even for `admin`-scope keys, in both sign-in modes.

The same holds for CLI tokens, which are bearer credentials too.
`requireUserSession()` (`middleware/userSession.middleware.ts`) refuses every
principal that is not a browser session (a Clerk session, or in OIDC mode a
cookie session): all of `/api/api-keys/*`, every
non-GET on `/api/users/*`, and `POST /api/cli/auth/verify` (a CLI token can't
approve another device code). An admin's CLI session can still list users and
invitations; the CLI has no commands or chat tools for the writes. A CLI
sign-in lasts 7 days counted from the poll that collects its tokens, its
access token 1 hour, and `achilles logout` ends the sign-in on the server.

A CLI token is bound to its deployment: `aud` is `AGENT_SERVER_URL`, set at
signing and checked at verification by the same `cliTokenAudience()`
(`middleware/cliAuth.middleware.ts`). Two deployments that share a
`CLI_AUTH_SECRET` don't accept each other's tokens. Changing
`AGENT_SERVER_URL` invalidates outstanding access tokens (1 h); the CLI gets a
new one on its next refresh.

Scope → permission mapping lives in one place: `permissionsForScope()` in
`backend/src/middleware/apiKeyAuth.middleware.ts`. The `read` scope is
*derivational* — it is computed as "every permission whose name ends in `:read`",
so the naming convention is the security boundary.

API keys do not exist in `backend-serverless/`; a Vercel-hosted instance has no
API-key auth path.

## Code Patterns

### Backend ES Module Imports
Backend requires `.js` extensions in imports (TypeScript compiles to `.js`):
```typescript
// Correct
import browserRoutes from './api/browser.routes.js';

// Incorrect - fails at runtime
import browserRoutes from './api/browser.routes';
```

### TypeScript Style
- Strict mode enabled; avoid `any`
- Use `import type` for type-only imports
- Satisfy `noUnusedLocals`/`noUnusedParameters`

### Backend Error Handling
Wrap async route handlers with `asyncHandler`; throw `AppError` for HTTP errors:
```typescript
import { asyncHandler, AppError } from '../middleware/error.middleware.js';

router.get('/resource/:id', asyncHandler(async (req, res) => {
  const item = await findItem(req.params.id);
  if (!item) throw new AppError('Resource not found', 404);
  res.json({ success: true, data: item });
}));
```

Error response format: `{ success: false, error: "message" }`

An error that is not the console's own (an `AppError`, or one of Express's own `http-errors`) and carries 401, 403 or 407 is another service's refusal, and `errorHandler` answers it as 502. Never build an `AppError` from another service's status directly: pass it through `responseStatus(err).status` or `upstreamStatus(status)` (`error.middleware.ts`, both backends), as `wrapEsError` and the Clerk invitation errors do.

### Subsystem rules (`.claude/rules/`)

The detailed rules of each subsystem are in `.claude/rules/`. Claude Code loads a file by itself when it reads, edits or writes a file the rule covers. Searching (`grep`) and shell edits (`sed -i`) do not load it: **read the rule file yourself before you plan, review or change that subsystem.** Tools other than Claude Code must open it by hand.

| Rule file | Covers |
|-----------|--------|
| `analytics.md` | Defense Score basis, coverage matrix, activity strips, score movement, the Analytics page's one address writer |
| `verdict-overrides.md` | Confirmed and manual verdict overrides: fields, readers, projection, marks |
| `run-readings.md` | A model's reading of a run: evidence pack, stand-ins, proposal check, review queue, cost limits |
| `edr-shared.md` | Verdict vendor registry, alert-to-run evidence, rule revision, killed agents, launch blocks, technique renumbering |
| `defender.md`, `sentinelone.md`, `sophos.md`, `cortex.md` | One EDR each: client, sync, posture, auto-resolve |
| `sign-in.md` | Clerk and OIDC modes, the auth seam, sessions, revalidation, CSRF, break-glass |
| `server-install.md` | `deploy-server.sh`, Caddy, `achilles-installer` |
| `test-library-and-versions.md` | Own test repositories, sync, fingerprints, build stamps, version states |
| `bundle-results-and-builds.md` | `bundle_results.json` ingestion, test builds, certificates and signing, embed dependencies |
| `agent.md` | Clean start around runs, self-update safety |
| `database.md` | Tables, table recreation, start-up migrations |
| `tasks-and-campaigns.md` | Words the Tasks page may use, campaigns, console identity |
| `notices-and-alerting.md` | Pre-execution notices, the Finished email, threshold alerts |
| `about-and-releases.md` | About dialog, `releaseInfo.ts`, release check |
| `ci.md` | CodeQL, Semgrep, Claude review jobs |

Rules that reach across subsystems:
- **The rule verdict is the measurement.** A whole run is judged by `judgeTask` (`services/notices/finishedFindings.ts`), a cell by `cellVerdict` (`services/outcomes/verdict.ts`), a stage by `classifyStage` (`reports/stageOutcome.ts`); never write another rule. A result that exited 101 ran to completion and is never Prevented.
- **"Did anything see or stop this" reads `evidenceSourceKeys()`**; only lists about the vendors themselves use `EDR_VENDOR_KEYS`. `EDR_VENDORS` is mirrored in `frontend/src/lib/edrVendors.ts`: change both.
- **A run reading changes nothing without a person**, and overrides stay off unless the deployment sets `RUN_READINGS_CONFIRM` or `MANUAL_VERDICT_OVERRIDES`. Changing either, or the `checkProposal` table, needs the user's word.
- **The Tasks page never labels a run Protected, Prevented, Detected or Unprotected**: its labels say what the test reported. The one exception is the verdict line in the detail panel (`TaskVerdictLine`).
- **EDR and run-readings settings are deployment-wide**; alerts and pre-execution notices are per organization.
- **Backend-only features** report `false` in `backend-serverless/`'s `GET /api/capabilities`, and the frontend hides them.
- **Shared files kept byte-identical in both backends**: `analytics/posture.ts`, `analytics/technique-coverage.ts`, `analytics/esAddressGuard.ts`, `data/techniqueAliases.ts`.
- **Build subprocesses** get their environment from `buildSubprocessEnv()`, never `process.env`. Never write a secret into `~/.projectachilles/builds/`.
- **All binaries share one signing certificate**: never advise trusting it, or a global exclusion, on an endpoint.

When you add detail about one subsystem, put it in its rule file, not here. Keep every rule file under 40,000 characters: a longer one is cut when it loads.

### Authentication
**Three-tier model:**
1. **Clerk (global)**: All routes use `<RequireAuth>` wrapper; `useAuthenticatedApi` attaches the headers `useAuthHeaders()` returns (with Clerk, the bearer JWT). Roles live in Clerk `publicMetadata.role`; the backend reads `sessionClaims.metadata`, and when the token has no `metadata` claim (no session-token customisation, which Clerk can't set by API) `hydrateClaimsFromClerk()` fills it from the Clerk API (60s cache, both backends)
2. **Analytics**: `AnalyticsAuthProvider` context → redirects to `/analytics/setup` if unconfigured
3. **Agent admin**: Clerk JWT required; device endpoints use agent API key (hashed in DB)

### Backend Test Pattern
Tests use in-memory SQLite via `createTestDatabase()` from `backend/src/__tests__/helpers/db.ts`. The `vi.mock` + dynamic import ordering is critical:
```typescript
let testDb: Database.Database;
vi.mock('../database.js', () => ({ getDatabase: () => testDb }));
// Import the module AFTER mock setup
const { functionToTest } = await import('../service.js');
```

Frontend tests mock all Clerk hooks globally via `frontend/src/__tests__/setup.ts`.

### Frontend Imports
- Use `@/` alias for `frontend/src` paths
- Group imports: external → internal

### Dependency Overrides & Lockfiles
- **Overrides are floors, never exact pins**: `"pkg@<1.2.3": "1.2.3"`, not `"pkg": "1.2.3"`. An exact pin freezes the package at that version, so every later security fix is blocked. That's how the wiki ended up stuck on vulnerable `brace-expansion`/`js-yaml`/`undici`, and serverless on `tar` 7.5.19. Exception: npm 10 doesn't apply the `pkg@<range` form to nested copies whose parent range is already satisfied; there, use `"pkg": "^x.y.z"` (still a floor within the major).
- **Regenerate lockfiles with Node 22's npm (10.x)** in `node:22-slim`, because that's what CI and the Dockerfiles run `npm ci` with. npm 10.9.9 crashes in `npm audit fix` / `npm update` on some trees (`edgesOut` null in `#loadPeerSet`). Compute the fix with `npx npm@11 audit fix`, then re-sync with npm 10 (`npm install --package-lock-only`) and prove it with npm 10 `npm ci`.
- `npm audit fix --force` "fixes" here are often **downgrades** (e.g. `@vercel/node@3`, older Docusaurus). Don't use `--force`; add a targeted override instead.

### API Proxying
Vite proxies `/api` → `http://localhost:$VITE_BACKEND_PORT` (default 3000)

## Documentation Hygiene

**Never commit live secrets to docs.** Real API keys, tokens, passwords, private keys, OAuth client secrets, webhook URLs, signed URLs, or any other production credential must never appear in any tracked file under `docs/`, `README.md`, `AGENTS.md`, `CLAUDE.md`, or any other markdown / `.txt` / config sample. Once a value is committed to git history it must be considered compromised — redacting it after the fact does not retroactively protect it; the credential must be rotated.

Applies equally to: Elasticsearch API keys + Cloud IDs, Clerk `sk_*` / `pk_live_*` keys, Defender `client_secret`, Slack webhook URLs, GitHub PATs, AWS access keys, signing certificate passwords, Turso tokens, Vercel Blob tokens, Render/Fly secrets.

Use placeholders instead — `<elasticsearch-api-key>`, `pk_live_XXX`, `${ENV_VAR_NAME}`, or `[REDACTED]`. For runbooks that need to record a credential's value during a transient operation (e.g. rollback values during a migration soak window), store the actual value in a password manager or `~/.projectachilles/` settings file and reference it from the doc by name only — never inline. If a credential leaks despite this, treat it as an incident: rotate immediately, then sanitize the doc.

## Commit Convention
```
<type>(<scope>): <description>
```
Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`
Scopes: `frontend`, `backend`, `backend-serverless`, `agent`, `analytics`, `browser`, `docker`, `render`, `vercel`, `fly`, `settings`, `certs`, `deps`, `ci`, `release`, `wiki`, `installer`

## CI/CD

GitHub Actions (`.github/workflows/ci.yml`) runs on push/PR to main:
- `Test backend`, `Test frontend`, `Test backend-serverless`: npm ci → build → test
- Node 22

`.github/workflows/dependency-audit.yml` runs `npm audit --omit=dev` for all five npm roots (backend, backend-serverless, frontend, blog, wiki) on lockfile changes, on pushes to main, and weekly. It fails on high/critical advisories unless they're accepted in `.github/audit-allowlist.json`. Every entry needs a `reason` and an `expires` date (about 3 months out); an expired entry fails the job, so "no fix available" gets re-checked. Only allow-list advisories with no fixed release; otherwise upgrade.

Code scanning, Semgrep and the Claude review jobs have traps of their own (fork PRs, evidence checks): read `.claude/rules/ci.md` before editing a workflow. Never check out a PR head in the review jobs. A green Claude job doesn't mean it reviewed.

## Deployment

Six deployment targets are supported. The original `backend/` and `frontend/` are used for all targets except Vercel, which uses a purpose-built serverless fork.

| Target | Backend | DB | File Storage | Builds (Go) | Guide |
|--------|---------|-----|-------------|-------------|-------|
| **Docker Compose** | `backend/` | SQLite (volume) | Filesystem (volume) | Yes | Below |
| **Public server (VPS/droplet)** | `backend/` | SQLite (volume) | Filesystem (volume) | Yes | `docs/deployment/SELF_HOSTED_SERVER.md` |
| **On-prem server** | `backend/` | SQLite (volume) | Filesystem (volume) | Yes | `docs/deployment/ON_PREM_SERVER.md` |
| **Render** | `backend/` | SQLite (persistent disk) | Filesystem (disk) | Partial | `docs/deployment/RENDER.md` |
| **Fly.io** | `backend/` | SQLite (volume) | Filesystem (volume) | Yes | `docs/deployment/FLY.md` |
| **Vercel** | `backend-serverless/` | Turso (@libsql) | Vercel Blob | No | `docs/deployment/VERCEL.md` |

### Public / On-Prem Server

Single-server install behind Caddy: `scripts/deploy-server.sh`, `deploy-remote.sh`, `deploy-do.sh`, or the Go TUI `achilles-installer`. Config is `deploy.config.env`; the script rewrites `backend/.env` from it on every run. Details: `.claude/rules/server-install.md`.

### Docker Compose

```bash
docker compose up -d                            # Backend + frontend
docker compose --profile elasticsearch up -d    # Include ES + synthetic seed data
```

The `elasticsearch` profile starts ES 8.17 (single-node, security disabled) and seeds 1000 synthetic test results.

### Render

Uses the existing Dockerfiles with Render's persistent disk for SQLite and settings. Deploy via Blueprint (`render.yaml`) or manual setup. See `docs/deployment/RENDER.md` for full walkthrough.

```bash
# Blueprint deploy: push render.yaml then connect repo at render.com/deploy
# Key env vars: CLERK_*, ENCRYPTION_SECRET, CORS_ORIGIN, AGENT_SERVER_URL, ELASTICSEARCH_*
# Persistent disk: /root/.projectachilles (1 GB)
# Port: 10000 (Render default for Docker services)
```

### Fly.io

Uses the existing Dockerfiles with Fly.io Machines and a persistent volume for SQLite and settings. Deploy via `flyctl` CLI. See `docs/deployment/FLY.md` for full walkthrough.

```bash
# Create apps + volume, set secrets, deploy
# Key env vars: CLERK_*, ENCRYPTION_SECRET, CORS_ORIGIN, AGENT_SERVER_URL, ELASTICSEARCH_*
# Persistent volume: /root/.projectachilles (1 GB)
# Backend: shared-2x 512 MB, Frontend: shared-1x 256 MB
# Cost: ~$8/mo (cheapest always-on option)
```

### Vercel (Serverless)

Uses `backend-serverless/` — a fork of the backend adapted for serverless. Replaces SQLite with Turso, filesystem with Vercel Blob, and signing keys with env vars. Features not available on serverless (Go builds, cert generation, git sync) return 503. See `docs/deployment/VERCEL.md` for full walkthrough.

```bash
# Two Vercel projects: backend (backend-serverless/), frontend (frontend/)
# Key env vars: CLERK_*, TURSO_*, BLOB_READ_WRITE_TOKEN, ENCRYPTION_SECRET
# Cron routes: /api/cron/schedules, /api/cron/auto-rotation
# Capabilities endpoint: GET /api/capabilities (feature flags for frontend)
cd backend-serverless && npm test
```

### Backend Serverless (`backend-serverless/`)

A separate directory — **not** a build target of `backend/`. Key differences from the original backend:

| Component | `backend/` | `backend-serverless/` |
|-----------|-----------|----------------------|
| Database | `better-sqlite3` (sync) | `@libsql/client` (async, Turso) |
| DB helper | `getDatabase()` returns sync `Database` | `getDb()` returns async `DbHelper` |
| Storage | `fs` (filesystem) | `@vercel/blob` (via `storage.ts`) |
| Signing | Filesystem keypair | `SIGNING_PRIVATE_KEY_B64` / `SIGNING_PUBLIC_KEY_B64` env vars |
| Entry point | `server.ts` (Express listen) | `app.ts` (Express export) + `api/index.ts` |
| Scheduling | `setInterval` in process | Vercel Crons → `cron.routes.ts` |
| Test library | Runtime git sync | Build-time clone (`vercel-build` script) |
| Build system | Go cross-compilation | Stubbed (returns 503) |
| Cert generation | OpenSSL CLI | `node-forge` (pure JS, no native deps) |

When modifying `backend/`, changes do **not** propagate to `backend-serverless/` — they are independent codebases. If a change affects shared logic (types, API contracts, ES mappings), update both.

## Browser Testing

Two browser tools are available for visual verification. **Prefer the Claude Code Chrome Extension** (uses real browser with auth sessions); fall back to **Playwright** (`mcp__plugin_playwright_playwright__*`) for headless screenshots, drag-and-drop, file uploads, `browser_wait_for`, or programmatic JS execution.

### Workflow
1. Start dev server: `./scripts/start.sh -k --daemon`
2. Navigate to `http://localhost:5173`
3. When encountering Clerk login, ask the user for credentials — never guess
4. For Analytics setup, read Elasticsearch credentials from `backend/.env`

## Gotchas

### SVG Text Stroke Inheritance in Recharts
When writing custom `content` renderers for Recharts components (Treemap, etc.), always set `stroke="none"` on `<text>` elements. Recharts sets `stroke="var(--background)"` on the parent SVG container for cell borders, and SVG `stroke` is an inherited property — it cascades to all children including text. In dark mode `--background` is near-black, so text renders with a visible dark outline around every glyph. In light mode the stroke is white-on-white (invisible), making the bug theme-specific and easy to miss.

### Visual Theme
A single theme: the f0 dark theme (since the f0 restyle). `useTheme` (`frontend/src/hooks/useTheme.tsx`) keeps the old provider/hook API so consumers and test mocks still work, but `theme` is always `'dark'` and there is no theme selector. CSS variables in `frontend/src/styles/index.css` drive all styling via Tailwind CSS v4 `@theme` blocks; print layouts (execution report, campaign evidence) re-point those tokens to a fixed light palette.
