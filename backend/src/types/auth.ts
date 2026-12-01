/**
 * Subset of an auth object that ProjectAchilles middleware reads from
 * `req.auth`. Clerk's `req.auth()` returns this shape, and the synthetic auth
 * attached by `acceptCliAuth`, `acceptApiKey` and the OIDC session middleware
 * follows it too.
 *
 * Under Clerk `req.auth` is a function that returns this object (and can
 * throw on a malformed token), so middleware reads it through
 * `safeClerkAuth(req)`. The synthetic principals are callable as well, with
 * the same fields also set on the function.
 */
export interface AuthLike {
  userId?: string;
  orgId?: string;
  sessionClaims?: unknown;
  /** Clerk's token kind: 'session_token', 'api_key', 'oauth_token', 'm2m_token'. */
  tokenType?: string;
  apiKeyPermissions?: ReadonlySet<string>;
  /**
   * A signed-in user's browser session in OIDC mode. Only the OIDC session
   * middleware sets it, from a valid session cookie; no bearer credential
   * carries it.
   */
  session?: true;
}
