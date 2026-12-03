// OIDC mode: protection against other sites triggering requests that the
// browser authenticates on its own with the session cookie. A bearer token
// (CLI, API key) has to be attached by a script on purpose, so the guard acts
// only on a request whose principal is a cookie session.

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { OidcConfig } from '../services/auth/authConfig.js';
import { csrfTokenMatches } from '../services/auth/sessions.js';
import type { OidcRequestSession, OidcUnverifiedSession } from './oidcSession.middleware.js';

// The provider sends the browser back to the callback with a cross-site
// navigation, and a sign-in link may be followed from anywhere. Both are
// protected by the sign-in transaction instead (state and PKCE, bound to the
// transaction cookie). A break-glass link is followed from a note or a mail;
// its GET only shows a page and spends nothing. GET only, compared in
// canonical form (canonicalPath): every spelling Express routes to these
// handlers is exempt, and so are a few it does not route
// (`/api//auth/break-glass`, `/api/auth/break-glass//`,
// `//api/auth/break-glass`), which reach no handler (404). The POST's Origin
// and Sec-Fetch-Site checks still apply to those. The session middleware does
// not check the session on these either.
export const EXEMPT_GET_PATHS: ReadonlySet<string> = new Set([
  '/api/auth/oidc/login', '/api/auth/oidc/callback', '/api/auth/break-glass',
]);
// POSTs that skip only the CSRF token check: the break-glass page's button,
// sent by a person who may hold no session (or one whose token the page does
// not have). The Origin and Sec-Fetch-Site checks apply to them whether or not
// a session is carried, and the Origin must be present. The session
// middleware does not check a carried session on these either.
export const TOKEN_EXEMPT_POST_PATHS: ReadonlySet<string> = new Set(['/api/auth/break-glass']);
// Absent is allowed too: older browsers do not send the header.
const ALLOWED_FETCH_SITES: ReadonlySet<string> = new Set(['same-origin', 'none']);
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

// The two refusals, each with a fixed code the frontend can tell apart.
const CROSS_SITE = { error: 'Cross-site request refused', code: 'cross_site' } as const;
const BAD_TOKEN = { error: 'Missing or invalid CSRF token', code: 'csrf_token' } as const;
type Refusal = typeof CROSS_SITE | typeof BAD_TOKEN;

/** The request's path as sent: the original URL less its query. */
export function pathOf(req: Request): string {
  const url = req.originalUrl;
  const q = url.indexOf('?');
  return q < 0 ? url : url.slice(0, q);
}

/**
 * A path in the one form the sign-in paths are compared in, whatever form
 * Express routed: a leading `scheme://host` dropped (a request line may name
 * the whole URL), repeated slashes collapsed, one trailing slash dropped, lower
 * case. The exempt and unchecked lists and the request log's redaction all
 * match through it, so no spelling escapes one of them.
 */
export function canonicalPath(path: string): string {
  const collapsed = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/\/{2,}/g, '/').toLowerCase();
  return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
}

/** The request's path in canonical form (canonicalPath of pathOf). */
export function canonicalPathOf(req: Request): string {
  return canonicalPath(pathOf(req));
}

/**
 * Refuses a cookie-session request that another site may have triggered, in
 * this order: an Origin that is not exactly the console's (the literal
 * `null` included), a Sec-Fetch-Site other than same-origin or none, and a
 * method other than GET, HEAD or OPTIONS without the session's X-CSRF-Token.
 * A POST of TOKEN_EXEMPT_POST_PATHS gets the first two checks with or without
 * a session, needs an Origin, and needs no token.
 * A header sent twice never matches. Mounted right after the session
 * middleware, which sets `res.locals.oidcSession` only for a live session, and
 * `res.locals.oidcUnverified` for a live session the provider could not be
 * asked about: that one is no principal, but it can still be signed out, so
 * the same checks apply to it.
 */
export function csrfGuard(config: OidcConfig): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const session = (res.locals.oidcSession ?? res.locals.oidcUnverified) as
      OidcRequestSession | OidcUnverifiedSession | undefined;
    const path = pathOf(req);
    const canonical = canonicalPath(path);
    const tokenExempt = req.method === 'POST' && TOKEN_EXEMPT_POST_PATHS.has(canonical);
    if (!session && !tokenExempt) {
      next();
      return;
    }

    if (req.method === 'GET' && EXEMPT_GET_PATHS.has(canonical)) {
      next();
      return;
    }

    const refuse = (refusal: Refusal, reason: string): void => {
      // Method, path and a fixed reason only: never the token, the cookie or the query string.
      console.warn(`[csrf] Refused ${req.method} ${path}: ${reason}`);
      res.status(403).json({ success: false, error: refusal.error, code: refusal.code });
    };

    const origin = req.headers.origin;
    if ((origin !== undefined || tokenExempt) && origin !== config.publicUrl) {
      refuse(CROSS_SITE, 'Origin is not the console address');
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && (typeof fetchSite !== 'string' || !ALLOWED_FETCH_SITES.has(fetchSite))) {
      refuse(CROSS_SITE, 'Sec-Fetch-Site is not same-origin');
      return;
    }

    if (!SAFE_METHODS.has(req.method) && !tokenExempt && session) {
      // The cookie value is the one the session middleware accepted, so its shape is already checked.
      if (!csrfTokenMatches(session.cookieValue, req.headers['x-csrf-token'])) {
        refuse(BAD_TOKEN, 'missing or wrong CSRF token');
        return;
      }
    }

    next();
  };
}
