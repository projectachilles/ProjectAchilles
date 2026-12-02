// Whether the identity provider still vouches for a user who signed in through
// it. Called on every request that acts for a user. Usually a read that says
// "checked recently"; once the last check is older than the interval
// (OIDC_REVALIDATE_MINUTES), one process exchanges the user's refresh token
// with the provider and stores the answer, while the others go on under a
// grace rule or wait briefly for that answer.
//
// Nothing is awaited inside a transaction: the row is read, the claim is
// taken, the token is read (all synchronous), the exchange is awaited, and its
// outcome is written in one synchronous transaction that changes nothing when
// this call no longer owns the claim. All SQL on auth_users is in authUsers.ts.
import { getDatabase } from '../agent/database.js';
import { revokeCliSessions } from '../cliSessions.js';
import { getAuthConfig } from './authConfig.js';
import type { OidcConfig } from './authConfig.js';
import {
  clearRefreshToken, deactivateUserById, getAuthUser, newRefreshClaim, readClaimedRefreshToken, recordRefreshFailure,
  recordRefreshSuccess, releaseRefreshClaim, takeRefreshClaim,
} from './authUsers.js';
import type { AuthUser } from './authUsers.js';
import { getSharedOidcClient } from './oidcClient.js';
import type { RefreshOutcome } from './oidcClient.js';
import { roleFromClaims } from './roleMapping.js';
import { revokeUserSessions, setUserSessionsRole } from './sessions.js';

export type Validation =
  | { ok: true; user: AuthUser }                                          // user.role is the role to act with
  | { ok: false; reason: 'unknown' | 'inactive' | 'expired' }             // not vouched for: the credential is refused (401)
  | { ok: false; reason: 'unavailable' };                                 // could not be checked past the grace period (503)

/** A claim older than this is taken over: longer than one exchange can last (REFRESH_DEADLINE_MS). */
export const CLAIM_STALE_MS = 60_000;
/** After a failed attempt the provider is asked again for that user only after this long. */
export const RETRY_AFTER_FAILURE_MS = 30_000;
/** While another process exchanges past the grace period, the row is read again this often (monotonic clock)... */
export const WAIT_POLL_MS = 100;
/** ...for at most this long. */
export const WAIT_MAX_MS = 5_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const UNKNOWN: Validation = { ok: false, reason: 'unknown' };
const INACTIVE: Validation = { ok: false, reason: 'inactive' };
const EXPIRED: Validation = { ok: false, reason: 'expired' };
const UNAVAILABLE: Validation = { ok: false, reason: 'unavailable' };

// Users for whom an unreachable provider was logged in this process. Capped:
// once full, no id is added and new ones are not logged.
const MAX_UNREACHABLE_LOGGED = 1_000;
const unreachableLogged = new Set<string>();

/** Test only: marks `count` made-up users as logged, so a test reaches the cap without as many exchanges. */
export function fillUnreachableLoggedForTests(count: number): void {
  for (let i = 0; i < count; i += 1) unreachableLogged.add(`test-filler-${i}`);
}

// Logged once per process: a changed ENCRYPTION_SECRET makes every stored token unopenable.
let loggedUnopenable = false;

/** Lets a test see the once-per-user and once-per-process lines again. */
export function resetRevalidationNoticesForTests(): void {
  unreachableLogged.clear();
  loggedUnopenable = false;
}

// How long ago the user was last vouched for. A time that does not parse
// counts as long ago: the user needs a check, and gets no grace.
function ageMs(user: AuthUser, now: Date): number {
  const at = Date.parse(user.validatedAt);
  return Number.isFinite(at) ? now.getTime() - at : Number.POSITIVE_INFINITY;
}

const intervalMs = (config: OidcConfig) => config.revalidateMinutes * MINUTE_MS;

const withinGrace = (user: AuthUser, config: OidcConfig, now: Date) => ageMs(user, now) < 2 * intervalMs(config);

// ok while the user is within twice the interval of their last check.
function graceRule(user: AuthUser, config: OidcConfig, now: Date): Validation {
  return withinGrace(user, config, now) ? { ok: true, user } : UNAVAILABLE;
}

