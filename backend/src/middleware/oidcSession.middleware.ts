// OIDC mode: turns the session cookie into the request's principal, in the
// shape every route guard already reads (requireClerkAuth, requirePermission,
// requireUserSession, getUserOrgId, ...). It never answers a request itself:
// without a live session the request goes on with no principal and the
// guards answer 401.

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { OidcConfig } from '../services/auth/authConfig.js';
import { csrfTokenFor, findSession } from '../services/auth/sessions.js';
import { getAuthUser } from '../services/auth/authUsers.js';
import type { AppRole } from '../types/roles.js';

/** What the session routes and the CSRF guard read from `res.locals.oidcSession`. */
export interface OidcRequestSession {
  cookieValue: string;
  csrfToken: string;
  expiresAt: string;
  user: { id: string; name: string; email: string };
  role: AppRole;
}

/**
 * The session cookie's name. Over https it carries the `__Host-` prefix, which
 * browsers accept only from a secure origin with no Domain and Path=/, so a
 * sibling host cannot set it. On http://localhost the prefix is dropped,
 * because not every browser accepts it there.
 */
export function sessionCookieName(config: Pick<OidcConfig, 'secureCookies'>): string {
  return config.secureCookies ? '__Host-achilles_session' : 'achilles_session';
}

/**
 * The value of one cookie in a Cookie header: everything after the first `=`,
 * trimmed, not URL-decoded (session values are base64url). Names are compared
 * exactly. Undefined when the cookie is absent or sent more than once: a
 * second copy may have been planted by another site on a parent domain, and
 * which one is ours cannot be told.
 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  let value: string | undefined;
  let seen = 0;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    seen++;
    value = part.slice(eq + 1).trim();
  }
  return seen === 1 ? value : undefined;
}

/**
 * The names in a Cookie header that start with `prefix` (compared exactly,
 * from the start of the trimmed name), each listed once, in the order they
 * first appear. A part with no `=` names no cookie.
 */
export function cookieNamesWithPrefix(header: string | undefined, prefix: string): string[] {
  if (!header) return [];
  const names: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name.startsWith(prefix) && !names.includes(name)) names.push(name);
  }
  return names;
}

// Error text is logged with the cookie value removed, should any layer have put it there.
function describeError(err: unknown, cookieValue: string): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return cookieValue ? text.split(cookieValue).join('[cookie]') : text;
}

/**
 * Sets `req.auth` (callable, with the same fields on the function, like the
 * CLI and API key principals) and `res.locals.oidcSession` for a request that
 * carries a live OIDC session of an active user whose issuer is OIDC_ISSUER.
 * The role is the session's, set at sign-in and by the user's later sign-ins;
 * the name and email come from the user's row. Mounted first in
 * the chain, so a cookie session wins over a bearer sent in the same request
 * and the CSRF guard applies to it.
 */
export function oidcSessionAuth(config: OidcConfig): RequestHandler {
  const cookieName = sessionCookieName(config);
  const life = { idleMinutes: config.sessionIdleMinutes, maxHours: config.sessionMaxHours };

  return (req: Request, res: Response, next: NextFunction): void => {
    const cookieValue = readCookie(req.headers.cookie, cookieName);
    if (cookieValue === undefined) {
      next();
      return;
    }

    let current: OidcRequestSession | null = null;
    try {
      const session = findSession(cookieValue, life);
      const user = session ? getAuthUser(session.userId) : null;
      // An OIDC session of an active user of the configured issuer: a session
      // made under another OIDC_ISSUER ends when the setting changes.
      if (session && session.kind === 'oidc' && user && user.active && user.issuer === config.issuer) {
        current = {
          cookieValue,
          csrfToken: csrfTokenFor(cookieValue),
          expiresAt: session.expiresAt,
          user: { id: user.id, name: user.name, email: user.email },
          role: session.role,
        };
      }
    } catch (err) {
      // Fail closed: no principal, and the guards answer 401.
      console.error(`[sessions] Could not read the session; the request goes on signed out: ${describeError(err, cookieValue)}`);
      current = null;
    }

    if (current) {
      const authData = {
        userId: current.user.id,
        orgId: config.orgId,
        sessionClaims: {
          org_id: config.orgId,
          metadata: { role: current.role },
          name: current.user.name,
          email: current.user.email,
        },
        session: true as const,
      };
      const authFn = () => authData;
      Object.assign(authFn, authData);
      (req as unknown as Record<string, unknown>).auth = authFn;
      res.locals.oidcSession = current;
    }
    next();
  };
}
