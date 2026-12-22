import type { Request } from 'express';

/**
 * Subset of the Clerk auth object that ProjectAchilles middleware reads.
 * `@clerk/express` returns this from `req.auth()`; `clerkAuth` also puts the
 * fields on the function (`setRequestAuth`). Synthetic auth attached by `acceptCliAuth` and
 * `acceptApiKey` follows the same shape.
 */
export interface ClerkAuthLike {
  userId?: string;
  orgId?: string;
  sessionClaims?: unknown;
  /** Clerk's token kind: 'session_token', 'api_key', 'oauth_token', 'm2m_token'. */
  tokenType?: string;
  apiKeyPermissions?: ReadonlySet<string>;
}

/**
 * Safely read `req.auth` from a Clerk-augmented Express request.
 *
 * `@clerk/express` exposes `req.auth` as a callable that can throw
 * synchronously on malformed JWTs — e.g. `Error: Unexpected end of data`
 * from base64 decode when the SPA briefly sends a stale or empty Bearer
 * mid-token-refresh. If that throw escapes any middleware, Express's
 * error handler returns a 500 to the client instead of the proper 401,
 * locking users out for the duration of the bad token.
 *
 * Use this helper anywhere middleware needs to peek at `req.auth` before
 * the per-route `requireClerkAuth()` enforcement runs. Returns `undefined` when
 * no auth is present OR when Clerk's parse threw — callers treat both as
 * "unauthenticated" and let the downstream auth chain produce a clean 401.
 *
 * Invokes `req.auth()` as a *method* of `req` so `this` is preserved for
 * SDK implementations that rely on it.
 */
export function safeClerkAuth(req: Request): ClerkAuthLike | undefined {
  try {
    const r = req as unknown as { auth?: unknown };
    const raw = r.auth;
    if (typeof raw === 'function') {
      return (r as { auth: () => ClerkAuthLike | undefined }).auth();
    }
    return raw as ClerkAuthLike | undefined;
  } catch {
    return undefined;
  }
}

/**
 * Set the request's principal: callable, with the same fields on the function.
 * The guards and routes read fields (`req.auth.orgId`), and Clerk's own
 * `req.auth` has none since @clerk/express 2: left as it is, every caller would
 * look like one with no organization and no role, and requireOrgAccess lets a
 * caller with no organization through.
 */
export function setRequestAuth(req: Request, auth: ClerkAuthLike): void {
  const authFn = () => auth;
  // defineProperty, not assignment: a function's own name/length are read-only.
  for (const [k, v] of Object.entries(auth)) {
    Object.defineProperty(authFn, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  (req as unknown as Record<string, unknown>).auth = authFn;
}
