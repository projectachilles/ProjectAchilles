import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';
import { storedRefreshToken } from '../../../__tests__/helpers/storedRefreshToken.js';
import { configFor, startFakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider, FakeProviderOptions } from '../../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcConfig } from '../authConfig.js';
import type { OidcClient } from '../oidcClient.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));

const {
  ensureValidated, CLAIM_STALE_MS, RETRY_AFTER_FAILURE_MS, WAIT_POLL_MS, WAIT_MAX_MS, resetRevalidationNoticesForTests,
  fillUnreachableLoggedForTests,
} = await import('../revalidation.js');
const { upsertSignedInUser, getAuthUser, deactivateUserByIdentity, resetRefreshTokenNoticesForTests } =
  await import('../authUsers.js');
const { createSession } = await import('../sessions.js');
const { isCliTokenRevoked } = await import('../../cliSessions.js');
const { createOidcClient, setSharedOidcClientForTests } = await import('../oidcClient.js');
const { setAuthConfigForTests } = await import('../authConfig.js');
const { roleFromClaims } = await import('../roleMapping.js');

const T0 = new Date('2026-12-01T10:00:00.000Z');
// T0 plus minutes and seconds: the `now` handed to ensureValidated.
const at = (minutes: number, seconds = 0) => new Date(T0.getTime() + minutes * 60_000 + seconds * 1000);

let p: FakeProvider;
let config: OidcConfig;
let client: OidcClient;
const originalSecret = process.env.ENCRYPTION_SECRET;

async function useProvider(options: FakeProviderOptions = {}): Promise<void> {
  if (p) await p.close();
  p = await startFakeProvider(options);
  config = configFor(p);
  setAuthConfigForTests(config);
  client = createOidcClient(config);
  setSharedOidcClientForTests(client);
}

beforeEach(async () => {
  process.env.ENCRYPTION_SECRET = 'r'.repeat(40);
  testDb = createTestDatabase();
  resetRevalidationNoticesForTests();
  resetRefreshTokenNoticesForTests();
  await useProvider();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setSharedOidcClientForTests(null);
  setAuthConfigForTests(null);
  await p.close();
  if (originalSecret === undefined) delete process.env.ENCRYPTION_SECRET;
  else process.env.ENCRYPTION_SECRET = originalSecret;
});

// Keeps the log lines out of the test output; tests that read them use the spies.
const quiet = () => ({
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  info: vi.spyOn(console, 'info').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
});

// A real sign-in against the provider, stored as the callback stores it.
// Returns the user and the refresh token the provider issued.
async function signIn(roles: string[] = ['admin'], when: Date = T0, sub = 'sub-1') {
  p.setUser({ sub, roles, name: 'Ana' });
  const { url, tx } = await client.beginSignIn('/');
  const who = await client.completeSignIn(new URL(await p.authorize(url)), tx);
  const role = roleFromClaims(who.claims, config.roleClaim, config.roleMap);
  if (!role) throw new Error('signIn: no mapped role');
  const user = upsertSignedInUser(who, role, when, who.refreshToken);
  return { user, id: user.id, token: who.refreshToken };
}

interface RawRow {
  role: string;
  active: number;
  validated_at: string;
  refresh_token_enc: string | null;
  refresh_claim_at: string | null;
  refresh_failed_at: string | null;
}
const raw = (id: string) => testDb.prepare(
  'SELECT role, active, validated_at, refresh_token_enc, refresh_claim_at, refresh_failed_at FROM auth_users WHERE id = ?',
).get(id) as RawRow;
const setColumn = (id: string, column: 'refresh_claim_at' | 'refresh_failed_at' | 'refresh_token_enc', value: string | null) =>
  testDb.prepare(`UPDATE auth_users SET ${column} = ? WHERE id = ?`).run(value, id);

const life = { idleMinutes: 600, maxHours: 720 };
// One browser session and one CLI sign-in for the user.
function sessionsFor(id: string, role: 'admin' | 'analyst' = 'admin') {
  createSession({ userId: id, role, kind: 'oidc' }, life, T0);
  testDb.prepare(`INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at) VALUES (?, ?, 'default', ?, ?)`)
    .run(`h-${id}`, id, role, '2999-01-01T00:00:00.000Z');
}
const liveSessions = (id: string) =>
  testDb.prepare('SELECT role FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL').all(id) as { role: string }[];
const cliRows = (id: string) =>
  (testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens WHERE user_id = ?').get(id) as { n: number }).n;
// A CLI access token issued a minute ago.
const cliTokenRevoked = (id: string) => isCliTokenRevoked(id, Math.floor(Date.now() / 1000) - 60);

// The provider answers 503 before it counts a request while it is down, so
// attempts are counted at the client (the call goes through unchanged).
const attempts = () => vi.spyOn(client, 'refresh');

// A failure is stamped with the time of its write: the call's `now` plus the
// real time the call took (milliseconds here, unless a test moves the clock).
function expectWrittenAfter(value: string | null, start: Date, withinMs = 2_000): void {
  expect(value).toEqual(expect.any(String));
  const t = Date.parse(value!);
  expect(t).toBeGreaterThanOrEqual(start.getTime());
  expect(t).toBeLessThan(start.getTime() + withinMs);
}
const EPOCH = '1970-01-01T00:00:00.000Z';

// A call that answers without waiting schedules no timer: no sleep while
// polling for another process, no exchange. Checked by the timers set, not by
// the wall clock, which a loaded machine can stretch.
const timersSet = () => vi.spyOn(globalThis, 'setTimeout');

// Waits in real time (setImmediate is not faked) until the condition holds:
// vi.waitFor would move a fake clock while it polls.
async function until(cond: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!cond() && Date.now() < end) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => c.map(String).join(' '));