// An attempt for this user failed RETRY_AFTER_FAILURE_MS ago or less (a
// failure time ahead of `now` counts as recent). At exactly the limit it is
// still recent, as for the claim's SQL (`refresh_failed_at < now - limit`).
function failedRecently(user: AuthUser, now: Date): boolean {
  if (user.refreshFailedAt === null) return false;
  const at = Date.parse(user.refreshFailedAt);
  return Number.isFinite(at) && now.getTime() - at <= RETRY_AFTER_FAILURE_MS;
}

const isoBefore = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString();

// Another process holds a claim that is not stale. The same string comparison
// as the claim's SQL (`refresh_claim_at < staleCutoff` is stale).
function claimIsLive(user: AuthUser, staleCutoffIso: string): boolean {
  return user.refreshClaimAt !== null && user.refreshClaimAt >= staleCutoffIso;
}

type Due = { due: AuthUser };

// The rows of the first table that need no claim. `due`: an active user of
// this issuer with a refresh token whose check is due.
function judge(user: AuthUser | null, config: OidcConfig, now: Date): Validation | Due {
  if (!user || user.issuer !== config.issuer) return UNKNOWN;
  if (!user.active) return INACTIVE;
  const age = ageMs(user, now);
  if (!user.hasRefreshToken) return age < config.sessionMaxHours * HOUR_MS ? { ok: true, user } : EXPIRED;
  if (age < intervalMs(config)) return { ok: true, user };
  return { due: user };
}

const isDue = (v: Validation | Due): v is Due => 'due' in v;

// The name of an error, and its code when it has a string one (SQLITE_BUSY,
// ...). Never its message: it can quote what was being stored.
function errorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? `${name} ${code}` : name;
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Whether the provider still vouches for this user, checking with it when the
 * last check is older than the interval. Never throws for an expected state;
 * an unexpected error (the database cannot be read) propagates, and callers
 * then refuse the request.
 */
export async function ensureValidated(userId: string, now: Date = new Date()): Promise<Validation> {
  // The time a write is made at: `now` plus the real time this call has taken
  // (a monotonic clock, so a test can pass any `now`).
  const startedAt = performance.now();
  const writeTime = () => new Date(now.getTime() + (performance.now() - startedAt));

  const config = getAuthConfig();
  // Outside OIDC mode no issuer is configured, so no row is of it.
  if (config.mode !== 'oidc') return UNKNOWN;

  const first = judge(getAuthUser(userId), config, now);
  if (!isDue(first)) return first;
  const user = first.due;
  if (failedRecently(user, now)) return graceRule(user, config, now);

  const staleCutoff = isoBefore(now, CLAIM_STALE_MS);
  // Another process is exchanging and the user is within the grace period:
  // the answer is the same as after a refused claim, without taking the write lock.
  if (claimIsLive(user, staleCutoff) && withinGrace(user, config, now)) return { ok: true, user };

  const claim = newRefreshClaim(now);
  const claimed = takeRefreshClaim(userId, claim, staleCutoff, isoBefore(now, RETRY_AFTER_FAILURE_MS));
  if (!claimed) return judgeWithoutClaim(userId, config, now);
  if (!claimed.user) {
    // Claimed, but the row is no user (its stored role is not one of the four).
    releaseRefreshClaim(userId, claim);
    return judgeWithoutClaim(userId, config, now);
  }
  return exchange(claimed.user, claim, config, now, writeTime);
}

// The row read again, for a call that does not hold the claim: answered from
// the row, by the grace rule, or after waiting for the process that holds it.
async function judgeWithoutClaim(userId: string, config: OidcConfig, now: Date): Promise<Validation> {
  const verdict = judge(getAuthUser(userId), config, now);
  if (!isDue(verdict)) return verdict;
  const user = verdict.due;
  if (failedRecently(user, now) || withinGrace(user, config, now)) return graceRule(user, config, now);
  // Past the grace period with no claim held: nobody is exchanging, so there
  // is no answer to wait for.
  if (user.refreshClaimAt === null) return UNAVAILABLE;
  return waitForOther(user, config, now);
}

