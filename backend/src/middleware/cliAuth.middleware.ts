/**
 * CLI token authentication middleware.
 *
 * Validates JWT tokens issued by the CLI device flow. Mounted after the
 * browser session (Clerk, or the OIDC session cookie): a request that already
 * has a principal is left alone. In OIDC mode the token's user is checked
 * with the identity provider (ensureValidated) on every request, as a cookie
 * session is.
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { safeClerkAuth } from './clerkAuthHelpers.js';
import { isCliTokenRevoked } from '../services/cliSessions.js';
import { ensureValidated } from '../services/auth/revalidation.js';
import type { Validation } from '../services/auth/revalidation.js';
import type { AuthConfig, OidcConfig } from '../services/auth/authConfig.js';

interface CliTokenPayload {
  sub: string;
  org_id: string;
  role: string | null;
  type: 'cli';
  iat: number;
  exp: number;
}

function getCliSecret(): string | undefined {
  return process.env.CLI_AUTH_SECRET;
}

export const CLI_TOKEN_ISSUER = 'projectachilles';

/**
 * The deployment a CLI token is issued for and accepted by: this server's
 * public URL. Signing and verifying both read it here, so a token minted by
 * another deployment is refused even when the two share a CLI_AUTH_SECRET.
 */
export function cliTokenAudience(): string {
  return process.env.AGENT_SERVER_URL || 'http://localhost:3000';
}

/**
 * What the rate limiter reads from `res.locals.cliUnverified`: a CLI token
 * whose user the provider could not be asked about past the grace period. It
 * is no principal; the UI rate limiter counts the request against that user,
 * not the address. Not `oidcUnverified`, which would make the CSRF guard
 * apply to a bearer request.
 */
export interface CliUnverified {
  userId: string;
}

// The user ids each sign-in mode issues: a CLI token made under the other
// mode is no principal after the mode changes.
const USER_ID_PREFIX: Record<AuthConfig['mode'], string> = { clerk: 'user_', oidc: 'ou_' };

/**
 * Extracts and validates a CLI JWT from the Authorization header.
 * Returns the decoded payload if valid, null otherwise. The user id must be
 * one the sign-in mode issues (`user_` for Clerk, `ou_` for OIDC).
 */
export function validateCliToken(req: Request, mode: AuthConfig['mode']): CliTokenPayload | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return null;

  const token = authHeader.slice(7);
  const secret = getCliSecret();
  if (!secret) return null;

  try {
    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: CLI_TOKEN_ISSUER,
      audience: cliTokenAudience(),
    }) as CliTokenPayload;
    if (decoded.type !== 'cli') return null;
    // The user was removed or their role changed after this token was issued.
    // A failed lookup throws into the catch below: no auth, never a pass.
    if (typeof decoded.sub !== 'string' || typeof decoded.iat !== 'number') return null;
    if (!decoded.sub.startsWith(USER_ID_PREFIX[mode])) return null;
    if (isCliTokenRevoked(decoded.sub, decoded.iat)) return null;
    return decoded;
  } catch {
    return null;
  }
}

// The organization a token carries. The device flow stores 'default' (or
// nothing) for a user without an organization. Such a token must carry no
// org, exactly like the same user's browser session; otherwise every
// org-scoped route would treat the CLI user as a member of an organization
// named "default".
function tokenOrg(payload: CliTokenPayload): string | undefined {
  return payload.org_id && payload.org_id !== 'default' ? payload.org_id : undefined;
}

// Sets req.auth as a function returning the auth data (Clerk's @clerk/express
// API, which requireClerkAuth() and the helpers read), with the same fields on
// the function for legacy property reads.
function setPrincipal(req: Request, authData: Record<string, unknown>): void {
  const authFn = () => authData;
  Object.assign(authFn, authData);
  (req as unknown as Record<string, unknown>).auth = authFn;
}

// Error text for the log, with the bearer token removed should any layer have put it there.
function describeError(err: unknown, token: string): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return token ? text.split(token).join('[token]') : text;
}

/**
 * Accepts a CLI token when no principal is set yet (a browser session wins).
 *
 * Clerk mode: a valid token becomes the principal, with the role it carries.
 *
 * OIDC mode: after the token checks, ensureValidated decides whether the
 * provider still vouches for the token's user. `ok`: the principal, with the
 * role, name and email of the user's row as the check leaves it and the
 * install's organization (OIDC_ORG_ID, never the token's), as for a cookie
 * session (no `session` flag: a CLI token is not a browser session). A refusal: no principal. The
 * provider could not be asked past the grace period, or the check threw: no
 * principal, `res.locals.authUnavailable` (the guards answer 503) and
 * `res.locals.cliUnverified` (the rate limiter's user). Always ends in
 * next(), never next(err).
 */
export function acceptCliAuth(config: AuthConfig): RequestHandler {
  if (config.mode === 'oidc') return acceptOidcCliAuth(config);
  return (req: Request, _res: Response, next: NextFunction) => {
    // Only inject CLI auth if Clerk didn't already authenticate. safeClerkAuth
    // handles both Clerk's v5 callable form and legacy property form, and
    // swallows throws from malformed JWTs (which would otherwise escape as a
    // 500 from this middleware).
    if (safeClerkAuth(req)?.userId) {
      return next();
    }

    const cliPayload = validateCliToken(req, 'clerk');
    if (cliPayload) {
      const orgId = tokenOrg(cliPayload);
      setPrincipal(req, {
        userId: cliPayload.sub,
        orgId,
        sessionClaims: {
          org_id: orgId,
          metadata: { role: cliPayload.role },
        },
      });
    }
    next();
  };
}

function acceptOidcCliAuth(config: OidcConfig): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // A cookie session already set the principal.
    if (safeClerkAuth(req)?.userId) {
      next();
      return;
    }
    const cliPayload = validateCliToken(req, 'oidc');
    if (!cliPayload) {
      next();
      return;
    }

    const userId = cliPayload.sub;
    let v: Validation | null = null;
    try {
      v = await ensureValidated(userId);
    } catch (err) {
      // The check could not be made (a failed write, a busy database): answered
      // as for a provider that could not be asked (503), never as signed out.
      const token = (req.headers.authorization ?? '').slice(7);
      console.error(`[cli] Could not check the CLI sign-in of user ${userId}; the request goes on unconfirmed: ${describeError(err, token)}`);
    }

    if (v === null || (!v.ok && v.reason === 'unavailable')) {
      res.locals.authUnavailable = true;
      res.locals.cliUnverified = { userId } satisfies CliUnverified;
    } else if (v.ok) {
      // The install's organization, as the cookie session sets it: the token's
      // org_id is what /verify stored up to 7 days ago, and the operator may
      // have changed OIDC_ORG_ID since. It is not read in this mode.
      const orgId = config.orgId;
      setPrincipal(req, {
        userId,
        orgId,
        sessionClaims: {
          org_id: orgId,
          metadata: { role: v.user.role },
          ...(v.user.name ? { name: v.user.name } : {}),
          ...(v.user.email ? { email: v.user.email } : {}),
        },
      });
    }
    // unknown, inactive, expired: no principal (the check has already ended
    // the CLI sessions of a user it deactivated).
    next();
  };
}
