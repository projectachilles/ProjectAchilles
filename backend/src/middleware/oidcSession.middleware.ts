// OIDC mode: turns the session cookie into the request's principal, in the
// shape every route guard already reads (requireClerkAuth, requirePermission,
// requireUserSession, getUserOrgId, ...). It never answers a request itself:
// without a live session the request goes on with no principal and the
// guards answer 401 (503 when the identity provider could not confirm it).

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { OidcConfig } from '../services/auth/authConfig.js';
import { csrfTokenFor, findSession } from '../services/auth/sessions.js';
import { getAuthUser } from '../services/auth/authUsers.js';
import { ensureValidated } from '../services/auth/revalidation.js';
import type { Validation } from '../services/auth/revalidation.js';
import type { AppRole } from '../types/roles.js';
import { EXEMPT_GET_PATHS, pathOf } from './csrf.middleware.js';

/** What the session routes and the CSRF guard read from `res.locals.oidcSession`. */
export interface OidcRequestSession {
  cookieValue: string;
  csrfToken: string;
  expiresAt: string;
  user: { id: string; name: string; email: string };
  role: AppRole;
}

/**
 * What sign-out reads from `res.locals.oidcUnverified`: a live session whose
 * user the provider could not be asked about past the grace period. It is no
 * principal; the CSRF guard and POST /logout use it so the session can still
 * be ended, and only from the console.
 */
export interface OidcUnverifiedSession {
  cookieValue: string;
  csrfToken: string;
  /** The session's user: the UI rate limiter counts this request against them, not the address. */
  userId: string;
}

// GET requests on which the session is not checked: the sign-in routes the
// CSRF guard exempts (one list, so the two cannot drift) and the mode the
// frontend reads at start. None acts for a user; checking there would stall
// the console's start while the provider is slow, and a callback carrying an
// old cookie would exchange (and could end) the session it is about to
// replace. The callback reads the cookie itself.
const UNCHECKED_GET_PATHS: ReadonlySet<string> = new Set([...EXEMPT_GET_PATHS, '/api/auth/config']);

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
 * carries a live OIDC session of an active user whose issuer is OIDC_ISSUER,
 * once ensureValidated says the provider still vouches for that user. The
 * role, name and email come from the user's row as that check leaves it.
 * When the provider could not be asked past the grace period, or the check
 * threw, the request has no principal and `res.locals.authUnavailable` (the
 * guards answer 503) plus `res.locals.oidcUnverified` (so sign-out still
 * works). A GET of a public sign-in route (UNCHECKED_GET_PATHS) is not
 * checked and gets neither a principal nor a flag. Mounted first in
 * the chain, so a cookie session wins over a bearer sent in the same request
 * and the CSRF guard applies to it. Always ends in next(), never next(err).
 */
export function oidcSessionAuth(config: OidcConfig): RequestHandler {
  const cookieName = sessionCookieName(config);
  const life = { idleMinutes: config.sessionIdleMinutes, maxHours: config.sessionMaxHours };

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const cookieValue = readCookie(req.headers.cookie, cookieName);
    if (cookieValue === undefined || (req.method === 'GET' && UNCHECKED_GET_PATHS.has(pathOf(req)))) {
      next();
      return;
    }

    let current: OidcRequestSession | null = null;
    let unverified: OidcUnverifiedSession | null = null;
    let live: { expiresAt: string; userId: string } | null = null;
    try {
      const session = findSession(cookieValue, life);
      const user = session ? getAuthUser(session.userId) : null;
      // An OIDC session of an active user of the configured issuer: a session
      // made under another OIDC_ISSUER ends when the setting changes.
      if (session && session.kind === 'oidc' && user && user.active && user.issuer === config.issuer) {
        live = { expiresAt: session.expiresAt, userId: user.id };
      }
    } catch (err) {
      // Fail closed: no principal, and the guards answer 401.
      console.error(`[sessions] Could not read the session; the request goes on signed out: ${describeError(err, cookieValue)}`);
    }

    if (live) {
      // No cache here: ensureValidated's own fast path is one row read.
      let v: Validation | null = null;
      try {
        v = await ensureValidated(live.userId);
      } catch (err) {
        // The session is live but the check could not be made (a failed
        // write, a busy database): no principal, and the request is answered
        // as for a provider that could not be asked (503), never as signed
        // out (401), which would send the console into a new sign-in.
        console.error(`[sessions] Could not check the session; the request goes on unconfirmed: ${describeError(err, cookieValue)}`);
      }
      if (v === null || (!v.ok && v.reason === 'unavailable')) {
        unverified = { cookieValue, csrfToken: csrfTokenFor(cookieValue), userId: live.userId };
      } else if (v.ok) {
        current = {
          cookieValue,
          csrfToken: csrfTokenFor(cookieValue),
          expiresAt: live.expiresAt,
          user: { id: v.user.id, name: v.user.name, email: v.user.email },
          role: v.user.role,
        };
      }
      // unknown, inactive, expired: no principal, and the session row is
      // left as it is (the check has already ended a deactivated user's sessions).
    }

    // A request answered 503 here has still counted as activity for the
    // session's idle limit (findSession recorded it), on purpose: the session
    // resumes when the provider answers.
    if (unverified) {
      res.locals.authUnavailable = true;
      res.locals.oidcUnverified = unverified;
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
