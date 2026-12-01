/**
 * Subset of an auth object that ProjectAchilles middleware reads from
 * `req.auth`. Clerk's `req.auth()` returns this shape, and the synthetic auth
 * attached by `acceptCliAuth` and `acceptApiKey` follows it too.
 */
export interface AuthLike {
  userId?: string;
  orgId?: string;
  sessionClaims?: unknown;
  /** Clerk's token kind: 'session_token', 'api_key', 'oauth_token', 'm2m_token'. */
  tokenType?: string;
  apiKeyPermissions?: ReadonlySet<string>;
}
