// People who have signed in through the identity provider. The row is keyed
// by (issuer, subject), the only identifier the provider promises is stable:
// never by email, never across issuers.

import crypto from 'crypto';
import { getDatabase } from '../agent/database.js';
import { parseAppRole, type AppRole } from '../../types/roles.js';
import type { VerifiedIdentity } from './oidcClient.js';
import { seal, unseal } from './sealed.js';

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
  /** A refresh token is stored for this user. The token itself is read only by readRefreshToken. */
  hasRefreshToken: boolean;
  refreshClaimAt: string | null;
  refreshFailedAt: string | null;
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
  has_refresh_token: number;
  refresh_claim_at: string | null;
  refresh_failed_at: string | null;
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
    hasRefreshToken: row.has_refresh_token === 1,
    refreshClaimAt: row.refresh_claim_at,
    refreshFailedAt: row.refresh_failed_at,
  };
}

// The general read. It says whether a refresh token is stored, never what it
// is: only readRefreshToken selects refresh_token_enc.
const COLUMNS = 'id, issuer, subject, name, email, role, active, validated_at, first_seen_at, last_seen_at, '
  + 'refresh_token_enc IS NOT NULL AS has_refresh_token, refresh_claim_at, refresh_failed_at';

/**
 * The longest refresh token stored, in UTF-8 bytes. A longer one is not kept,
 * as if none was issued. At this size the sealed value stays within what
 * unseal() accepts.
 */
export const REFRESH_TOKEN_MAX_BYTES = 6000;

// Each user's token is sealed under a purpose of its own, so a value copied
// to another user's row does not open there.
const refreshPurpose = (userId: string) => `oidc-refresh-v1:${userId}`;

// Lines logged once per process.
let loggedTooLong = false;
let loggedUnopened = false;

/** Lets a test see the once-per-process lines again. */
export function resetRefreshTokenNoticesForTests(): void {
  loggedTooLong = false;
  loggedUnopened = false;
}

// The column's value for this sign-in: the sealed token, or null when there is
// none to keep (absent, empty, or too long).
function sealedRefreshToken(userId: string, token: string | null): string | null {
  if (token === null || token === '') return null;
  if (Buffer.byteLength(token, 'utf8') > REFRESH_TOKEN_MAX_BYTES) {
    if (!loggedTooLong) {
      loggedTooLong = true;
      console.warn(`[auth] A refresh token longer than ${REFRESH_TOKEN_MAX_BYTES} bytes was not stored: that user is checked only when they sign in`);
    }
    return null;
  }
  return seal(refreshPurpose(userId), token);
}

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

/**
 * Records a sign-in: creates the user or updates the existing one with the
 * name, email and role the provider gave this time, and makes them active.
 * One statement makes or finds the row, so two sign-ins at the same moment
 * cannot make two rows.
 *
 * The refresh token is stored sealed for the row's id, which is known only
 * once that statement has run (an existing row keeps its id), so a second
 * statement writes it; both run in one transaction (a savepoint inside the
 * caller's). A sign-in always writes the column: no token clears an older one,
 * whose grant is no longer the current one. It also clears the refresh claim
 * and the last failure: a sign-in is a fresh answer from the provider.
 * Throws on an empty issuer or subject: such a key would name no one.
 */