describe('constants', () => {
  it('are the ones the design names', () => {
    expect({ CLAIM_STALE_MS, RETRY_AFTER_FAILURE_MS, WAIT_POLL_MS, WAIT_MAX_MS })
      .toEqual({ CLAIM_STALE_MS: 60_000, RETRY_AFTER_FAILURE_MS: 30_000, WAIT_POLL_MS: 100, WAIT_MAX_MS: 5_000 });
  });
});

describe('the state of the row', () => {
  it('no row, or a row of another issuer, is unknown', async () => {
    expect(await ensureValidated('ou_missing', at(1))).toEqual({ ok: false, reason: 'unknown' });
    const other = upsertSignedInUser({ issuer: 'https://other.example', subject: 's', name: '', email: '', oid: null, tid: null }, 'admin', T0);
    expect(await ensureValidated(other.id, at(1))).toEqual({ ok: false, reason: 'unknown' });
    expect(p.refreshRequests()).toBe(0);
  });

  it('outside OIDC mode no issuer is configured, so every user is unknown', async () => {
    const { id } = await signIn();
    setAuthConfigForTests({ mode: 'clerk' });
    expect(await ensureValidated(id, at(1))).toEqual({ ok: false, reason: 'unknown' });
  });

  it('an inactive user is inactive, and the provider is not asked', async () => {
    const { id } = await signIn();
    deactivateUserByIdentity(p.issuer, 'sub-1');
    expect(await ensureValidated(id, at(1))).toEqual({ ok: false, reason: 'inactive' });
    expect(await ensureValidated(id, at(600))).toEqual({ ok: false, reason: 'inactive' });
    expect(p.refreshRequests()).toBe(0);
  });

  it('no refresh token: ok while the sign-in is younger than OIDC_SESSION_MAX_HOURS, then expired; the provider is never asked', async () => {
    p.tamper({ noRefreshToken: true });
    const { id, user } = await signIn();
    expect(user.hasRefreshToken).toBe(false);
    const before = raw(id);
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { id, role: 'admin' } });
    expect(await ensureValidated(id, at(12 * 60 - 1, 59))).toMatchObject({ ok: true });
    expect(await ensureValidated(id, at(12 * 60))).toEqual({ ok: false, reason: 'expired' });
    expect(raw(id)).toEqual(before);
    expect(p.refreshRequests()).toBe(0);
  });

  it('a refresh token checked less than an interval ago: ok, nothing written, no request', async () => {
    const { id } = await signIn();
    const before = raw(id);
    expect(await ensureValidated(id, at(59, 59))).toMatchObject({ ok: true, user: { id, role: 'admin' } });
    expect(raw(id)).toEqual(before);
    expect(p.refreshRequests()).toBe(0);
  });

  it('due, and the last attempt failed less than 30 s ago: ok within the grace period, unavailable after it; no request, no wait', async () => {
    const { id } = await signIn();
    setColumn(id, 'refresh_failed_at', at(61, -10).toISOString());
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { id } });
    setColumn(id, 'refresh_failed_at', at(120, -29).toISOString());
    const sleeps = timersSet();
    expect(await ensureValidated(id, at(120))).toEqual({ ok: false, reason: 'unavailable' });
    expect(sleeps).not.toHaveBeenCalled();
    expect(p.refreshRequests()).toBe(0);
    expect(raw(id).refresh_claim_at).toBeNull();
  });

  it('due, and another holds the claim: ok on the row as it is within the grace period, no wait, no request', async () => {
    const { id } = await signIn();
    const held = `${at(61, -5).toISOString()}#0123456789abcdef`;
    setColumn(id, 'refresh_claim_at', held);
    const before = raw(id);
    const sleeps = timersSet();
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { id, role: 'admin' } });
    expect(sleeps).not.toHaveBeenCalled();
    expect(raw(id)).toEqual(before);
    expect(p.refreshRequests()).toBe(0);
  });

  it('due past the grace period while another holds the claim: polls for at most 5 s, then unavailable, and leaves no timer', async () => {
    const { id } = await signIn();
    setColumn(id, 'refresh_claim_at', `${at(180, -5).toISOString()}#0123456789abcdef`);
    const before = raw(id);
    // The wait is measured on the monotonic clock (performance.now()); the
    // wall clock (Date) is left real here, so a wait measured on it would not end.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const read = vi.spyOn(testDb, 'prepare');
    let result: unknown = null;
    const pending = ensureValidated(id, at(180)).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(WAIT_MAX_MS - 100);
    expect(result).toBeNull();
    // It read the row again while waiting, about every 100 ms.
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(40);
    await vi.advanceTimersByTimeAsync(200);
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(raw(id)).toEqual(before);
    expect(p.refreshRequests()).toBe(0);
  });
});

