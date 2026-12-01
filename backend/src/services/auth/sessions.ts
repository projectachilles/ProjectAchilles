import crypto from 'crypto';
import { getDatabase } from '../agent/database.js';
import type { AppRole } from '../../types/roles.js';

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
const ROLES: readonly string[] = ['admin', 'operator', 'analyst', 'explorer'];
const KINDS: readonly string[] = ['oidc', 'break_glass'];
// last_seen_at is written at most this often, so a busy page does not write on every request.
const TOUCH_INTERVAL_MS = 60_000;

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

/** Returns the live session for a cookie value, or null. Touches last_seen_at at most once a minute. */
export function findSession(
  cookieValue: string,
  life: SessionLifetimes,
  now: Date = new Date(),
): SessionRecord | null {
  if (typeof cookieValue !== 'string' || !COOKIE_SHAPE.test(cookieValue)) return null;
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
  const nowIso = now.toISOString();
  if (!(nowIso < row.expires_at)) return null;
  const idleEnds = new Date(new Date(row.last_seen_at).getTime() + life.idleMinutes * 60_000).getTime();
  if (!(nowMs < idleEnds)) return null;
  // The table has no CHECK, so a value that is not a known one is refused here.
  if (!ROLES.includes(row.role) || !KINDS.includes(row.kind)) return null;

  if (nowMs - new Date(row.last_seen_at).getTime() >= TOUCH_INTERVAL_MS) {
    db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id_hash = ?').run(nowIso, idHash);
  }
  return {
    userId: row.user_id,
    role: row.role as AppRole,
    kind: row.kind as SessionKind,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** The CSRF token of a session: derived from the cookie value, so it is never stored. */
export function csrfTokenFor(cookieValue: string): string {
  return crypto.createHmac('sha256', cookieValue).update('achilles-csrf-v1').digest('base64url');
}

export function csrfTokenMatches(cookieValue: string, presented: unknown): boolean {
  if (typeof presented !== 'string') return false;
  const expected = Buffer.from(csrfTokenFor(cookieValue));
  const given = Buffer.from(presented);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export function revokeSession(cookieValue: string, now: Date = new Date()): void {
  if (typeof cookieValue !== 'string' || !COOKIE_SHAPE.test(cookieValue)) return;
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

/** Deletes sessions whose absolute lifetime has passed. */
export function deleteExpiredSessions(now: Date = new Date()): number {
  return getDatabase()
    .prepare('DELETE FROM auth_sessions WHERE expires_at <= ?')
    .run(now.toISOString()).changes;
}
