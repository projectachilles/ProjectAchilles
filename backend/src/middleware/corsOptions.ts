import type { CorsOptions } from 'cors';
import type { AuthConfig } from '../services/auth/authConfig.js';

const EXPOSED_HEADERS = ['Authorization', 'Content-Disposition', 'X-Result-Truncated'];

/**
 * The CORS options for the sign-in mode.
 *
 * Clerk mode: the origin from CORS_ORIGIN (default the Vite dev server) with
 * credentials allowed, for Clerk authentication flows.
 *
 * OIDC mode: the console's public address as the origin, and no credentials.
 * The console and its API share that one origin, which needs no CORS, so no
 * other origin is allowed to send the session cookie and read the answer.
 * The CSRF guard's X-CSRF-Token header is allowed.
 */
export function corsOptions(config: AuthConfig, env: NodeJS.ProcessEnv = process.env): CorsOptions {
  if (config.mode === 'oidc') {
    return {
      origin: config.publicUrl,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
      exposedHeaders: [...EXPOSED_HEADERS],
    };
  }
  return {
    origin: env.CORS_ORIGIN || 'http://localhost:5173',
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: [...EXPOSED_HEADERS],
  };
}