describe('an exchange with the provider', () => {
  it('ok with a mapped role: validated now, the new token stored, both marks cleared, sessions left alone', async () => {
    const { id, token } = await signIn(['admin']);
    sessionsFor(id);
    setColumn(id, 'refresh_failed_at', at(10).toISOString());
    const out = await ensureValidated(id, at(61));
    expect(out).toMatchObject({ ok: true, user: { id, role: 'admin', validatedAt: at(61).toISOString(), refreshClaimAt: null, refreshFailedAt: null, hasRefreshToken: true } });
    expect(p.refreshRequests()).toBe(1);
    const stored = storedRefreshToken(testDb, id);
    expect(stored).toEqual(expect.any(String));
    expect(stored).not.toBe(token);
    expect(liveSessions(id)).toEqual([{ role: 'admin' }]);
    expect(cliRows(id)).toBe(1);
    expect(cliTokenRevoked(id)).toBe(false);
    // The stored token is the one the provider issued last: the next check works with it.
    expect(await ensureValidated(id, at(122))).toMatchObject({ ok: true, user: { validatedAt: at(122).toISOString() } });
    expect(p.refreshRequests()).toBe(2);
  });

  it('ok with no ID token in the answer: validated, the role kept', async () => {
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    p.setUser({ sub: 'sub-1', roles: ['analyst'] });
    p.tamper({ refreshNoIdToken: true });
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { role: 'admin', validatedAt: at(61).toISOString() } });
    expect(raw(id)).toMatchObject({ role: 'admin', refresh_claim_at: null, refresh_failed_at: null });
    expect(liveSessions(id)).toEqual([{ role: 'admin' }]);
    expect(cliTokenRevoked(id)).toBe(false);
  });

  it('ok with no new refresh token: the stored one is kept', async () => {
    await useProvider({ rotateRefreshTokens: false });
    const { id, token } = await signIn();
    const sealedBefore = raw(id).refresh_token_enc;
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { validatedAt: at(61).toISOString(), hasRefreshToken: true } });
    expect(raw(id).refresh_token_enc).toBe(sealedBefore);
    expect(storedRefreshToken(testDb, id)).toBe(token);
  });

  it('ok with claims that map to no role: the user is made inactive, the token cleared, sessions and CLI ended', async () => {
    const { info } = quiet();
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    p.setUser({ sub: 'sub-1', roles: ['not-mapped'] });
    expect(await ensureValidated(id, at(61))).toEqual({ ok: false, reason: 'inactive' });
    expect(raw(id)).toMatchObject({ active: 0, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null, validated_at: T0.toISOString() });
    expect(liveSessions(id)).toEqual([]);
    expect(cliRows(id)).toBe(0);
    expect(cliTokenRevoked(id)).toBe(true);
    expect(lines(info).filter((l) => l.includes(id))).toEqual([`[auth] User ${id} was marked inactive: no mapped role`]);
    // Later calls answer from the row.
    expect(await ensureValidated(id, at(62))).toEqual({ ok: false, reason: 'inactive' });
    expect(p.refreshRequests()).toBe(1);
  });

  it('refused after a failed attempt whose answer was lost: expired, the user stays active, token and marks cleared, sessions and CLI ended', async () => {
    const { info } = quiet();
    const { id } = await signIn();
    sessionsFor(id);
    // The provider spends the token, and the answer is cut off: our side sees `unavailable`.
    p.tamper({ refreshCutBody: true });
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true });
    expectWrittenAfter(raw(id).refresh_failed_at, at(61));
    // 31 s later the spent token is presented and refused.
    expect(await ensureValidated(id, at(61, 31))).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(2);
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null, validated_at: EPOCH });
    expect(liveSessions(id)).toEqual([]);
    expect(cliRows(id)).toBe(0);
    expect(cliTokenRevoked(id)).toBe(true);
    expect(lines(info).filter((l) => l.includes(id))).toEqual([
      `[auth] User ${id} must sign in again: the provider refused a refresh token after an attempt that may have used it up`,
    ]);
  });

  it('unavailable: the failure recorded, the claim released, the token kept; ok within the grace period, unavailable after; one line per user', async () => {
    const { warn } = quiet();
    const { id, token } = await signIn();
    const second = await signIn(['admin'], T0, 'sub-2');
    const sealedBefore = raw(id).refresh_token_enc;
    const asked = attempts();
    p.down(true);
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { id, refreshClaimAt: null } });
    expect(raw(id)).toMatchObject({ refresh_claim_at: null, validated_at: T0.toISOString() });
    expectWrittenAfter(raw(id).refresh_failed_at, at(61));
    expect(raw(id).refresh_token_enc).toBe(sealedBefore);
    expect(storedRefreshToken(testDb, id)).toBe(token);
    // Asked again after 30 s, still down: no second line for this user.
    expect(await ensureValidated(id, at(61, 31))).toMatchObject({ ok: true });
    // Past the grace period.
    expect(await ensureValidated(id, at(120))).toEqual({ ok: false, reason: 'unavailable' });
    expect(asked).toHaveBeenCalledTimes(3);
    // Another user gets their own line.
    expect(await ensureValidated(second.id, at(61))).toMatchObject({ ok: true });
    const mine = lines(warn).filter((l) => l.includes('could not be reached to re-check'));
    expect(mine).toEqual([
      `[auth] The provider could not be reached to re-check user ${id}; they keep access until ${at(120).toISOString()}, then requests are refused until it answers`,
      `[auth] The provider could not be reached to re-check user ${second.id}; they keep access until ${at(120).toISOString()}, then requests are refused until it answers`,
    ]);
  });

  it('logs the unreachable provider for at most 1,000 users per process', async () => {
    const { warn } = quiet();
    const { id } = await signIn();
    const past = await signIn(['admin'], T0, 'sub-2');
    p.down(true);
    // 999 users already logged: the next one is the 1,000th.
    fillUnreachableLoggedForTests(999);
    const reached = () => lines(warn).filter((l) => l.includes('could not be reached to re-check'));
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true });
    expect(reached()).toEqual([
      `[auth] The provider could not be reached to re-check user ${id}; they keep access until ${at(120).toISOString()}, then requests are refused until it answers`,
    ]);
    // One past the cap: the same answer, no line.
    expect(await ensureValidated(past.id, at(61))).toMatchObject({ ok: true });
    expect(reached()).toHaveLength(1);
  });

  it('a new refresh token over 6000 bytes is not stored, which leaves the user without one', async () => {
    // The test provider cannot issue such a token, so refresh() is replaced for this one outcome.
    quiet();
    const { id } = await signIn();
    setSharedOidcClientForTests({ ...client, refresh: async () => ({ kind: 'ok', claims: null, refreshToken: 'L'.repeat(6001) }) });
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { validatedAt: at(61).toISOString(), hasRefreshToken: false } });
    expect(raw(id).refresh_token_enc).toBeNull();
    // From now on the no-token rule applies, counted from that check.
    expect(await ensureValidated(id, at(61 + 12 * 60))).toEqual({ ok: false, reason: 'expired' });
  });

  it('a stored token sealed under another ENCRYPTION_SECRET: expired, the user stays active, token and marks cleared, sessions and CLI ended; a new sign-in works', async () => {
    const { warn } = quiet();
    const { id } = await signIn();
    const other = await signIn(['admin'], T0, 'sub-2');
    sessionsFor(id);
    setColumn(id, 'refresh_failed_at', at(10).toISOString());
    // The secret changes: every token stored before cannot be opened any more.
    process.env.ENCRYPTION_SECRET = 's'.repeat(40);
    expect(await ensureValidated(id, at(61))).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(0);
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null, validated_at: EPOCH });
    expect(liveSessions(id)).toEqual([]);
    expect(cliRows(id)).toBe(0);
    expect(cliTokenRevoked(id)).toBe(true);
    // Every later call answers from the row, without a request.
    expect(await ensureValidated(id, at(62))).toEqual({ ok: false, reason: 'expired' });
    // A second user whose check comes due: the same end, no second line.
    expect(await ensureValidated(other.id, at(61))).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(0);
    expect(lines(warn).filter((l) => l.includes('could not be opened'))).toEqual([
      `[auth] The stored refresh token of user ${id} could not be opened: that user must sign in again. `
      + 'If ENCRYPTION_SECRET changed, this happens to every user as their check comes due. Further failures in this process are not logged.',
    ]);

    // A new sign-in stores a token sealed with the current secret, which opens and is exchanged.
    const again = await signIn(['admin'], at(70));
    expect(again.id).toBe(id);
    expect(storedRefreshToken(testDb, id)).toBe(again.token);
    expect(await ensureValidated(id, at(71))).toMatchObject({ ok: true, user: { active: true, hasRefreshToken: true } });
    expect(await ensureValidated(id, at(70 + 61))).toMatchObject({ ok: true, user: { validatedAt: at(70 + 61).toISOString() } });
    expect(p.refreshRequests()).toBe(1);
  });

  it('a stored token sealed for another user (or damaged): the same end, expired', async () => {
    quiet();
    const { id } = await signIn();
    const other = await signIn(['admin'], T0, 'sub-2');
    sessionsFor(id);
    setColumn(id, 'refresh_token_enc', raw(other.id).refresh_token_enc);
    expect(await ensureValidated(id, at(61))).toEqual({ ok: false, reason: 'expired' });
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, refresh_claim_at: null, validated_at: EPOCH });
    expect(liveSessions(id)).toEqual([]);
    expect(cliTokenRevoked(id)).toBe(true);
    const damaged = await signIn(['admin'], T0, 'sub-3');
    setColumn(damaged.id, 'refresh_token_enc', 'not-a-sealed-value');
    expect(await ensureValidated(damaged.id, at(61))).toEqual({ ok: false, reason: 'expired' });
    expect(raw(damaged.id)).toMatchObject({ active: 1, refresh_token_enc: null, validated_at: EPOCH });
    // The other user's own token is untouched.
    expect(raw(other.id).refresh_token_enc).not.toBeNull();
    expect(p.refreshRequests()).toBe(0);
  });

  it('a stored token that cannot be opened, and a sign-in came between the claim and the write: nothing is ended', async () => {
    quiet();
    const { id } = await signIn();
    sessionsFor(id);
    setColumn(id, 'refresh_token_enc', 'not-a-sealed-value');
    // The sign-in lands right after the claim's token read: the end of the check is conditional on the claim, so it writes nothing.
    const original = testDb.prepare.bind(testDb);
    let signedIn = false;
    vi.spyOn(testDb, 'prepare').mockImplementation((sql: string) => {
      if (!signedIn && /refresh_token_enc = NULL, refresh_claim_at = NULL,\s+refresh_failed_at = NULL, validated_at = @epoch/.test(sql)) {
        signedIn = true;
        upsertSignedInUser({ issuer: p.issuer, subject: 'sub-1', name: 'Ana', email: '', oid: null, tid: null }, 'admin', at(61), 'fresh-token');
      }
      return original(sql);
    });
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { active: true, validatedAt: at(61).toISOString() } });
    expect(signedIn).toBe(true);
    expect(storedRefreshToken(testDb, id)).toBe('fresh-token');
    expect(liveSessions(id)).toEqual([{ role: 'admin' }]);
    expect(cliRows(id)).toBe(1);
  });

  it('an unexpected error propagates (the database cannot be read)', async () => {
    const { id } = await signIn();
    testDb.close();
    await expect(ensureValidated(id, at(61))).rejects.toThrow();
    testDb = createTestDatabase();
  });
});

