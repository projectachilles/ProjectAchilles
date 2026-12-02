import type { Request, Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { isAgentDevicePath } from './agentDevicePath.js';
import { safeClerkAuth } from './clerkAuthHelpers.js';
import type { OidcUnverifiedSession } from './oidcSession.middleware.js';
import type { CliUnverified } from './cliAuth.middleware.js';

/**
 * Shared keyGenerators for the inbound rate limiters.
 *
 * The guiding principle: throttle the *real principal*, not the IP. In a
 * corporate customer, dozens-to-hundreds of agents and every SOC analyst sit
 * behind one NAT egress IP, so a pure-IP key silently becomes a per-customer
 * bucket — legitimate fleets and dashboards collide with each other and trip
 * the limiter. Keying on the agent id / Clerk user id restores per-principal
 * budgets while keeping IP normalization as the abuse-resistant fallback.
 *
 * `ipKeyGenerator` masks IPv6 to its /56 block (express-rate-limit default) so
 * an attacker can't mint fresh buckets by rotating the low bits of an
 * allocated block. IPv4 passes through unchanged. See PR #285.
 */

function normalizedIp(req: Request): string {
  return req.ip ? ipKeyGenerator(req.ip) : 'unknown';
}

/**
 * The normalized address alone, for limiters that guard requests made before
 * anyone is signed in (the OIDC sign-in routes).
 */
export function ipLimiterKey(req: Request): string {
  return normalizedIp(req);
}

function firstHeader(value: unknown): string | undefined {
  if (Array.isArray(value)) return value[0] as string | undefined;
  return value as string | undefined;
}

/**
 * Device-endpoint key: `<normalized-ip>:<agent-id>`. The composite means each
 * enrolled agent gets its own budget even when many share a NAT IP, while an
 * unauthenticated probe (no X-Agent-ID) still can't escape its IP bucket.
 */
export function agentDeviceKey(req: Request): string {
  const agentId = firstHeader(req.headers['x-agent-id']) || 'none';
  return `${normalizedIp(req)}:${agentId}`;
}

/**
 * Failed agent-auth key: the normalized IP alone. Deliberately ignores the
 * client-chosen X-Agent-ID, which an attacker rotates to escape
 * agentDeviceKey. Only unknown-agent authentication failures are recorded
 * under it (see middleware/agentFailedAuthLimiter.ts), so a NAT'd fleet of
 * healthy agents never fills it.
 */
export function agentFailedAuthKey(req: Request): string {
  return `ip:${normalizedIp(req)}`;
}

/**
 * Global UI key: the Clerk user id when authenticated, else the normalized IP.
 * Analysts behind a shared corporate IP each get their own dashboard budget
 * instead of collectively draining one per-IP bucket on heavy polling.
 *
 * OIDC mode: a live session the provider could not confirm has no principal,
 * but the session middleware names its user on `res.locals.oidcUnverified`;
 * it is keyed on that user, so an office's tabs retrying while the provider
 * is down do not use up the address's bucket for colleagues signing in. The
 * response is the second argument express-rate-limit passes to a key
 * generator; it is optional for callers that have none. A CLI token whose
 * user could not be confirmed is keyed the same way, from
 * `res.locals.cliUnverified` (set by the CLI token check), after the session.
 */
export function uiLimiterKey(req: Request, res?: Response): string {
  const userId = safeClerkAuth(req)?.userId;
  if (userId) return `user:${userId}`;
  const unverified = res?.locals?.oidcUnverified as Partial<OidcUnverifiedSession> | undefined;
  if (typeof unverified?.userId === 'string' && unverified.userId !== '') return `user:${unverified.userId}`;
  const cli = res?.locals?.cliUnverified as Partial<CliUnverified> | undefined;
  if (typeof cli?.userId === 'string' && cli.userId !== '') return `user:${cli.userId}`;
  return `ip:${normalizedIp(req)}`;
}

/**
 * Skip predicate for the global UI limiter (`apiLimiter` in server.ts): agent
 * device endpoints have their own dedicated limiters.
 */
export function uiLimiterSkip(req: Request): boolean {
  return isAgentDevicePath(req.originalUrl);
}
