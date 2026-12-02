import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';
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
} = await import('../revalidation.js');
const { upsertSignedInUser, getAuthUser, readRefreshToken, deactivateUserByIdentity, resetRefreshTokenNoticesForTests } =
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
    const started = Date.now();
    expect(await ensureValidated(id, at(120))).toEqual({ ok: false, reason: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(WAIT_POLL_MS);
    expect(p.refreshRequests()).toBe(0);
    expect(raw(id).refresh_claim_at).toBeNull();
  });

  it('due, and another holds the claim: ok on the row as it is within the grace period, no wait, no request', async () => {
    const { id } = await signIn();
    const held = `${at(61, -5).toISOString()}#0123456789abcdef`;
    setColumn(id, 'refresh_claim_at', held);
    const before = raw(id);
    const started = Date.now();
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { id, role: 'admin' } });
    expect(Date.now() - started).toBeLessThan(WAIT_POLL_MS);
    expect(raw(id)).toEqual(before);
    expect(p.refreshRequests()).toBe(0);
  });

  it('due past the grace period while another holds the claim: polls for at most 5 s, then unavailable, and leaves no timer', async () => {
    const { id } = await signIn();
    setColumn(id, 'refresh_claim_at', `${at(180, -5).toISOString()}#0123456789abcdef`);
    const before = raw(id);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const read = vi.spyOn(testDb, 'prepare');
    let result: unknown = null;
    const pending = ensureValidated(id, at(180)).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(WAIT_MAX_MS - 100);
    expect(result).toBeNull();
    // It read the row again while waiting, about every 100 ms.
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(40);
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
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
    const stored = readRefreshToken(id);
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
    expect(readRefreshToken(id)).toBe(token);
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
    expect(raw(id).refresh_failed_at).toBe(at(61).toISOString());
    // 31 s later the spent token is presented and refused.
    expect(await ensureValidated(id, at(61, 31))).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(2);
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null, validated_at: T0.toISOString() });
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
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { id, refreshFailedAt: at(61).toISOString(), refreshClaimAt: null } });
    expect(raw(id)).toMatchObject({ refresh_failed_at: at(61).toISOString(), refresh_claim_at: null, validated_at: T0.toISOString() });
    expect(raw(id).refresh_token_enc).toBe(sealedBefore);
    expect(readRefreshToken(id)).toBe(token);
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
    p.down(true);
    // 1,000 other users, each with a failed attempt of their own: the set is full.
    for (let i = 0; i < 1000; i += 1) {
      const other = upsertSignedInUser(
        { issuer: p.issuer, subject: `other-${i}`, name: '', email: '', oid: null, tid: null }, 'admin', T0, `rt-other-${i}`,
      );
      expect(await ensureValidated(other.id, at(61))).toMatchObject({ ok: true });
    }
    expect(lines(warn).filter((l) => l.includes('could not be reached to re-check'))).toHaveLength(1000);
    await ensureValidated(id, at(61));
    expect(lines(warn).filter((l) => l.includes('could not be reached to re-check'))).toHaveLength(1000);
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

  it('a stored token that cannot be opened: the claim released, no request, and the no-token rule applies', async () => {
    quiet();
    const { id } = await signIn();
    setColumn(id, 'refresh_token_enc', 'not-a-sealed-value');
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true, user: { hasRefreshToken: false, refreshClaimAt: null } });
    expect(raw(id)).toMatchObject({ refresh_token_enc: null, refresh_claim_at: null, validated_at: T0.toISOString(), active: 1 });
    expect(p.refreshRequests()).toBe(0);
    expect(await ensureValidated(id, at(12 * 60))).toEqual({ ok: false, reason: 'expired' });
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
    const next = Date.now();
    expect(await ensureValidated(id, at(180, 10))).toEqual({ ok: false, reason: 'unavailable' });
    expect(Date.now() - next).toBeLessThan(WAIT_POLL_MS);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('the provider returns: the next call after 30 s validates and clears the failure mark', async () => {
    quiet();
    const { id } = await signIn();
    const asked = attempts();
    p.down(true);
    expect(await ensureValidated(id, at(61))).toMatchObject({ ok: true });
    p.down(false);
    expect(await ensureValidated(id, at(61, 20))).toMatchObject({ ok: true, user: { refreshFailedAt: at(61).toISOString() } });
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    p.tamper({ refreshDelayMs: 30_000 });
    let first: unknown = null;
    const pending = ensureValidated(id, at(61)).then((r) => { first = r; });
    await vi.waitFor(() => expect(p.refreshRequests()).toBe(1), { timeout: 5_000, interval: 5 });
    await vi.advanceTimersByTimeAsync(24_900);
    expect(first).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(first).toMatchObject({ ok: true });
    expect(raw(id)).toMatchObject({ refresh_failed_at: at(61).toISOString(), refresh_claim_at: null, active: 1 });
    // The provider's answer goes out at 30 s, to nobody.
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();

    expect(await ensureValidated(id, at(61, 31))).toEqual({ ok: false, reason: 'expired' });
    expect(p.refreshRequests()).toBe(2);
    expect(raw(id)).toMatchObject({ active: 1, refresh_token_enc: null, refresh_claim_at: null, refresh_failed_at: null });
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
    expect(readRefreshToken(id)).toBe(fresh.token);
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
    secrets.push(readRefreshToken(a.id)!, raw(a.id).refresh_token_enc!);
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
