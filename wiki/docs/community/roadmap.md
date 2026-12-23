---
sidebar_position: 3
title: "Roadmap"
description: "ProjectAchilles product roadmap — planned features and development direction."
---

# Roadmap

## Q1 2026 (Completed)

- Agent system (enrollment, heartbeat, task execution, self-update)
- Code signing (Windows Authenticode, macOS ad-hoc)
- Task scheduling (daily/weekly/monthly, randomized timing)
- 30+ analytics endpoints (Defense Score, heatmaps, treemaps, trends)
- Microsoft Defender integration (Secure Score, alerts, cross-correlation)
- Trend alerting (Slack Block Kit, email via Nodemailer)
- MITRE ATT&CK coverage matrix
- 5 deployment targets (Docker, Railway, Render, Fly.io, Vercel)
- macOS agent support (launchd, sysctl, rcodesign)
- Remote agent uninstall
- Risk acceptance tracking
- 3 visual themes (replaced by a single dark theme later in 2026)

## Q2 2026 (Shipped)

- CLI tool for headless operations (`achilles`, with AI chat agent and unified `deploy` TUI)
- Documentation wiki (this site)
- API keys for programmatic access (`pa_` bearer tokens with scoped permissions)
- Write-index rollover (dated `achilles-results-<date>` write indices)
- Public + on-prem single-server deployment targets (Caddy TLS)
- Azure/Entra certificate authentication for the Defender integration
- Defender tab redesign (alert drill-down, correlation timeline, detection rate)
- Per-machine schedule randomization
- Blog at [blog.projectachilles.io](https://blog.projectachilles.io) with Spanish/English auto-translation

Carried over to Q3: agent groups and tagging, custom dashboard builder, enhanced reporting (PDF/CSV export). Agent tagging and PDF/CSV reporting have since shipped; agent groups and the dashboard builder are under [Planned](#planned).

## Q3–Q4 2026 (Shipped)

- EDR integrations: CrowdStrike Falcon, SentinelOne and Sophos Central, next to Microsoft Defender, each with alert correlation and auto-resolve
- Palo Alto Cortex XDR integration, built from public documentation and awaiting validation on a real tenant
- Verdicts from the EDR's own evidence per stage (Protected, Prevented, Detected), and EDR-killed runs and launch blocks counted as protection
- Defense Score on the latest result per test and endpoint; chain depth and stage coverage for multi-stage tests
- Test campaigns (tests x endpoints, one-click runs, evidence matrix)
- Pre-execution notices and a daily advance digest for the security team
- Print-ready execution report (PDF) and CSV/JSON exports
- Server installer (`achilles-installer`) for on-prem LAN and cloud servers, with a name-constrained CA
- Windows Hyper-V appliance and an offline kit for workshops
- Console identity (code, name and colour per install)
- Agent update safety checks, per-OS test binaries, and capacity work for fleets of thousands of agents
- Console rebuilt on the f0 design language (single dark theme)
- Sign-in through your organization's own identity provider (OpenID Connect: Entra ID, Keycloak, or Active Directory through Keycloak, see [OIDC with Active Directory](../deployment/oidc-active-directory); AD FS is not supported today) for server installs (the Server Installer; other one-origin installs by hand), with roles from a claim, break-glass access and installer support. Clerk stays the default and the only option on Vercel, and Entra ID can still be used through a Clerk enterprise connection ([Microsoft Entra ID SSO](../user-guide/authentication/entra-id-sso)). See [OIDC Sign-in](../deployment/oidc-sign-in)

## Planned

Not yet scheduled. The quarters these were first listed under have passed.

- SIEM connectors (Splunk, Sentinel)
- Compliance reporting templates (DORA, TIBER-EU)
- Advanced scheduling (event-triggered execution)
- Agent groups, custom dashboard builder
- AI-powered test recommendations
- Automated gap analysis
- Threat actor emulation profiles
- Community test marketplace

*Deferred:* multi-tenancy. One install per organization is the supported separation model; what shared installs would need is tracked in [#715](https://github.com/projectachilles/ProjectAchilles/issues/715).

## Contributing to the Roadmap

Have ideas for features? Open a [GitHub Discussion](https://github.com/projectachilles/ProjectAchilles/discussions) with the "feature-request" label.