describe('ensureValidated', () => {
  it('ten calls for one stale user make one request to the provider', async () => {
    const { id } = await signIn();
    p.tamper({ refreshDelayMs: 200 });
    const results = await Promise.all(Array.from({ length: 10 }, () => ensureValidated(id, at(61))));
    expect(p.refreshRequests()).toBe(1);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it('past the grace period the other calls wait for the one that is exchanging', async () => {
    const { id } = await signIn(['admin']);
    p.setUser({ sub: 'sub-1', roles: ['operator'] });
    p.tamper({ refreshDelayMs: 300 });
    const results = await Promise.all(Array.from({ length: 10 }, () => ensureValidated(id, at(180))));
    expect(p.refreshRequests()).toBe(1);
    // Every waiter answers on the row the exchange wrote.
    for (const r of results) expect(r).toMatchObject({ ok: true, user: { role: 'operator', validatedAt: at(180).toISOString() } });
  });

  it('a role lowered at the provider reaches the row, the sessions and the CLI', async () => {
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    p.setUser({ sub: 'sub-1', roles: ['analyst'] });
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { role: 'analyst' } });
    expect(getAuthUser(id)?.role).toBe('analyst');
    expect(liveSessions(id)).toEqual([{ role: 'analyst' }]);
    expect(isCliTokenRevoked(id, Math.floor(Date.now() / 1000) - 60)).toBe(true);
    expect(cliRows(id)).toBe(0);
    expect(raw(id).active).toBe(1);
  });

  it('while the provider is down it is asked at most once per 30 s per user', async () => {
    quiet();
    const { id } = await signIn();
    const asked = attempts();
    p.down(true);
    for (const s of [0, 5, 10, 15, 20]) {
      expect(await ensureValidated(id, at(61, s))).toMatchObject({ ok: true });
    }
    expect(asked).toHaveBeenCalledTimes(1);
    expect(await ensureValidated(id, at(61, 31))).toMatchObject({ ok: true });
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('past the grace period with the provider down, a call answers at once instead of waiting 5 s', async () => {
    quiet();
    const { id } = await signIn();
    const asked = attempts();
    p.down(true);
    const started = Date.now();
    // The first call makes the attempt; the others, made at the same moment,
    // wait only until it records its failure.
    const results = await Promise.all(Array.from({ length: 5 }, () => ensureValidated(id, at(180))));
    expect(results).toEqual(Array.from({ length: 5 }, () => ({ ok: false, reason: 'unavailable' })));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(asked).toHaveBeenCalledTimes(1);
    // A call after the failure was recorded does not wait at all.
    const sleeps = timersSet();
    expect(await ensureValidated(id, at(180, 10))).toEqual({ ok: false, reason: 'unavailable' });
    expect(sleeps).not.toHaveBeenCalled();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('the provider returns: the next call after 30 s validates and clears the failure mark', async () => {
    quiet();
    const { id } = await signIn();
    const asked = attempts();
    p.down(true);
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true });
    p.down(false);
    const failed = await ensureValidated(id, at(61, 20));
    expect(failed).toMatchObject({ ok: true });
    expectWrittenAfter(failed.ok ? failed.user.refreshFailedAt : null, at(61));
    expect(asked).toHaveBeenCalledTimes(1);
    expect(await ensureValidated(id, at(61, 31))).toMatchObject({
      ok: true, user: { validatedAt: at(61, 31).toISOString(), refreshFailedAt: null, refreshClaimAt: null },
    });
    expect(asked).toHaveBeenCalledTimes(2);
    expect(p.refreshRequests()).toBe(1);
  });

  it('a refusal with no failed attempt before it deactivates the user', async () => {
    const { info } = quiet();
    const { id } = await signIn();
    sessionsFor(id);
    p.revokeRefreshTokens('sub-1');
    expect(await ensureValidated(id, at(61))).toEqual({ ok: false, reason: 'inactive' });
    expect(raw(id)).toMatchObject({ active: 0, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null });
    expect(liveSessions(id)).toEqual([]);
    expect(cliRows(id)).toBe(0);
    expect(cliTokenRevoked(id)).toBe(true);
    expect(lines(info).filter((l) => l.includes(id))).toEqual([`[auth] User ${id} was marked inactive: the provider refused the refresh token`]);
  });

  it('a refusal after a failed attempt asks for a new sign-in without deactivating', async () => {
    // The exchange outlives the client's 25 s limit and then succeeds at the
    // provider, which rotated the token: our side saw `timeout`.
    quiet();
    const { id } = await signIn();
    sessionsFor(id);
    // Per-request limits never fire here, so the 25 s overall limit is what ends the exchange.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
    // performance too: the failure is stamped with the time of its write, 25 s after the call began.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    p.tamper({ refreshDelayMs: 30_000 });
    let first: unknown = null;
    const pending = ensureValidated(id, at(61)).then((r) => { first = r; });
    await until(() => p.refreshRequests() === 1);
    await vi.advanceTimersByTimeAsync(24_900);
    expect(first).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(first).toMatchObject({ ok: true });
    expect(raw(id)).toMatchObject({ refresh_claim_at: null, active: 1 });
    expectWrittenAfter(raw(id).refresh_failed_at, at(61, 25), 1_000);
    // The provider's answer goes out at 30 s, to nobody.
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();

    // 31 s after the call began is only 6 s after the failure: not asked yet.
    expect(await ensureValidated(id, at(61, 31))).toMatchObject({ ok: true });
    expect(p.refreshRequests()).toBe(1);
    // 30 s after the failure the spent token is presented and refused.
    expect(await ensureValidated(id, at(61, 56))).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(2);
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null, validated_at: EPOCH });
    expect(liveSessions(id)).toEqual([]);
    expect(cliRows(id)).toBe(0);
    expect(cliTokenRevoked(id)).toBe(true);

    // A new sign-in works.
    const again = await signIn(['admin'], at(62));
    expect(again.id).toBe(id);
    expect(await ensureValidated(id, at(63))).toMatchObject({ ok: true, user: { active: true, hasRefreshToken: true } });
    expect(await ensureValidated(id, at(62 + 61))).toMatchObject({ ok: true, user: { validatedAt: at(62 + 61).toISOString() } });
  });

  it('a claim is not taken over while an exchange can still be running', async () => {
    // A provider that does not rotate, so the take-over's exchange succeeds with the same token.
    await useProvider({ rotateRefreshTokens: false });
    const { id } = await signIn(['admin']);
    p.tamper({ refreshDelayMs: 1_000 });
    const first = ensureValidated(id, at(61));
    await vi.waitFor(() => expect(p.refreshRequests()).toBe(1), { timeout: 5_000, interval: 5 });
    // 59 s after the claim: within the grace period, answered from the row, no request.
    expect(await ensureValidated(id, at(61, 59))).toMatchObject({ ok: true, user: { validatedAt: T0.toISOString() } });
    expect(p.refreshRequests()).toBe(1);
    // 61 s after it: the claim is stale and taken over.
    p.setUser({ sub: 'sub-1', roles: ['operator'] });
    expect(await ensureValidated(id, at(61, 61))).toMatchObject({ ok: true, user: { role: 'operator', validatedAt: at(61, 61).toISOString() } });
    expect(p.refreshRequests()).toBe(2);
    // The first call's late answer (role admin) is discarded: the take-over's result stays.
    expect(await first).toMatchObject({ ok: true, user: { role: 'operator', validatedAt: at(61, 61).toISOString() } });
    expect(raw(id)).toMatchObject({ role: 'operator', validated_at: at(61, 61).toISOString(), refresh_claim_at: null });
  });

  it('a sign-in during an exchange wins: its token and time stay, and the call answers ok', async () => {
    const { id } = await signIn(['admin']);
    p.tamper({ refreshDelayMs: 500 });
    const pending = ensureValidated(id, at(61));
    await vi.waitFor(() => expect(p.refreshRequests()).toBe(1), { timeout: 5_000, interval: 5 });
    const fresh = await signIn(['analyst'], at(61, 10));
    expect(raw(id).refresh_claim_at).toBeNull();
    const out = await pending;
    expect(out).toMatchObject({ ok: true, user: { role: 'analyst', validatedAt: at(61, 10).toISOString() } });
    expect(storedRefreshToken(testDb, id)).toBe(fresh.token);
    expect(raw(id)).toMatchObject({ role: 'analyst', validated_at: at(61, 10).toISOString(), refresh_failed_at: null, refresh_claim_at: null });
  });

  it('never logs or returns the refresh token', async () => {
    const spies = [
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];
    const secrets: string[] = [];
    const results: unknown[] = [];
    const a = await signIn(['admin']);
    secrets.push(a.token!, raw(a.id).refresh_token_enc!);
    // ok, with a role change
    p.setUser({ sub: 'sub-1', roles: ['analyst'] });
    results.push(await ensureValidated(a.id, at(61)));
    secrets.push(storedRefreshToken(testDb, a.id)!, raw(a.id).refresh_token_enc!);
    // unavailable, then refused after it (expired)
    p.tamper({ refreshCutBody: true });
    results.push(await ensureValidated(a.id, at(122)));
    results.push(await ensureValidated(a.id, at(122, 31)));
    // refused with no failed attempt (inactive)
    const b = await signIn(['admin'], T0, 'sub-2');
    secrets.push(b.token!, raw(b.id).refresh_token_enc!);
    p.revokeRefreshTokens('sub-2');
    results.push(await ensureValidated(b.id, at(61)));
    // provider down
    const c = await signIn(['admin'], T0, 'sub-3');
    secrets.push(c.token!, raw(c.id).refresh_token_enc!);
    p.down(true);
    results.push(await ensureValidated(c.id, at(61)));
    results.push(await ensureValidated(c.id, at(180, 31)));

    const logged = spies.flatMap((s) => s.mock.calls).flat().map((x) => inspect(x, { depth: 10 })).join('\n');
    expect(logged).not.toBe('');
    const returned = inspect(results, { depth: 10 });
    for (const s of secrets) {
      expect(s.length).toBeGreaterThan(10);
      expect(logged).not.toContain(s);
      expect(returned).not.toContain(s);
    }
  });
});

