/**
 * Ending a user's CLI sessions.
 *
 * A CLI session is a 1-hour access token (a JWT the backend signs, checked
 * without a database read) plus a refresh token stored in `cli_refresh_tokens`,
 * which the CLI swaps for a new pair until the sign-in ends 7 days after it
 * was approved.
 * Neither is known to Clerk, so removing or demoting a user there does not
 * touch them. Revoking therefore does three things:
 *
 *   - deletes the user's refresh tokens, so the session can't be extended;
 *   - deletes the device codes the user approved, so a sign-in in progress
 *     can't complete;
 *   - records when it happened, so access tokens issued before that moment are
 *     refused for the rest of their hour (`isCliTokenRevoked`).
 */

import { getDatabase } from './agent/database.js';

/** End every CLI session of this user. Safe to call when they have none. */
export function revokeCliSessions(userId: string): void {
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('DELETE FROM cli_refresh_tokens WHERE user_id = ?').run(userId);
    // A device code the user approved but the CLI hasn't collected yet would
    // otherwise be exchanged for a token issued after the revocation.
    db.prepare('DELETE FROM cli_auth_codes WHERE user_id = ?').run(userId);
    db.prepare(`
      INSERT INTO cli_session_revocations (user_id, revoked_at) VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET revoked_at = excluded.revoked_at
    `).run(userId, new Date().toISOString());
  })();
}

/**
 * Remove the CLI rows nobody can use any more; returns how many were removed.
 * Run once an hour (server.ts) beside the same DELETEs at start-up
 * (database.ts). The columns hold JS ISO strings, so they are compared with
 * ISO strings, never with datetime('now').
 *
 * - device codes one hour past their expiry (a poll of one inside that hour
 *   still gets its "expired" answer);
 * - refresh tokens past their expiry, which is the end of their sign-in;
 * - revocations older than a day: one only matters while an access token
 *   issued before it is still valid, and access tokens live one hour. The
 *   refresh tokens of a revoked user are deleted by the revocation itself, so
 *   a 7-day sign-in does not need the record any longer.
 */
export function deleteExpiredCliRows(now: Date = new Date()): number {
  const db = getDatabase();
  const nowMs = now.getTime();
  return db.transaction(() =>
    db.prepare('DELETE FROM cli_auth_codes WHERE expires_at < ?')
      .run(new Date(nowMs - 60 * 60 * 1000).toISOString()).changes
    + db.prepare('DELETE FROM cli_refresh_tokens WHERE expires_at < ?')
      .run(new Date(nowMs).toISOString()).changes
    + db.prepare('DELETE FROM cli_session_revocations WHERE revoked_at < ?')
      .run(new Date(nowMs - 24 * 60 * 60 * 1000).toISOString()).changes,
  )();
}

/**
 * True when a CLI access token with this `iat` (seconds) was issued at or
 * before the user's last revocation. `iat` has one-second resolution, so a
 * token issued in the same second as the revocation counts as revoked.
 */
export function isCliTokenRevoked(userId: string, issuedAtSeconds: number): boolean {
  const row = getDatabase()
    .prepare('SELECT revoked_at FROM cli_session_revocations WHERE user_id = ?')
    .get(userId) as { revoked_at: string } | undefined;
  if (!row) return false;
  const revokedAt = Date.parse(row.revoked_at);
  // An unreadable timestamp must not let the token through.
  if (Number.isNaN(revokedAt)) return true;
  return issuedAtSeconds * 1000 <= revokedAt;
}
