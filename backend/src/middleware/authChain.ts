// The middleware that reads the caller's browser session, mounted once in
// server.ts before the CLI token and API key middleware. Each mode's modules
// are loaded only for that mode, so OIDC mode never loads the Clerk SDK.

import type { RequestHandler } from 'express';
import type { AuthConfig } from '../services/auth/authConfig.js';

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
  return [];
}