// Wraps the shared client's refresh(): the real exchange runs, then `after`
// runs before its outcome is handed back. The outcome is never changed.
function afterExchange(after: () => Promise<void>) {
  const original = client.refresh;
  return vi.spyOn(client, 'refresh').mockImplementation(async (token, subject) => {
    const outcome = await original(token, subject);
    await after();
    return outcome;
  });
}

// SQLite triggers that make one kind of write fail, as a busy or broken database would.
function failWritesOf(column: 'validated_at' | 'refresh_token_enc' | 'refresh_failed_at', message = 'database is locked'): () => void {
  testDb.exec(`CREATE TRIGGER fail_${column} BEFORE UPDATE OF ${column} ON auth_users
    BEGIN SELECT RAISE(ABORT, '${message}'); END`);
  return () => testDb.exec(`DROP TRIGGER fail_${column}`);
}

describe('an attempt that left no record', () => {
  it('a take-over marks the earlier attempt as failed, so the refusal of its spent token ends in expired, not inactive', async () => {
    const { info } = quiet();
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    // A's exchange reaches the provider, which rotates the token; its answer is held back.
    p.tamper({ refreshDelayMs: 1_000 });
    const first = ensureValidated(id, at(61));
    await vi.waitFor(() => expect(p.refreshRequests()).toBe(1), { timeout: 5_000, interval: 5 });
    const claimA = raw(id).refresh_claim_at!;
    expect(claimA.slice(0, 24)).toBe(at(61).toISOString());
    // Exactly 60 s after A's claim it is not stale yet: answered from the row, nothing written.
    expect(await ensureValidated(id, at(62))).toMatchObject({ ok: true });
    expect(p.refreshRequests()).toBe(1);
    expect(raw(id)).toMatchObject({ refresh_claim_at: claimA, refresh_failed_at: null });
    // One millisecond later B takes it over; the take-over records A's attempt
    // as failed at the time of A's claim (older than 30 s, so B's own back-off does not stop it).
    const markDuringB: (string | null)[] = [];
    afterExchange(async () => { markDuringB.push(raw(id).refresh_failed_at); });
    const b = await ensureValidated(id, new Date(at(62).getTime() + 1));
    expect(p.refreshRequests()).toBe(2);
    expect(markDuringB).toEqual([at(61).toISOString()]);
    // B presented A's spent token and was refused: expired, still active.
    expect(b).toEqual({ ok: false, reason: 'expired' });
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null, validated_at: EPOCH });
    expect(liveSessions(id)).toEqual([]);
    expect(cliRows(id)).toBe(0);
    expect(cliTokenRevoked(id)).toBe(true);
    expect(lines(info).filter((l) => l.includes('was marked inactive'))).toEqual([]);
    // A's late answer is discarded.
    expect(await first).toEqual({ ok: false, reason: 'expired' });
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, validated_at: EPOCH });
    // A new sign-in works.
    await signIn(['admin'], at(63));
    expect(await ensureValidated(id, at(64))).toMatchObject({ ok: true, user: { active: true, hasRefreshToken: true } });
    expect(await ensureValidated(id, at(63 + 61))).toMatchObject({ ok: true, user: { validatedAt: at(63 + 61).toISOString() } });
  });

  it('the write of an answer fails after the provider rotated: the call rejects, the failure is recorded, and the next refusal is expired', async () => {
    quiet();
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    const restore = failWritesOf('validated_at');
    await expect(ensureValidated(id, at(61))).rejects.toThrow('database is locked');
    restore();
    expect(p.refreshRequests()).toBe(1);
    expect(raw(id)).toMatchObject({ active: 1, refresh_claim_at: null, validated_at: T0.toISOString() });
    expectWrittenAfter(raw(id).refresh_failed_at, at(61));
    // The stored token is the one the provider spent.
    expect(await ensureValidated(id, at(61, 31))).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(2);
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, validated_at: EPOCH });
    expect(liveSessions(id)).toEqual([]);
  });

  it('when recording the failure fails too, the original error is logged by name and code, and the write\'s error propagates', async () => {
    const { error } = quiet();
    const { id, token } = await signIn(['admin']);
    const restoreAnswer = failWritesOf('validated_at', 'the answer could not be written');
    // Once the provider has answered (the claim's own write is done), recording a failure fails too.
    let restoreFailure = () => {};
    afterExchange(async () => { restoreFailure = failWritesOf('refresh_failed_at', 'the failure could not be written'); });
    await expect(ensureValidated(id, at(61))).rejects.toThrow('the failure could not be written');
    restoreAnswer();
    restoreFailure();
    expect(p.refreshRequests()).toBe(1);
    const logged = lines(error);
    expect(logged).toEqual([
      `[auth] The re-check of user ${id} failed after the provider was asked (SqliteError SQLITE_CONSTRAINT_TRIGGER), and recording that failure failed too`,
    ]);
    expect(logged.join('\n')).not.toContain('the answer could not be written');
    expect(logged.join('\n')).not.toContain(token!);
    // The claim stays: the process that takes it over once it is stale records the failure.
    expect(raw(id).refresh_claim_at).toEqual(expect.any(String));
  });

  it('an error before the token is presented releases the claim and records no failure', async () => {
    quiet();
    const { id } = await signIn(['admin']);
    // The stored value cannot be opened, and the write that ends the check fails: it throws before refresh() is called.
    setColumn(id, 'refresh_token_enc', 'not-a-sealed-value');
    const restore = failWritesOf('refresh_token_enc');
    await expect(ensureValidated(id, at(61))).rejects.toThrow('database is locked');
    restore();
    expect(p.refreshRequests()).toBe(0);
    expect(raw(id)).toMatchObject({ refresh_claim_at: null, refresh_failed_at: null, refresh_token_enc: 'not-a-sealed-value', active: 1 });
  });
});

