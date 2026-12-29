---
paths:
  - "agent/internal/executor/**"
  - "backend/src/services/agent/{results.service,resultDocs,testArtifacts}.ts"
  - "backend/src/services/analytics/index-management.service.ts"
  - "backend/src/services/tests/**"
  - "backend/src/api/tests.routes.ts"
  - "frontend/src/components/browser/BuildSection.tsx"
  - "frontend/src/pages/analytics/components/ExecutionsDataTable.tsx"
  - "frontend/src/pages/analytics/components/executions/**"
  - "backend-serverless/src/services/agent/{results.service,binary.service}.ts"
---

# Bundle results and test builds

### Bundle Results Ingestion

Both cyber-hygiene bundle tests and multi-stage intel-driven tests produce per-control/per-stage results that are fanned out into individual Elasticsearch documents for granular tracking. The same `bundle_results.json` protocol and backend ingestion pipeline handles both.

**Data flow:**
1. **Agent reads** `c:\F0\bundle_results.json` after test execution, validates `bundle_id` matches task UUID, and includes it in the result payload (`agent/internal/executor/executor.go`)
2. **Backend detects** `bundle_results.controls` in the task result and routes to `ingestBundleControls()` instead of the standard single-document path (`backend/src/services/agent/results.service.ts`)
3. **Bulk fan-out** — each control becomes an independent ES document with its own `exit_code`, `severity`, `techniques`, and `tactics` via `client.bulk()` operations

**Additional ES fields for bundle controls:**

| Field | Type | Description |
|-------|------|-------------|
| `f0rtika.bundle_id` | keyword | Bundle test UUID |
| `f0rtika.bundle_name` | keyword | Bundle human-readable name |
| `f0rtika.control_id` | keyword | Individual control ID (e.g., `CH-DEF-001`) |
| `f0rtika.control_validator` | keyword | Parent validator name |
| `f0rtika.control_description` | text | Plain-language "what this stage does" from the control's `description` in `bundle_results.json`; optional, omitted when empty (API: `control_description`) |
| `f0rtika.is_bundle_control` | boolean | `true` for fan-out bundle control documents |

Each control uses its own `exit_code`/`severity`/`techniques`, so the Defense Score counts each control independently.

**Composite test_uuid**: Bundle control documents use `<bundle-uuid>::<control-id>` as the `test_uuid` (e.g., `7659eeba-f315-440e-9882-4aa015d68b27::CH-IEP-003`). The `::` separator is unambiguous — UUIDs and control IDs contain only hyphens. Use `split('::')` to decompose.

**Executions table grouping**: The frontend Executions table groups bundle controls under collapsible parent rows. The parent row shows the bundle name, a `X/Y Protected` summary badge, and an item count badge. The badge shows "X controls" for cyber-hygiene bundles and "X stages" for other categories (e.g., intel-driven). Expanding reveals individual sub-rows with per-control/per-stage results. Bundle controls with explicit `skipped: true` and exit code 0 render as "Not assessed" for cyber-hygiene and "Skipped" otherwise; legacy non-cyber-hygiene stages with exit code 0 also render as "Skipped". They are excluded from the Protected/Unprotected count. An unmarked cyber-hygiene exit 0 remains inconclusive. Standalone (non-bundle) tests render as flat rows unchanged.

**Key files:**
- `agent/internal/executor/executor.go` — bundle file read and validation
- `agent/internal/executor/types.go` — `BundleResults` and `BundleControlResult` Go structs
- `backend/src/types/agent.ts` — `BundleResults` and `BundleControlResult` TS interfaces
- `backend/src/services/agent/results.service.ts` — `ingestBundleControls()` fan-out logic
- `backend/src/services/analytics/index-management.service.ts` — ES mapping with bundle fields

The bundle results protocol is defined in the f0_library (`CLAUDE.md` → "Bundle Results Protocol" section).

