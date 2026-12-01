import type { Request } from 'express';
import type { AuthLike } from '../types/auth.js';

/** Kept under its old name; the shape lives in `types/auth.ts`. */
export type ClerkAuthLike = AuthLike;

/**
 * Safely read `req.auth` from a Clerk-augmented Express request.
 *
 * `@clerk/express` v5 exposes `req.auth` as a callable that throws
 * synchronously on malformed JWTs — e.g. `Error: Unexpected end of data`
 * from base64 decode when the SPA briefly sends a stale or empty Bearer
 * mid-token-refresh. If that throw escapes any middleware, Express's
 * error handler returns a 500 to the client instead of the proper 401,
 * locking users out for the duration of the bad token.
 *
 * Use this helper anywhere middleware needs to peek at `req.auth` before
 * the per-route `requireAuth()` enforcement runs. Returns `undefined` when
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
 * True for a signed-in user's browser session: a Clerk session token, or an
 * OIDC session cookie (`session: true`, set only by the OIDC session
 * middleware). CLI tokens and API keys are never one.
 *
 * Only a user's browser session gets the Clerk claims fallback. @clerk/express
 * accepts every token type, and a user-owned Clerk API key or an OAuth access
 * token also carries userId user_… without session claims: those stay
 * roleless (read-only) rather than inherit the user's role. No tokenType = no
 * fallback.
 */
export const isUserSession = (auth: ClerkAuthLike) =>
  (auth.tokenType === 'session_token' && !!auth.userId?.startsWith('user_')) || auth.session === true;