describe('a result that is discarded has no side effects', () => {
  it.each([
    ['refused with no failed attempt (would deactivate)', null],
    ['refused after a failed attempt (would end the check)', '2026-12-01T10:30:00.000Z'],
  ])('a sign-in during an exchange that is then %s: the user stays active with sessions and CLI', async (_name, failedAt) => {
    quiet();
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    setColumn(id, 'refresh_failed_at', failedAt);
    p.revokeRefreshTokens('sub-1');
    let fresh: Awaited<ReturnType<typeof signIn>> | null = null;
    afterExchange(async () => { fresh = await signIn(['admin'], at(61, 5)); });
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { active: true, validatedAt: at(61, 5).toISOString() } });
    expect(raw(id)).toMatchObject({ active: 1, validated_at: at(61, 5).toISOString(), refresh_claim_at: null, refresh_failed_at: null });
    expect(storedRefreshToken(testDb, id)).toBe(fresh!.token);
    expect(liveSessions(id)).toEqual([{ role: 'admin' }]);
    expect(cliRows(id)).toBe(1);
    expect(cliTokenRevoked(id)).toBe(false);
  });

  it('a sign-in during an exchange that then answers with no mapped role: the user stays active with sessions and CLI', async () => {
    quiet();
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    p.setUser({ sub: 'sub-1', roles: ['not-mapped'] });
    afterExchange(async () => { await signIn(['admin'], at(61, 5)); });
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { active: true, role: 'admin' } });
    expect(raw(id)).toMatchObject({ active: 1, validated_at: at(61, 5).toISOString() });
    expect(liveSessions(id)).toEqual([{ role: 'admin' }]);
    expect(cliRows(id)).toBe(1);
    expect(cliTokenRevoked(id)).toBe(false);
  });

  it("a take-over's first owner whose late answer carries another role leaves the sessions and the CLI alone", async () => {
    await useProvider({ rotateRefreshTokens: false });
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    // A's answer will say analyst, and is held back.
    p.setUser({ sub: 'sub-1', roles: ['analyst'] });
    p.tamper({ refreshDelayMs: 1_000 });
    const first = ensureValidated(id, at(61));
    await vi.waitFor(() => expect(p.refreshRequests()).toBe(1), { timeout: 5_000, interval: 5 });
    // B takes the stale claim over; the provider now says admin again: no role change.
    p.setUser({ sub: 'sub-1', roles: ['admin'] });
    expect(await ensureValidated(id, at(62, 1))).toMatchObject({ ok: true, user: { role: 'admin' } });
    expect(await first).toMatchObject({ ok: true, user: { role: 'admin', validatedAt: at(62, 1).toISOString() } });
    expect(raw(id)).toMatchObject({ role: 'admin', validated_at: at(62, 1).toISOString() });
    expect(liveSessions(id)).toEqual([{ role: 'admin' }]);
    expect(cliRows(id)).toBe(1);
    expect(cliTokenRevoked(id)).toBe(false);
  });
});

