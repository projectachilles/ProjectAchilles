---
sidebar_position: 10
title: Production Checklist
description: Pre-flight checklist for deploying ProjectAchilles to production — security, configuration, testing, and verification.
---

# Production Checklist

Use this checklist before going live with any deployment target.

## Pre-Deployment

- [ ] Code committed and pushed to GitHub main branch
- [ ] Backend builds successfully (`npm run build`)
- [ ] Frontend builds successfully (`npm run build`)
- [ ] All tests pass (`npm test` in backend and frontend)
- [ ] Development environment working with current code

## Phase 1: Authentication (30 min)

Do **Clerk Setup** (the default), or **OIDC Setup** for an install that signs
in through your own identity provider ([OIDC Sign-in](./oidc-sign-in)).

### Clerk Setup

- [ ] Created Clerk production instance
- [ ] Added authorized domains (frontend + backend URLs)
- [ ] Added redirect URLs: `https://<your-domain>/*`
- [ ] Copied production API keys (`pk_live_...`, `sk_live_...`)
- [ ] Added `{"metadata": "{{user.public_metadata}}"}` to the session token claims (**Configure → Sessions → Customize session token**) on the production instance ([details](./clerk-setup#session-token-claim))
- [ ] Set **Configure → Access mode** to **Invite-only**, or enabled the allowlist ([details](./clerk-setup#restrict-sign-ups))
- [ ] After the first sign-in: set `{"role": "admin"}` in the first admin's public metadata ([details](./clerk-setup#first-admin)); invite the rest from **Settings → Users**

### OAuth Providers (Clerk; Production Requires Custom Credentials)

:::danger[OAuth Configuration Required]
Clerk development instances use shared OAuth credentials. **Production instances require your own.** Without them, social login buttons redirect with an empty `client_id`, resulting in a 404 error.
:::

**Google OAuth:**
- [ ] Created OAuth client at [Google Cloud Console](https://console.cloud.google.com)
- [ ] Added Clerk redirect URI: `https://clerk.<your-domain>/v1/oauth_callback`
- [ ] Entered Client ID and Client Secret in Clerk Dashboard

**GitHub OAuth:**
- [ ] Created OAuth app at [GitHub Developer Settings](https://github.com/settings/developers)
- [ ] Set callback URL to Clerk callback URL
- [ ] Entered Client ID and Client Secret in Clerk Dashboard

**Microsoft OAuth (if enabled):**
- [ ] Registered app in [Azure Portal](https://portal.azure.com)
- [ ] Added Clerk redirect URI
- [ ] Entered Application ID and Client Secret in Clerk Dashboard

### OIDC Setup

- [ ] `AUTH_MODE=oidc` and the issuer, client ID and client secret set through the installer (`deploy.config.env`), not by hand in `backend/.env`
- [ ] The issuer names your tenant or realm. For Entra ID: `https://login.microsoftonline.com/<tenant-id>/v2.0`, never `common` or `organizations` ([details](./oidc-entra-id#configure))
- [ ] Redirect URI registered at the provider: `https://<your-domain>/api/auth/oidc/callback`
- [ ] Roles assigned at the provider, with values that match `OIDC_ROLE_MAP`; in Entra ID, **Assignment required** on ([details](./oidc-entra-id#assignment))
- [ ] The first administrator holds the admin value, and you know who at the provider can assign it ([details](./oidc-sign-in#roles))
- [ ] `offline_access` kept in `OIDC_SCOPES`, so a person disabled at the provider loses access within `OIDC_REVALIDATE_MINUTES` ([details](./oidc-sign-in#when-access-ends))
- [ ] A provider behind a private certificate authority: its CA certificate in `OIDC_CA_CERT_FILE` ([details](./oidc-keycloak#private-ca))
- [ ] An account with no role tried once: it lands on "Your account has no role in this console."
- [ ] Break-glass tested once while the provider works: `achilles-installer break-glass`, link pasted into your own browser, then `break-glass --end` ([details](./oidc-sign-in#break-glass))

## Phase 2: Infrastructure Setup (30 min)

### Backend

- [ ] Service deployed and running
- [ ] Persistent storage configured (volume/disk/Blob)
- [ ] All environment variables set (see [Environment Variables](./environment-variables))
- [ ] `ENCRYPTION_SECRET` set to a stable random value of 32+ characters (the backend can't save settings without it)
- [ ] `CLI_AUTH_SECRET` set, if anyone will use the CLI (not on Vercel)
- [ ] `CORS_ORIGIN` set to frontend URL (with `https://`)
- [ ] `AGENT_SERVER_URL` set to backend URL (with `https://`)

### Frontend

- [ ] Service deployed and running
- [ ] `VITE_CLERK_PUBLISHABLE_KEY` set (with `VITE_` prefix)
- [ ] API URL configured (via `VITE_API_URL` or nginx proxy)

### Elasticsearch

- [ ] Elastic Cloud deployment active
- [ ] `ELASTICSEARCH_CLOUD_ID` and `ELASTICSEARCH_API_KEY` configured
- [ ] Connection verified via Analytics → Setup

## Phase 3: Domain Configuration (20 min)

- [ ] Custom domains added to hosting provider
- [ ] DNS records created (CNAME for Render/Vercel, A/AAAA for Fly.io)
- [ ] DNS propagation verified: `dig <your-domain> +short`
- [ ] TLS certificates provisioned (auto via Let's Encrypt)
- [ ] HTTPS working for both frontend and backend
- [ ] Clerk DNS records added (`clerk.<domain>` CNAME)
- [ ] Environment variables updated with custom domain URLs

## Phase 4: Testing (30 min)

### Basic Access

- [ ] Frontend loads at production URL
- [ ] Redirects to the Clerk sign-in page (OIDC: to your provider)
- [ ] No SSL certificate warnings
- [ ] HTTPS enforced (HTTP redirects to HTTPS)

### Authentication

- [ ] Google sign-in works
- [ ] GitHub sign-in works
- [ ] Microsoft sign-in works (if enabled)
- [ ] Sign-out works
- [ ] Re-authentication works after session expiry

### Module Testing

- [ ] Browser: View test list
- [ ] Browser: View test details and files
- [ ] Analytics: Setup page accessible
- [ ] Analytics: Dashboard renders with ES data
- [ ] Agent: Enrollment token creation
- [ ] Agent: Agent management page loads
- [ ] Endpoints: signing certificate trusted, ASR exclusion for `C:\F0` in place, pilot checks pass ([Endpoint Prerequisites](./endpoint-prerequisites#7-verify-on-a-pilot-endpoint))

### API Verification

```bash
curl https://<backend-domain>/api/health
# Expected: {"status":"ok","service":"ProjectAchilles",...}
```

- [ ] Health endpoint responds
- [ ] CORS headers present on cross-origin requests
- [ ] Rate limiting active (enrollment: 300/15min per IP; agent device: 30/min per agent)

### Browser Console

- [ ] No JavaScript errors
- [ ] No CORS errors
- [ ] No mixed content warnings
- [ ] Auth headers present in network requests

## Phase 5: Security

- [ ] HTTPS enforced on all endpoints
- [ ] Session cookies marked as Secure and HttpOnly
- [ ] CORS restricted to production domain only
- [ ] No secrets committed to the repository
- [ ] Strong ENCRYPTION_SECRET (32+ characters)
- [ ] `REQUIRE_ORG_ISOLATION=true` considered, if your users belong to Clerk organizations (see [Environment Variables](./environment-variables#organization))
- [ ] Rate limiting active on auth and enrollment endpoints
- [ ] Elasticsearch credentials stored encrypted

## Post-Deployment

- [ ] Set up monitoring/alerting for downtime
- [ ] Document production URLs and configuration
- [ ] Store API keys securely (password manager or vault)
- [ ] Schedule post-deployment review
- [ ] Test agent enrollment and task execution end-to-end

## Verify what is deployed

`GET /api/health` reports the build identity, so "did this deploy pick up that
fix?" is answerable without logging into the hosting provider:

```bash
curl -s https://<tenant>.agent.projectachilles.io/api/health
```

```json
{
  "status": "ok",
  "service": "ProjectAchilles",
  "version": "2.11.0",
  "commit": "6085fd7abcdef...",
  "commit_short": "6085fd7",
  "branch": "main",
  "timestamp": "2026-09-01T23:00:00.000Z"
}
```

Compare `commit_short` against `git log --oneline -5 origin/main`.

`commit` is populated automatically on Render and Vercel, which each
inject their own variable. Server installs (`scripts/deploy-server.sh`,
`achilles-installer`) and the repository's Fly.io workflow pass the commit as a
build argument. For a plain `docker compose build` or your own image build,
stamp it yourself:

```bash
docker build --build-arg GIT_COMMIT=$(git rev-parse HEAD) -t achilles-backend backend/
```

Without it the endpoint still reports the correct `version`; `commit` is simply
`null`.
