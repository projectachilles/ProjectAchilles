import type { Request } from 'express';
import { getDb } from '../services/agent/database.js';
import { agentFailedAuthKey } from './rateLimitKeys.js';

/**
 * Per-address bound on agent authentication failures by UNKNOWN agent ids.
 *
 * agentDeviceLimiter is keyed on the client-chosen X-Agent-ID, so a request
 * with a fresh id each time escapes it, and each costs requireAgentAuth one
 * cost-12 bcrypt compare. The stateful backend counts these in memory; here
 * requests are spread over function instances, so the count is in the database.
 *
 * Only unknown ids are counted or refused: agents behind the same address, which
 * are known, never pay for the count and are never turned away by it.
 */
export const AGENT_FAILED_AUTH_WINDOW_MS = 60_000;
export const AGENT_FAILED_AUTH_MAX = 60;

/**
 * Count one failure for the request's address (fixed window) and answer whether
 * it is over the limit. One atomic statement, called BEFORE the compare, so
 * parallel requests, on other instances too, can't run more compares than the limit.
 */
export async function unknownAgentOverLimit(req: Request, now = Date.now()): Promise<boolean> {
  const db = await getDb();
  const key = agentFailedAuthKey(req);
  const expired = now - AGENT_FAILED_AUTH_WINDOW_MS;
  const row = await db.get(
    `INSERT INTO agent_auth_failures (client_key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(client_key) DO UPDATE SET
       count = CASE WHEN window_start <= ? THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END
     RETURNING count`,
    [key, now, expired, expired],
  );
  const count = Number(row?.count ?? 0);
  // A new window is the moment to drop those of addresses that went away.
  if (count === 1) await db.run('DELETE FROM agent_auth_failures WHERE window_start <= ?', [expired]);
  return count > AGENT_FAILED_AUTH_MAX;
}