describe('the end of a check after an inconclusive refusal', () => {
  it('a waiter past the grace period gets expired, so does every later call, until a sign-in', async () => {
    quiet();
    const { id } = await signIn(['admin']);
    sessionsFor(id);
    setColumn(id, 'refresh_failed_at', at(100).toISOString());
    p.revokeRefreshTokens('sub-1');
    afterExchange(() => new Promise((r) => setTimeout(r, 300)));
    const [owner, waiter] = await Promise.all([ensureValidated(id, at(180)), ensureValidated(id, at(180))]);
    expect(owner).toEqual({ ok: false, reason: 'expired' });
    expect(waiter).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(1);
    expect(raw(id)).toMatchObject({ active: 1, validated_at: EPOCH, refresh_token_enc: null });
    expect(await ensureValidated(id, at(181))).toEqual({ ok: false, reason: 'expired' });
    await signIn(['admin'], at(182));
    expect(await ensureValidated(id, at(183))).toMatchObject({ ok: true, user: { active: true } });
  });
});

describe('the edges of the rules', () => {
  it('a check exactly one interval old is due', async () => {
    const { id } = await signIn();
    expect(await ensureValidated(id, at(60))).toMatchObject({ ok: true, user: { validatedAt: at(60).toISOString() } });
    expect(p.refreshRequests()).toBe(1);
  });

  it('a validated_at that does not parse: expired without a token; due with no grace with one', async () => {
    quiet();
    p.tamper({ noRefreshToken: true });
    const plain = await signIn(['admin'], T0, 'sub-2');
    testDb.prepare("UPDATE auth_users SET validated_at = 'not-a-time' WHERE id = ?").run(plain.id);
    expect(await ensureValidated(plain.id, at(1))).toEqual({ ok: false, reason: 'expired' });

    const { id } = await signIn();
    testDb.prepare("UPDATE auth_users SET validated_at = 'not-a-time' WHERE id = ?").run(id);
    const asked = attempts();
    p.down(true);
    expect(await ensureValidated(id, at(1))).toEqual({ ok: false, reason: 'unavailable' });
    expect(asked).toHaveBeenCalledTimes(1);
    p.down(false);
    expect(await ensureValidated(id, at(2))).toMatchObject({ ok: true, user: { validatedAt: at(2).toISOString() } });
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('exactly 30 s after a failure the provider is not asked, and past the grace period the answer comes at once', async () => {
    const { id } = await signIn();
    setColumn(id, 'refresh_failed_at', at(180, -30).toISOString());
    const sleeps = timersSet();
    expect(await ensureValidated(id, at(180))).toEqual({ ok: false, reason: 'unavailable' });
    expect(sleeps).not.toHaveBeenCalled();
    expect(p.refreshRequests()).toBe(0);
    expect(raw(id).refresh_claim_at).toBeNull();
  }, 10_000);

  it('past the grace period with no claim held after a refused claim, the answer comes at once (no wait for nobody)', async () => {
    // A failure mark that does not parse (no process writes one) is the one
    // state where the claim is refused while nobody holds it.
    const { id } = await signIn();
    setColumn(id, 'refresh_failed_at', 'not-a-time');
    const sleeps = timersSet();
    expect(await ensureValidated(id, at(180))).toEqual({ ok: false, reason: 'unavailable' });
    expect(sleeps).not.toHaveBeenCalled();
    expect(p.refreshRequests()).toBe(0);
  }, 10_000);

  it('a live claim seen in the first read, within the grace period: one read, no claim attempt', async () => {
    const { id } = await signIn();
    setColumn(id, 'refresh_claim_at', `${at(61, -5).toISOString()}#0123456789abcdef`);
    const statements = vi.spyOn(testDb, 'prepare');
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true });
    expect(statements.mock.calls.map((c) => String(c[0]).trim().split(/\s+/)[0])).toEqual(['SELECT']);
  });

  it('a waiter keeps waiting when the claim is taken over by another process, and gets its answer', async () => {
    const { id } = await signIn(['admin']);
    setColumn(id, 'refresh_claim_at', `${at(180, -5).toISOString()}#aaaaaaaaaaaaaaaa`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let result: unknown = null;
    const pending = ensureValidated(id, at(180)).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(1_000);
    // Another process takes the claim over (and marks the earlier attempt failed).
    testDb.prepare('UPDATE auth_users SET refresh_claim_at = ?, refresh_failed_at = ? WHERE id = ?')
      .run(`${at(180, 1).toISOString()}#bbbbbbbbbbbbbbbb`, at(180, -5).toISOString(), id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result).toBeNull();
    // Its exchange succeeds.
    testDb.prepare("UPDATE auth_users SET refresh_claim_at = NULL, refresh_failed_at = NULL, validated_at = ?, role = 'operator' WHERE id = ?")
      .run(at(180, 2).toISOString(), id);
    await vi.advanceTimersByTimeAsync(200);
    expect(result).toMatchObject({ ok: true, user: { role: 'operator' } });
    await pending;
  });

  it('past the grace period the unreachable line says requests are refused, with no time in the past', async () => {
    const { warn } = quiet();
    const { id } = await signIn();
    p.down(true);
    expect(await ensureValidated(id, at(180))).toEqual({ ok: false, reason: 'unavailable' });
    expect(lines(warn).filter((l) => l.includes(id))).toEqual([
      `[auth] The provider could not be reached to re-check user ${id}; requests are refused until it answers`,
    ]);
  });
});
