// People who have signed in through the identity provider. The row is keyed
// by (issuer, subject), the only identifier the provider promises is stable:
// never by email, never across issuers.

import crypto from 'crypto';
import { getDatabase } from '../agent/database.js';
import { parseAppRole, type AppRole } from '../../types/roles.js';
import type { VerifiedIdentity } from './oidcClient.js';

export interface AuthUser {
  id: string;
  issuer: string;
  subject: string;
  name: string;
  email: string;
  role: AppRole;
  active: boolean;
  validatedAt: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

interface AuthUserRow {
  id: string;
  issuer: string;
  subject: string;
  name: string;
  email: string;
  role: string;
  active: number;
  validated_at: string;
  first_seen_at: string;
  last_seen_at: string;
}

// Name and email come from a token and are shown in the UI.
const MAX_TEXT = 320;
function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, MAX_TEXT) : '';
}

// A row whose role is not one of the four is no user.
function toAuthUser(row: AuthUserRow): AuthUser | null {
  const role = parseAppRole(row.role);
  if (!role) return null;
  return {
    id: row.id,
    issuer: row.issuer,
    subject: row.subject,
    name: row.name,
    email: row.email,
    role,
    active: row.active === 1,
    validatedAt: row.validated_at,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

const COLUMNS = 'id, issuer, subject, name, email, role, active, validated_at, first_seen_at, last_seen_at';

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

/**
 * Records a sign-in: creates the user or updates the existing one with the
 * name, email and role the provider gave this time, and makes them active.
 * One statement, so two sign-ins at the same moment cannot make two rows.
 * Throws on an empty issuer or subject: such a key would name no one.
 */
export function upsertSignedInUser(
  who: Pick<VerifiedIdentity, 'issuer' | 'subject' | 'name' | 'email' | 'oid' | 'tid'>,
  role: AppRole,
  now: Date = new Date(),
): AuthUser {
  if (isBlank(who.issuer) || isBlank(who.subject)) {
    throw new Error('A signed-in user needs an issuer and a subject');
  }
  const db = getDatabase();
  const at = now.toISOString();
  const row = db.prepare(`
    INSERT INTO auth_users (id, issuer, subject, name, email, oid, tid, role, active, validated_at, first_seen_at, last_seen_at)
    VALUES (@id, @issuer, @subject, @name, @email, @oid, @tid, @role, 1, @at, @at, @at)
    ON CONFLICT(issuer, subject) DO UPDATE SET
      name = excluded.name, email = excluded.email, oid = excluded.oid, tid = excluded.tid,
      role = excluded.role, active = 1, validated_at = excluded.validated_at, last_seen_at = excluded.last_seen_at
    RETURNING ${COLUMNS}
  `).get({
    id: 'ou_' + crypto.randomBytes(16).toString('base64url'),
    issuer: who.issuer,
    subject: who.subject,
    name: cleanText(who.name),
    email: cleanText(who.email),
    oid: who.oid ?? null,
    tid: who.tid ?? null,
    role,
    at,
  }) as AuthUserRow;
  const user = toAuthUser(row);
  if (!user) throw new Error('Signed-in user was stored with an invalid role');
  return user;
}

/**
 * Marks the user with this issuer and subject inactive and returns their id,
 * or null when there is no such user. One statement, so it can run inside a
 * caller's transaction; the caller ends the user's sessions.
 */
export function deactivateUserByIdentity(issuer: string, subject: string): string | null {
  const row = getDatabase()
    .prepare('UPDATE auth_users SET active = 0 WHERE issuer = ? AND subject = ? RETURNING id')
    .get(issuer, subject) as { id: string } | undefined;
  return row ? row.id : null;
}

export function getAuthUser(id: string): AuthUser | null {
  const row = getDatabase().prepare(`SELECT ${COLUMNS} FROM auth_users WHERE id = ?`).get(id) as AuthUserRow | undefined;
  return row ? toAuthUser(row) : null;
}

/** Every user with a valid role, in the order they first signed in. */
export function listAuthUsers(): AuthUser[] {
  const rows = getDatabase()
    .prepare(`SELECT ${COLUMNS} FROM auth_users ORDER BY first_seen_at, id`).all() as AuthUserRow[];
  return rows.flatMap((row) => toAuthUser(row) ?? []);
}
