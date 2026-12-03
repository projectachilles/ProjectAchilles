import crypto from 'crypto';
import { getDatabase } from '../agent/database.js';
import { parseAppRole, type AppRole } from '../../types/roles.js';

export type SessionKind = 'oidc' | 'break_glass';
export interface SessionLifetimes { idleMinutes: number; maxHours: number; }
export interface SessionRecord {
  userId: string;
  role: AppRole;
  kind: SessionKind;
  createdAt: string;
  expiresAt: string;
}
export interface NewSession { cookieValue: string; csrfToken: string; expiresAt: string; }

const COOKIE_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const KINDS: readonly string[] = ['oidc', 'break_glass'];
// last_seen_at is written at most once a minute, so a busy page does not write
// on every request, and at least every half idle timeout, so a short timeout
// (one minute) does not end a session that is in use.
const MAX_TOUCH_INTERVAL_MS = 60_000;
// A failed touch leaves last_seen_at as it was, so every later request of the
// session tries again. While writes keep failing, one line a minute per
// process says so, instead of one per request.
const TOUCH_FAILURE_LOG_INTERVAL_MS = 60_000;
let lastTouchFailureLogMs: number | null = null;

function isCookieValue(value: unknown): value is string {
  return typeof value === 'string' && COOKIE_SHAPE.test(value);
}

// The name of an error, and its code when it has a string one. Never its message.
function errorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? `${name} ${code}` : name;
}

function hashCookie(cookieValue: string): string {
  return crypto.createHash('sha256').update(cookieValue).digest('hex');
}

/** Creates a session and returns the cookie value and CSRF token; the database keeps only the cookie's hash. */
export function createSession(
  input: { userId: string; role: AppRole; kind: SessionKind },
  life: SessionLifetimes,
  now: Date = new Date(),
): NewSession {
  const cookieValue = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + life.maxHours * 3_600_000).toISOString();
  const stamp = now.toISOString();
  getDatabase()
    .prepare(
      `INSERT INTO auth_sessions (id_hash, user_id, role, kind, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(hashCookie(cookieValue), input.userId, input.role, input.kind, stamp, stamp, expiresAt);
  return { cookieValue, csrfToken: csrfTokenFor(cookieValue), expiresAt };
}

interface SessionRow {
  user_id: string;
  role: string;
  kind: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

/**
 * Returns the live session for a cookie value, or null. A session lives while
 * now is before both its stored expiry and its creation plus the configured
 * absolute lifetime (so a lowered OIDC_SESSION_MAX_HOURS shortens existing
 * sessions), and before its last request plus the idle timeout. A stored time
 * that does not parse means no session. Touches last_seen_at once a minute,
 * or every half idle timeout when that is shorter; a failed touch is logged
 * (at most once a minute per process) and the session is still returned.
 */
export function findSession(
  cookieValue: string,
  life: SessionLifetimes,
  now: Date = new Date(),
): SessionRecord | null {
  if (!isCookieValue(cookieValue)) return null;
  const db = getDatabase();
  const idHash = hashCookie(cookieValue);
  const row = db
    .prepare(
      `SELECT user_id, role, kind, created_at, last_seen_at, expires_at
       FROM auth_sessions WHERE id_hash = ? AND revoked_at IS NULL`,
    )
    .get(idHash) as SessionRow | undefined;
  if (!row) return null;

  const nowMs = now.getTime();
  const createdMs = Date.parse(row.created_at);
  const expiresMs = Date.parse(row.expires_at);
  const lastSeenMs = Date.parse(row.last_seen_at);
  // NaN fails every comparison below, so an unreadable time is no session.
  if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs) || !Number.isFinite(lastSeenMs)) return null;
  const ends = Math.min(expiresMs, createdMs + life.maxHours * 3_600_000);
  if (!(nowMs < ends)) return null;
  const idleMs = life.idleMinutes * 60_000;
  if (!(nowMs < lastSeenMs + idleMs)) return null;
  // The table has no CHECK, so a value that is not a known one is refused here.
  const role = parseAppRole(row.role);
  if (!role || !KINDS.includes(row.kind)) return null;

  if (nowMs - lastSeenMs >= Math.min(MAX_TOUCH_INTERVAL_MS, idleMs / 2)) {
    try {
      db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id_hash = ?').run(now.toISOString(), idHash);
    } catch (err) {
      // Best effort: the session was found and is live. The error's name and
      // code only; the statement never holds the cookie value, only its hash.
      // A clock that went back also logs, rather than staying quiet until it catches up.
      if (lastTouchFailureLogMs === null || nowMs < lastTouchFailureLogMs
        || nowMs - lastTouchFailureLogMs >= TOUCH_FAILURE_LOG_INTERVAL_MS) {
        lastTouchFailureLogMs = nowMs;
        console.error(
          `[sessions] Could not record the session's last request (${errorKind(err)}); `
          + 'further failures in the next minute are not logged',
        );
      }
    }
  }
  return {
    userId: row.user_id,
    role,
    kind: row.kind as SessionKind,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** The CSRF token of a session: derived from the cookie value, so it is never stored. */
export function csrfTokenFor(cookieValue: string): string {
  return crypto.createHmac('sha256', cookieValue).update('achilles-csrf-v1').digest('base64url');
}

/** Whether a presented token is the session's. False, never a throw, for a value that is not a session cookie. */
export function csrfTokenMatches(cookieValue: string, presented: unknown): boolean {
  if (!isCookieValue(cookieValue) || typeof presented !== 'string') return false;
  const expected = Buffer.from(csrfTokenFor(cookieValue));
  const given = Buffer.from(presented);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * True while the session row for this cookie exists and is not revoked. A bare
 * read of the row (no lifetime check, no touch) for a caller that already
 * passed `findSession` and re-checks inside its own transaction.
 */
export function sessionRowIsLive(cookieValue: string): boolean {
  if (!isCookieValue(cookieValue)) return false;
  const row = getDatabase()
    .prepare('SELECT 1 AS live FROM auth_sessions WHERE id_hash = ? AND revoked_at IS NULL')
    .get(hashCookie(cookieValue));
  return row !== undefined;
}

export function revokeSession(cookieValue: string, now: Date = new Date()): void {
  if (!isCookieValue(cookieValue)) return;
  getDatabase()
    .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL')
    .run(now.toISOString(), hashCookie(cookieValue));
}

/** Revokes every live session of a user and returns how many it ended. */
export function revokeUserSessions(userId: string, now: Date = new Date()): number {
  return getDatabase()
    .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(now.toISOString(), userId).changes;
}

/**
 * Sets the role of every live session of a user, and returns how many it
 * changed. One statement, so it can run inside a caller's transaction.
 */
export function setUserSessionsRole(userId: string, role: AppRole): number {
  return getDatabase()
    .prepare('UPDATE auth_sessions SET role = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(role, userId).changes;
}

/** Deletes sessions whose absolute lifetime has passed. */
export function deleteExpiredSessions(now: Date = new Date()): number {
  return getDatabase()
    .prepare('DELETE FROM auth_sessions WHERE expires_at <= ?')
    .run(now.toISOString()).changes;
}
