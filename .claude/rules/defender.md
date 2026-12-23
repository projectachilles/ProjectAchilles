---
paths:
  - "backend/src/services/defender/**"
  - "backend/src/services/edr/es-readiness.ts"
  - "backend/src/api/{defender,integrations}.routes.ts"
  - "backend/src/middleware/edrScope.middleware.ts"
  - "backend-serverless/src/services/defender/**"
  - "backend-serverless/src/api/defender.routes.ts"
  - "frontend/src/hooks/useDefenderConfig.ts"
  - "frontend/src/pages/analytics/components/DefenderTab.tsx"
  - "frontend/src/pages/settings/components/{Defender,EdrEs}*.tsx"
---

# Microsoft Defender

Alert-to-run evidence and prevention rules are in `edr-shared.md`.

### Microsoft Defender Integration

**EDR integrations are deployment-wide.** Defender, CrowdStrike and SentinelOne settings routes ignore the caller's Clerk org (`edrSettingsService()` in `integrations.routes.ts`, `getSettingsService` in `sentinelone.routes.ts`). Their background sync, enrichment and auto-resolve only ever read the deployment-wide section, so per-org credentials would never sync. `backend-serverless` works the same way. Startup logs a warning for EDR sections still saved under an org (`listDormantOrgEdrSections`). **With `REQUIRE_ORG_ISOLATION=true` (multi-tenant) the shared EDR config is read-only from the UI**: `requireDeploymentScopeForEdrWrite` (`middleware/edrScope.middleware.ts`) returns 403 on settings save/delete, auto-resolve mode, SentinelOne automatic mitigation and a SentinelOne re-backfill, so one tenant's admin can't change what runs for every tenant. There, use the `DEFENDER_*` / `CROWDSTRIKE_*` / `SENTINELONE_*` env vars. Alerts, pre-execution notices and Azure stay per org.
**EDR Elasticsearch readiness** (`services/edr/es-readiness.ts`): Save checks the analytics key with `_has_privileges` and creates the vendor's indices before responding (`elasticsearch` in the response), Test runs the read-only check (`GET /api/integrations/edr/:vendor/elasticsearch?fresh=1`), startup checks every configured EDR. Not ready = saved but a red "Saved, but not syncing" notice on the card (`EdrEsReadinessNotice`), re-checked once a minute. Its `VENDOR_ES` map (indices + ensure function) is keyed by `EdrVendorKey`, so a new EDR must list its indices there.
Pulls Secure Score, alerts (v2), and control profiles from Microsoft Graph API. Conditionally shown in Analytics dashboard when configured.

- **Configuration**: Settings → Integrations → Microsoft Defender card. Requires Azure AD App Registration with `SecurityEvents.Read.All` (Application type, admin consent)
- **Credentials**: `DEFENDER_TENANT_ID`, `DEFENDER_CLIENT_ID`, `DEFENDER_CLIENT_SECRET` env vars or UI (AES-256-GCM encrypted in `~/.projectachilles/integrations.json`)
- **Graph client**: Custom `fetch`-based (`services/defender/graph-client.ts`) — OAuth2 client_credentials, token caching, OData pagination, 429 retry
- **ES storage**: Single index `achilles-defender` with `doc_type` discriminator (`secure_score`, `control_profile`, `alert`). Sparse fields across doc types
- **Background sync**: Scores/controls every 6h, alerts every 5min (Docker: `setInterval`, Vercel: Cron at `/api/cron/defender-sync`)
- **Analytics routes**: 9 endpoints under `/api/analytics/defender/` (secure-score, alerts, controls, cross-correlation)
- **Cross-correlation**: Defense Score vs Secure Score over time, MITRE technique overlap between test results and Defender alerts
- **Conditional UI**: All Defender dashboard elements hidden when not configured (`useDefenderConfig` hook)
- **Serverless parity**: Full implementation in `backend-serverless/` with async blob storage and Vercel Cron

#### Auto-Resolve Pillar (third Defender pillar, Apr 2026)

Programmatically resolves Achilles-correlated alerts in Microsoft Defender so continuous-validation activity doesn't flood the SOC queue. Architecturally integral to the Defender integration, operationally opt-in.

- **Extra permission required**: `SecurityAlert.ReadWrite.All` on the Azure AD app (in addition to the existing read-only scopes). 403 failures surface the exact scope name in the error message.
- **Modes** (persisted in `auto_resolve_mode` field of Defender settings): `disabled` (default) | `dry_run` (compute + log + receipt, no PATCH) | `enabled` (PATCH via `MicrosoftGraphClient.updateAlert`)
- **Correlation flags on alert docs** (written by the enrichment pass when an alert matches an Achilles test): `f0rtika.achilles_correlated`, `f0rtika.achilles_test_uuid`, `f0rtika.achilles_matched_at`
- **Receipt flags on alert docs** (written by the auto-resolve pass): `f0rtika.auto_resolved`, `f0rtika.auto_resolved_at`, `f0rtika.auto_resolve_mode`, `f0rtika.auto_resolve_error`
- **Candidates**: `achilles_correlated`, status `new`, and the test's UUID in the alert's own file names or paths. A match by the bundle's name alone stays open, because it may be a real alert (`edr-shared.md`).
- **Resolver semantics**: PATCH sets `status=resolved`, `classification=informationalExpectedActivity`, `determination=securityTesting`, with an audit-trail comment naming the bundle UUID. 403 halts the pass cleanly; 404 writes a skip-forever receipt; transient errors skip the receipt so the next pass retries.
- **Cadence**: runs after every enrichment pass (5 min on Docker/Render/Fly, Vercel Cron tick on Vercel). Capped at 30 PATCHes per pass to protect the tenant from rate-limiting.
- **Defense Score invariant**: auto-resolve NEVER writes to test docs. Test docs and Defense Score stay byte-identical whether auto-resolve is disabled or enabled.
- **Routes**: `GET /api/integrations/defender/auto-resolve/status`, `PUT /.../mode`, `GET /.../receipts?limit=&offset=`
- **UI**: Collapsed `DefenderAutoResolveSection` inside the existing Defender settings card, shown only once Defender is configured
- **Key files**: `services/defender/auto-resolve.service.ts`, `graph-client.ts` (`updateAlert` + `GraphPatchError`), `enrichment.service.ts` (alert-side writes), `sync.service.ts` (wiring)
- **Customer setup guide**: `docs/defender-auto-resolve.md` (permission grant, dry-run audit, enable flow, troubleshooting)