export function upsertSignedInUser(
  who: Pick<VerifiedIdentity, 'issuer' | 'subject' | 'name' | 'email' | 'oid' | 'tid'>,
  role: AppRole,
  now: Date = new Date(),
  refreshToken: string | null = null,
): AuthUser {
  if (isBlank(who.issuer) || isBlank(who.subject)) {
    throw new Error('A signed-in user needs an issuer and a subject');
  }
  const db = getDatabase();
  const at = now.toISOString();
  return db.transaction(() => {
    const row = db.prepare(`
      INSERT INTO auth_users (id, issuer, subject, name, email, oid, tid, role, active, validated_at, first_seen_at, last_seen_at)
      VALUES (@id, @issuer, @subject, @name, @email, @oid, @tid, @role, 1, @at, @at, @at)
      ON CONFLICT(issuer, subject) DO UPDATE SET
        name = excluded.name, email = excluded.email, oid = excluded.oid, tid = excluded.tid,
        role = excluded.role, active = 1, validated_at = excluded.validated_at, last_seen_at = excluded.last_seen_at,
        refresh_claim_at = NULL, refresh_failed_at = NULL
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
    const sealed = sealedRefreshToken(user.id, refreshToken);
    db.prepare('UPDATE auth_users SET refresh_token_enc = ? WHERE id = ?').run(sealed, user.id);
    return { ...user, hasRefreshToken: sealed !== null };
  })();
}

/**
 * The user's refresh token, unsealed, or null when none is stored. A stored
 * value that does not open (sealed for another user, a changed
 * ENCRYPTION_SECRET, damaged) is null too, and is cleared so it is not tried
 * again. Not keyed on the refresh claim: the re-check reads the token with
 * readClaimedRefreshToken, which ends the check for a value that does not open.
 */
export function readRefreshToken(userId: string): string | null {
  const row = getDatabase().prepare('SELECT refresh_token_enc FROM auth_users WHERE id = ?')
    .get(userId) as { refresh_token_enc: string | null } | undefined;
  if (!row || row.refresh_token_enc === null) return null;
  return openStoredToken(userId, row.refresh_token_enc);
}

// Unseals a stored value for readRefreshToken; one that does not open is
// cleared and logged (once per process), and gives null.
function openStoredToken(userId: string, stored: string): string | null {
  const token = unseal(refreshPurpose(userId), stored);
  if (token !== null) return token;
  // Only the value that failed: a sign-in may have stored a new one meanwhile.
  getDatabase().prepare('UPDATE auth_users SET refresh_token_enc = NULL WHERE id = ? AND refresh_token_enc = ?')
    .run(userId, stored);
  if (!loggedUnopened) {
    loggedUnopened = true;
    console.warn(`[auth] The stored refresh token of user ${userId} could not be opened and was cleared: `
      + 'that user is checked again only when they sign in. If ENCRYPTION_SECRET changed, this applies to every user. '
      + 'Further failures in this process are not logged.');
  }
  return null;
}

/**
 * Marks the user with this issuer and subject inactive and returns their id,
 * or null when there is no such user. A deactivated user keeps no refresh
 * token: nothing would use it, and it is a working credential at the
 * provider. The refresh claim and the last failure go with it. One statement,
 * so it can run inside a caller's transaction; the caller ends the user's
 * sessions.
 */
export function deactivateUserByIdentity(issuer: string, subject: string): string | null {
  const row = getDatabase()
    .prepare(`UPDATE auth_users SET active = 0, refresh_token_enc = NULL, refresh_claim_at = NULL, refresh_failed_at = NULL
      WHERE issuer = ? AND subject = ? RETURNING id`)
    .get(issuer, subject) as { id: string } | undefined;
  return row ? row.id : null;
}

/**
 * The id and the role text stored for this issuer and subject, as they are
 * (a role that is not one of the four included), or null when there is no
 * such row. For deciding whether a sign-in changed the person's role.
 */
export function getStoredRoleByIdentity(issuer: string, subject: string): { id: string; role: string } | null {
  const row = getDatabase().prepare('SELECT id, role FROM auth_users WHERE issuer = ? AND subject = ?')
    .get(issuer, subject) as { id: string; role: string } | undefined;
  return row ? { id: row.id, role: row.role } : null;
}

// ---------------------------------------------------------------------------
// The re-check of a user with the provider (revalidation.ts holds the rules).
//
// One process at a time exchanges a user's refresh token: it takes the claim
// (refresh_claim_at) with a conditional UPDATE, and every write that follows
// the exchange is conditional on the claim still holding the value it wrote,
// as notices.repo.ts does for notices. A writer that lost the claim (a sign-in
// cleared it, or another process took it over once it was stale) changes no
// row and gets false.
// ---------------------------------------------------------------------------

/**
 * A claim value unique to one attempt: the claim's time as toISOString()
 * writes it (always 24 characters), '#', and 16 random hex characters, so two
 * processes claiming in the same millisecond never write the same value.
 * Because the time part has a fixed length, the value compares with an ISO
 * cut-off as its time does: an older time sorts lower, and an equal time
 * sorts higher (the cut-off is a prefix of it), so it is not "older than".
 */
export function newRefreshClaim(now: Date): string {
  return `${now.toISOString()}#${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * Takes the refresh claim for an active user when nobody holds it (or the
 * holder's claim is older than `staleCutoffIso`) and no attempt failed after
 * `retryCutoffIso`. Returns null when the claim was not taken; otherwise the
 * row as it is with the claim taken (`user` null when its stored role is not
 * one of the four: the claim is taken all the same, and the caller releases it).
 *
 * Taking over a stale claim records the attempt that held it as failed, at
 * the time of its claim, unless a failure is already recorded: that attempt
 * may have presented the token and the provider may have spent it, and only a
 * refusal with no failed attempt before it may deactivate a user. The WHERE
 * clause and the SET expressions read the row as it was, so the back-off reads
 * the old failure time, and the one recorded here (older than the stale
 * period) never holds back the take-over itself. RETURNING gives the new row.
 */
export function takeRefreshClaim(
  userId: string, claim: string, staleCutoffIso: string, retryCutoffIso: string,
): { user: AuthUser | null } | null {
  const row = getDatabase().prepare(`
    UPDATE auth_users SET refresh_claim_at = @claim,
      refresh_failed_at = CASE
        WHEN refresh_claim_at IS NOT NULL AND refresh_failed_at IS NULL THEN substr(refresh_claim_at, 1, 24)
        ELSE refresh_failed_at
      END
    WHERE id = @id AND active = 1
      AND (refresh_claim_at IS NULL OR refresh_claim_at < @staleCutoff)
      AND (refresh_failed_at IS NULL OR refresh_failed_at < @retryCutoff)
    RETURNING ${COLUMNS}
  `).get({ id: userId, claim, staleCutoff: staleCutoffIso, retryCutoff: retryCutoffIso }) as AuthUserRow | undefined;
  return row ? { user: toAuthUser(row) } : null;
}

/**
 * The refresh token, read only while this call holds the claim: null when it
 * does not (a sign-in or a take-over came first, and its token is not this
 * call's to present); otherwise the token, or `token: null` when none is
 * stored. A stored value that does not open (a changed ENCRYPTION_SECRET,
 * sealed for another user, damaged) is `token: null, unopenable: true`, and is
 * left as it is: the caller ends the check under its claim (clearRefreshToken).
 */
export function readClaimedRefreshToken(
  userId: string, claim: string,
): { token: string | null } | { token: null; unopenable: true } | null {
  const row = getDatabase().prepare('SELECT refresh_token_enc FROM auth_users WHERE id = ? AND refresh_claim_at = ?')
    .get(userId, claim) as { refresh_token_enc: string | null } | undefined;
  if (!row) return null;
  if (row.refresh_token_enc === null) return { token: null };
  const token = unseal(refreshPurpose(userId), row.refresh_token_enc);
  return token === null ? { token: null, unopenable: true } : { token };
}

const OWNED = 'id = @id AND refresh_claim_at = @claim';

/**
 * Records a check the provider answered: validated now, the role, the new
 * refresh token when one came (sealed as a sign-in seals it; one over the size
 * limit is not kept, which leaves the user without one), and both marks
 * cleared. `refreshToken` null keeps the stored token. False when the caller
 * no longer owns the claim.
 */
export function recordRefreshSuccess(
  userId: string, claim: string, now: Date, role: AppRole, refreshToken: string | null,
): boolean {
  const params = { id: userId, claim, at: now.toISOString(), role };
  const db = getDatabase();
  if (refreshToken === null) {
    return db.prepare(`UPDATE auth_users SET validated_at = @at, role = @role, refresh_claim_at = NULL, refresh_failed_at = NULL
      WHERE ${OWNED}`).run(params).changes > 0;
  }
  return db.prepare(`UPDATE auth_users SET validated_at = @at, role = @role, refresh_token_enc = @sealed,
      refresh_claim_at = NULL, refresh_failed_at = NULL
    WHERE ${OWNED}`).run({ ...params, sealed: sealedRefreshToken(userId, refreshToken) }).changes > 0;
}

/** Records an attempt that got no answer: the failure's time, the claim released, the token kept. */
export function recordRefreshFailure(userId: string, claim: string, now: Date): boolean {
  return getDatabase().prepare(`UPDATE auth_users SET refresh_failed_at = @at, refresh_claim_at = NULL WHERE ${OWNED}`)
    .run({ id: userId, claim, at: now.toISOString() }).changes > 0;
}

/**
 * Marks the user inactive, as deactivateUserByIdentity does (no refresh
 * token, no claim, no failure mark kept). The caller ends the user's sessions.
 */
export function deactivateUserById(userId: string, claim: string): boolean {
  return getDatabase().prepare(`UPDATE auth_users SET active = 0, refresh_token_enc = NULL, refresh_claim_at = NULL,
      refresh_failed_at = NULL WHERE ${OWNED}`)
    .run({ id: userId, claim }).changes > 0;
}

/** The validated_at of a user whose check ended without an answer: every judgement of the row is then `expired`. */
export const NEVER_VALIDATED = '1970-01-01T00:00:00.000Z';

/**
 * Ends the user's check without deactivating them: the refresh token, the
 * claim and the failure mark are cleared, validated_at is set to the epoch
 * (so the row reads `expired` until a sign-in writes a fresh time), and
 * `active` is left as it is. The caller ends the user's sessions; the person
 * signs in again.
 */
export function clearRefreshToken(userId: string, claim: string): boolean {
  return getDatabase().prepare(`UPDATE auth_users SET refresh_token_enc = NULL, refresh_claim_at = NULL,
      refresh_failed_at = NULL, validated_at = @epoch WHERE ${OWNED}`)
    .run({ id: userId, claim, epoch: NEVER_VALIDATED }).changes > 0;
}

/** Releases the claim without recording anything. */
export function releaseRefreshClaim(userId: string, claim: string): boolean {
  return getDatabase().prepare(`UPDATE auth_users SET refresh_claim_at = NULL WHERE ${OWNED}`)
    .run({ id: userId, claim }).changes > 0;
}

/**
 * How many users are active, and how many of them have a refresh token
 * stored: the users the hourly re-check can reach. Counts only, never the
 * token's value.
 */
export function countUsers(): { active: number; withRefreshToken: number } {
  const row = getDatabase().prepare(`SELECT COUNT(*) AS active,
      COALESCE(SUM(refresh_token_enc IS NOT NULL), 0) AS with_refresh_token
    FROM auth_users WHERE active = 1`).get() as { active: number; with_refresh_token: number };
  return { active: row.active, withRefreshToken: row.with_refresh_token };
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
