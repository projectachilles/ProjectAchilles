import { Router } from 'express';
import type { AuthConfig } from '../services/auth/authConfig.js';

/**
 * Routes under /api/auth. No sign-in needed: the frontend reads
 * GET /api/auth/config before it knows how to sign anyone in.
 */
export function createAuthRouter(config: AuthConfig): Router {
  const router = Router();

  // The mode, and in OIDC mode the name shown on the sign-in button. Nothing
  // else from the settings: the issuer, client id and secret stay server-side.
  const body = config.mode === 'oidc'
    ? { mode: 'oidc' as const, providerName: config.providerName }
    : { mode: 'clerk' as const };

  router.get('/config', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(body);
  });

  return router;
}
