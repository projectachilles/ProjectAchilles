import type { HelmetOptions } from 'helmet';

type CspOption = Exclude<HelmetOptions['contentSecurityPolicy'], boolean | undefined>;
export type CspDirectives = NonNullable<CspOption['directives']>;

/**
 * The API's Content-Security-Policy directives for the install's sign-in mode.
 *
 * Clerk mode: PA-012: unsafe-inline required for scriptSrc (Clerk SDK v5
 * injects inline scripts for session init/token refresh; no nonce support as
 * of 2026-03). Mitigated by restricting all other directives and adding
 * form-action/frame-ancestors. connectSrc names Clerk's hosts.
 *
 * OIDC mode: no Clerk code is ever loaded, so scripts, styles and connections
 * are limited to the origin itself.
 */
export function cspDirectives(mode: 'clerk' | 'oidc'): CspDirectives {
  const clerk = mode === 'clerk';
  return {
    defaultSrc: ["'self'"],
    scriptSrc: clerk ? ["'self'", "'unsafe-inline'"] : ["'self'"],
    styleSrc: clerk ? ["'self'", "'unsafe-inline'"] : ["'self'"],
    imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
    connectSrc: clerk ? ["'self'", 'https://*.clerk.com', 'https://*.clerk.accounts.dev'] : ["'self'"],
    frameSrc: ["'self'", 'blob:'],
    fontSrc: ["'self'", 'data:'],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'self'"],
    workerSrc: ["'self'", 'blob:'],
    upgradeInsecureRequests: [],
  };
}
