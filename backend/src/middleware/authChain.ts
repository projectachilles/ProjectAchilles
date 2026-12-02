// The middleware that reads the caller's credentials, mounted once in
// server.ts: the browser session first, then the CLI token, then (in
// server.ts) the API key. Each mode's modules are loaded only for that mode,
// so OIDC mode never loads the Clerk SDK. The CLI modules imported here load
// no Clerk module in OIDC mode (the middleware and directory they use load
// Clerk only in Clerk mode). The CLI's device-flow routes are reached only
// through buildCliRoutes below, in both modes.

import rateLimit from 'express-rate-limit';
import type { RequestHandler, Router } from 'express';
import type { AuthConfig } from '../services/auth/authConfig.js';
import { acceptCliAuth } from './cliAuth.middleware.js';
import { cliBearerLimiterSkip } from './cliBearerLimiterSkip.js';
import cliAuthRoutes from '../api/cli-auth.routes.js';

export async function buildSessionAuth(config: AuthConfig): Promise<RequestHandler[]> {
  if (config.mode === 'clerk') {
    const { clerkAuth } = await import('./clerk.middleware.js');
    const { hydrateClaimsFromClerk } = await import('./clerkClaimsFallback.middleware.js');
    // Clerk parses the session (it never rejects; route guards do), then the
    // role and organization are filled from Clerk when the session token
    // lacks the metadata claim (a new Clerk instance has no session token
    // customisation).
    return [clerkAuth, hydrateClaimsFromClerk()];
  }
  // OIDC: the session cookie becomes the principal (it never rejects), then
  // the CSRF guard refuses a cookie-session request another site may have
  // triggered. The guard leaves requests without a cookie session alone.
  const { oidcSessionAuth } = await import('./oidcSession.middleware.js');
  const { csrfGuard } = await import('./csrf.middleware.js');
  return [oidcSessionAuth(config), csrfGuard(config)];
}

/**
 * CLI token auth, mounted after the session chain and before the API key
 * middleware, in both modes. In OIDC mode every CLI request re-checks the
 * token's user with the provider (ensureValidated), as a cookie session does,
 * so a person disabled at the provider loses the CLI within the same re-check
 * interval (OIDC_REVALIDATE_MINUTES) as the console.
 */
export function buildCliAuth(config: AuthConfig): RequestHandler[] {
  // Rate-limit unverified Bearer tokens before acceptCliAuth runs jwt.verify
  // on them. HMAC is fast and not crackable in band, but defense-in-depth
  // against an attacker hammering the CLI JWT verifier (e.g. probing for
  // a weak CLI_AUTH_SECRET). Skip predicate filters out everything that
  // isn't a CLI-token candidate — see cliBearerLimiterSkip for the rules.
  const cliBearerAuthLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many authentication attempts' },
    skip: cliBearerLimiterSkip,
  });

  // CLI token auth: if a valid CLI JWT is present and the session chain set no
  // principal, inject a Clerk-compatible req.auth so downstream
  // requireClerkAuth() works.
  return [cliBearerAuthLimiter, acceptCliAuth(config)];
}

/**
 * The CLI device-flow routes (/api/cli/auth), mounted in both modes. Each
 * token they issue is for the user as the identity directory has them then
 * (Clerk, or in OIDC mode the provider's re-check).
 */
export function buildCliRoutes(_config: AuthConfig): Router {
  return cliAuthRoutes;
}