**Multi-binary bundle support:**
Some bundles (baseline, identity-endpoint) use a multi-binary architecture where each validator is a separate embedded binary. The orchestrator runs `build_all.sh` which needs the active signing certificate to sign validator binaries before embedding. The build service passes the cert via environment variables:
- `F0_SIGN_CERT_PATH` — absolute path to the active PFX certificate
- `F0_SIGN_CERT_PASS_FILE` — path to a temporary file containing the cert password (cleaned up after build)

These env vars are set automatically in `buildService.ts` when a `build_all.sh` is detected and the target platform is Windows. Password files (this one and the one for `osslsigncode -readpass`) are written by `writePrivateTempFile()` (`services/tests/privateTempFile.ts`): mode `0o600`, in a `0700` directory of their own under the system temp directory, removed in a `finally` block. Never write one into `~/.projectachilles/builds/<uuid>/`: the agent download route serves from that folder.

**Build folder access:** an agent downloads from `builds/<uuid>/` only the names the build record lists (`servableBinaryNames()` in `services/agent/testArtifacts.ts`; `backend-serverless/` has its own copy in `binary.service.ts`). `getBuildDir()` returns null for an id that is not one folder name, and `test_uuid` / `binary_name` are validated in the task, schedule and campaign schemas (`TestUuidSchema`, `BinaryNameSchema`). A new file kept in a build folder needs no rule of its own; a new kind of downloadable artifact must be listed in the build record.

**Build environment:** build subprocesses (`go build`, `go mod`, `build_all.sh`) get an allowlisted environment from `buildSubprocessEnv()` (`services/tests/buildEnv.ts`), never `process.env`, so test-library code can't read the backend's secrets from it. Add a name to the allowlist (or to `BUILD_ENV_PASSTHROUGH` on one install) when a build needs it. It is not a sandbox: scripts still run as the backend user. A bubblewrap sandbox was tried and rejected (#799): bwrap can't create namespaces under Docker's default seccomp profile, and the library's scripts need the network (`go mod download`) and the signing cert.

### Certificate System & Code Signing
- Multi-cert storage: `~/.projectachilles/certs/cert-<timestamp>/` (max 5)
- Active cert tracked in `active-cert.txt`
- Legacy flat files auto-migrate to subdirectory on first `listCertificates()` call
- Build service reads active cert dynamically via `settingsService.getActiveCertPfxPath()`
- **Windows signing**: `osslsigncode` with PFX certificate (password via temp file, not CLI arg)
- **macOS signing**: `rcodesign sign --code-signature-flags adhoc` (in-place, no certificate needed)
- **Linux**: No code signing
- Both agent builds (`agentBuild.service.ts`) and test builds (`buildService.ts`) follow the same signing logic
- `last-build-failure.json` is written and cleared only while the build holds its `.building` marker (`noteOutcome`), or another process's newer outcome could be overwritten
- Serverless: a PFX is stored only encrypted (`cert.pfx.enc`, `sealPfx`), because every blob of the store is public. Never hand out a Blob URL for one
- Signing failures are non-fatal — builds continue unsigned

### Source-Built vs External Embed Dependencies
`EmbedDependency` has a `sourceBuilt: boolean` flag distinguishing binaries compiled from Go source by `build_all.sh` from external pre-compiled binaries. Detection uses four heuristics in `isSourceBuiltBinary()` (`buildService.ts`):
1. **Direct match** — `foo.exe` → `foo.go` exists
2. **Hyphen-to-underscore** — `validator-defender.exe` → `validator_defender.go` exists
3. **UUID-prefix stage** — `<uuid>-T1486.exe` → strip UUID, check `stage-T1486.go` or prefix match (`stage1-defense-evasion.go`)
4. **Fallback** — parse `build_all.sh` for literal `go build -o <filename>`

Only external (non-source-built) missing deps block the Build button and show Upload. Source-built deps show a wrench icon + "Auto-built" label. `saveUploadedFile()` rejects uploads for source-built deps.
