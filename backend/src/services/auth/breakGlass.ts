import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { getDatabase } from '../agent/database.js';

export const BREAK_GLASS_USER_ID = 'break-glass';
export const BREAK_GLASS_LABEL = 'Break-glass (host)';
export const BREAK_GLASS_TOKEN_MINUTES = 10;
export const BREAK_GLASS_SESSION_MINUTES = 60;

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** True for a value shaped like a token this module makes: 43 base64url characters. */
export function isBreakGlassTokenShape(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_SHAPE.test(value);
}
const KEEP_AFTER_EXPIRY_MS = 24 * 3_600_000;

/** The table does not exist yet: the console has not started on this database. */
export class BreakGlassNotReadyError extends Error {
  constructor() {
    super('The break-glass table does not exist yet');
    this.name = 'BreakGlassNotReadyError';
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Makes a one-time token; the database keeps only its hash. */
export function createBreakGlassToken(
  db: Database.Database,
  now: Date = new Date(),
): { token: string; expiresAt: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + BREAK_GLASS_TOKEN_MINUTES * 60_000).toISOString();
  try {
    db.prepare(
      'INSERT INTO auth_break_glass_tokens (token_hash, created_at, expires_at) VALUES (?, ?, ?)',
    ).run(hashToken(token), now.toISOString(), expiresAt);
  } catch (err) {
    if (err instanceof Error && /no such table/i.test(err.message)) throw new BreakGlassNotReadyError();
    throw err;
  }
  return { token, expiresAt };
}

/** Uses a token once. One conditional UPDATE decides; the SELECT only names the reason it failed. */
export function redeemBreakGlassToken(
  token: string,
  now: Date = new Date(),
): { ok: true; createdAt: string } | { ok: false; reason: 'unknown' | 'expired' | 'used' } {
  if (!isBreakGlassTokenShape(token)) return { ok: false, reason: 'unknown' };
  const db = getDatabase();
  const hash = hashToken(token);
  const stamp = now.toISOString();
  const changed = db
    .prepare(
      `UPDATE auth_break_glass_tokens SET used_at = ?
       WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
    )
    .run(stamp, hash, stamp).changes;
  const row = db
    .prepare('SELECT created_at, expires_at, used_at FROM auth_break_glass_tokens WHERE token_hash = ?')
    .get(hash) as { created_at: string; expires_at: string; used_at: string | null } | undefined;
  if (changed === 1 && row) return { ok: true, createdAt: row.created_at };
  if (!row) return { ok: false, reason: 'unknown' };
  if (row.used_at !== null) return { ok: false, reason: 'used' };
  return { ok: false, reason: 'expired' };
}

/**
 * Runs `fn` in one write transaction (BEGIN IMMEDIATE) on the console's
 * database. The POST route redeems the token and creates the session inside
 * it, so `--end` (endBreakGlassSessions, which takes the same write lock from
 * its own connection) runs either before (the link is cancelled, nothing
 * opens) or after (the session exists and is ended). As two separate writes,
 * `--end` could run between them, find neither an open session nor an unused
 * link, report success, and the session opened after it. A throw rolls both
 * back, so a session that could not be made leaves the token unspent.
 */
export function inBreakGlassWriteLock<T>(fn: () => T): T {
  return getDatabase().transaction(fn).immediate();
}

/** Deletes tokens that expired more than a day ago; returns how many. */
export function deleteExpiredBreakGlassTokens(now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - KEEP_AFTER_EXPIRY_MS).toISOString();
  return getDatabase()
    .prepare('DELETE FROM auth_break_glass_tokens WHERE expires_at < ?')
    .run(cutoff).changes;
}

/**
 * Ends every open break-glass session and cancels every link that can still
 * be opened (marked used), in one transaction. Run by the server's script
 * (`breakGlass.js --end`) on a database it opened itself. An open tab of an
 * ended session gets 401 on its next request (findSession reads revoked_at).
 */
export function endBreakGlassSessions(
  db: Database.Database,
  now: Date = new Date(),
): { ended: number; linksCancelled: number } {
  const stamp = now.toISOString();
  try {
    return db.transaction(() => {
      const ended = db
        .prepare("UPDATE auth_sessions SET revoked_at = ? WHERE kind = 'break_glass' AND revoked_at IS NULL")
        .run(stamp).changes;
      const linksCancelled = db
        .prepare('UPDATE auth_break_glass_tokens SET used_at = ? WHERE used_at IS NULL AND expires_at > ?')
        .run(stamp, stamp).changes;
      return { ended, linksCancelled };
    }).immediate();
  } catch (err) {
    if (err instanceof Error && /no such table/i.test(err.message)) throw new BreakGlassNotReadyError();
    throw err;
  }
}