// The exchange being waited for has ended (its claim was released) or the row
// changed in a way only an answer or a sign-in makes, or the row is gone. A
// claim replaced by another (a take-over) is not an end: a new exchange runs.
function ended(seen: AuthUser, row: AuthUser | null): boolean {
  return !row
    || row.refreshClaimAt === null
    || row.active !== seen.active
    || row.validatedAt !== seen.validatedAt
    || row.hasRefreshToken !== seen.hasRefreshToken;
}

// Past the grace period while another process holds the claim: read the row
// every WAIT_POLL_MS for at most WAIT_MAX_MS (measured here on the monotonic
// clock, whatever `now` was passed) until that process has written its
// answer, then judge the row again. A check still due then is `unavailable`:
// no claim is taken from here.
async function waitForOther(seen: AuthUser, config: OidcConfig, now: Date): Promise<Validation> {
  const started = performance.now();
  let row: AuthUser | null = seen;
  for (;;) {
    const left = WAIT_MAX_MS - (performance.now() - started);
    if (left <= 0) break;
    await sleep(Math.min(WAIT_POLL_MS, left));
    row = getAuthUser(seen.id);
    if (ended(seen, row)) break;
  }
  const verdict = judge(row, config, now);
  return isDue(verdict) ? UNAVAILABLE : verdict;
}

// This call holds the claim. `user` is the row as it was when the claim was
// taken (with a take-over's failure mark).
async function exchange(
  user: AuthUser, claim: string, config: OidcConfig, now: Date, writeTime: () => Date,
): Promise<Validation> {
  let presented = false;
  try {
    // A sign-in between the first read and the claim may have made the row
    // fresh, or left it without a token: answer from it.
    if (!isDue(judge(user, config, now))) {
      releaseRefreshClaim(user.id, claim);
      return await judgeWithoutClaim(user.id, config, now);
    }
    const read = readClaimedRefreshToken(user.id, claim);
    // A sign-in or a take-over came between the claim and this read: the
    // token is not this call's to present.
    if (read === null) return await judgeWithoutClaim(user.id, config, now);
    if ('unopenable' in read) {
      // A token that cannot be opened is no answer, and it cannot be asked
      // about: the check ends as after an inconclusive refusal, and the
      // person signs in again (which stores a token sealed with the current
      // secret). Never the no-refresh-token rule: a wrong or rotated
      // ENCRYPTION_SECRET would then turn the check off for everyone.
      if (!endCheck(user.id, claim, now)) return await judgeWithoutClaim(user.id, config, now);
      if (!loggedUnopenable) {
        loggedUnopenable = true;
        console.warn(`[auth] The stored refresh token of user ${user.id} could not be opened: that user must sign in again. `
          + 'If ENCRYPTION_SECRET changed, this happens to every user as their check comes due. Further failures in this process are not logged.');
      }
      return EXPIRED;
    }
    if (read.token === null) {
      // Gone since the claim was taken: the no-refresh-token rule applies.
      releaseRefreshClaim(user.id, claim);
      return await judgeWithoutClaim(user.id, config, now);
    }
    const client = getSharedOidcClient();
    presented = true;
    const outcome = await client.refresh(read.token, user.subject);
    const verdict = applyOutcome(user, claim, outcome, config, now, writeTime);
    // Another process or a sign-in took the claim meanwhile: nothing of this
    // exchange was written; answer from the row as it is.
    if (verdict === 'lost') return await judgeWithoutClaim(user.id, config, now);
    return verdict;
  } catch (err) {
    if (presented) {
      // The provider may have spent the token on an answer that was not
      // recorded: record the attempt as failed (only while this call holds
      // the claim), so a later refusal ends the check instead of disabling
      // the user. If this write fails too, the claim stays, and the process
      // that takes it over once it is stale records the failure itself.
      try {
        recordRefreshFailure(user.id, claim, writeTime());
      } catch (writeErr) {
        // The write's error propagates; the one that caused it would be lost,
        // so it is logged first, by name and code only.
        console.error(`[auth] The re-check of user ${user.id} failed after the provider was asked (${errorKind(err)}), `
          + 'and recording that failure failed too');
        throw writeErr;
      }
    } else {
      // Nothing was presented: let the next attempt come at once.
      try {
        releaseRefreshClaim(user.id, claim);
      } catch {
        // The original error is the one to report; the claim goes stale.
      }
    }
    throw err;
  }
}

// Writes the outcome in one transaction, conditional on this call's claim.
// 'lost': the claim is no longer this call's, and nothing was written.
function applyOutcome(
  user: AuthUser, claim: string, outcome: RefreshOutcome, config: OidcConfig, now: Date, writeTime: () => Date,
): Validation | 'lost' {
  const db = getDatabase();
  const id = user.id;

  if (outcome.kind === 'ok') {
    // No ID token in the answer: the role stays. Claims with no mapped role:
    // the provider no longer grants one, as at a sign-in with no role.
    const role = outcome.claims === null ? user.role : roleFromClaims(outcome.claims, config.roleClaim, config.roleMap);
    if (role === null) return deactivate(user, claim, 'no mapped role', now);
    const written = db.transaction(() => {
      if (!recordRefreshSuccess(id, claim, now, role, outcome.refreshToken)) return false;
      if (role !== user.role) {
        setUserSessionsRole(id, role);
        revokeCliSessions(id);
      }
      return true;
    })();
    if (!written) return 'lost';
    return answerFromRow(id, config, now);
  }

  if (outcome.kind === 'refused') {
    // Only a refusal with no failed attempt since the last good check says
    // the provider no longer vouches for the user. After a failed attempt
    // (recorded by that attempt, or by the take-over of its claim) the
    // provider may have spent the token on an answer we never read.
    if (user.refreshFailedAt === null) return deactivate(user, claim, 'the provider refused the refresh token', now);
    if (!endCheck(id, claim, now)) return 'lost';
    console.info(`[auth] User ${id} must sign in again: the provider refused a refresh token after an attempt that may have used it up`);
    return EXPIRED;
  }

  if (!recordRefreshFailure(id, claim, writeTime())) return 'lost';
  if (!unreachableLogged.has(id) && unreachableLogged.size < MAX_UNREACHABLE_LOGGED) {
    unreachableLogged.add(id);
    console.warn(withinGrace(user, config, now)
      ? `[auth] The provider could not be reached to re-check user ${id}; they keep access until `
        + `${new Date(Date.parse(user.validatedAt) + 2 * intervalMs(config)).toISOString()}, then requests are refused until it answers`
      : `[auth] The provider could not be reached to re-check user ${id}; requests are refused until it answers`);
  }
  return answerFromRow(id, config, now);
}

// Ends the check without deactivating, in one transaction conditional on the
// claim: token and marks cleared, validated_at the epoch, the user's browser
// and CLI sessions ended, `active` left as it is. False when the claim is no
// longer this call's (nothing was written).
function endCheck(id: string, claim: string, now: Date): boolean {
  return getDatabase().transaction(() => {
    if (!clearRefreshToken(id, claim)) return false;
    revokeUserSessions(id, now);
    revokeCliSessions(id);
    return true;
  })();
}

function deactivate(user: AuthUser, claim: string, reason: string, now: Date): Validation | 'lost' {
  const id = user.id;
  const written = getDatabase().transaction(() => {
    if (!deactivateUserById(id, claim)) return false;
    revokeUserSessions(id, now);
    revokeCliSessions(id);
    return true;
  })();
  if (!written) return 'lost';
  console.info(`[auth] User ${id} was marked inactive: ${reason}`);
  return INACTIVE;
}

// The answer on the row as it is after this call's write: validated (ok), or
// a recorded failure (the grace rule).
function answerFromRow(id: string, config: OidcConfig, now: Date): Validation {
  const verdict = judge(getAuthUser(id), config, now);
  return isDue(verdict) ? graceRule(verdict.due, config, now) : verdict;
}
