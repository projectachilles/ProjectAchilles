import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { configFor, startFakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';

// database.ts works out ~/.projectachilles from os.homedir() when it is
// imported. The home folder it sees is one that does not exist, so nothing
// here can read or write the real data folder. The os module is replaced, not
// the HOME variable: a worker thread has its own copy of the environment,
// which os.homedir() does not read.
const fakeHome = vi.hoisted(() => `${process.env.TMPDIR ?? '/tmp'}/pa-revalidation-claim-home-${process.pid}`);
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => fakeHome;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

// Two connections to one database file stand for two processes. Code run
// inside `as(conn, …)` (and everything it awaits) reads and writes through
// that connection.
const processes = new AsyncLocalStorage<Database.Database>();
let first: Database.Database;
let second: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => processes.getStore() ?? first,
}));

const { initializeTables } = await import('../../agent/database.js');
const {
  upsertSignedInUser, takeRefreshClaim, newRefreshClaim, recordRefreshSuccess, recordRefreshFailure,
  deactivateUserById, clearRefreshToken, releaseRefreshClaim, readClaimedRefreshToken,
} = await import('../authUsers.js');
const { ensureValidated, CLAIM_STALE_MS, RETRY_AFTER_FAILURE_MS } = await import('../revalidation.js');
const { createSession } = await import('../sessions.js');
const { createOidcClient, setSharedOidcClientForTests } = await import('../oidcClient.js');
const { setAuthConfigForTests } = await import('../authConfig.js');

const as = <T>(conn: Database.Database, fn: () => T): T => processes.run(conn, fn);

const T0 = new Date('2026-12-01T10:00:00.000Z');
const at = (minutes: number, seconds = 0, ms = 0) => new Date(T0.getTime() + minutes * 60_000 + seconds * 1000 + ms);
// The cut-offs ensureValidated uses for a claim at `now`.
const cutoffs = (now: Date) => [
  new Date(now.getTime() - CLAIM_STALE_MS).toISOString(),
  new Date(now.getTime() - RETRY_AFTER_FAILURE_MS).toISOString(),
] as const;

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'pa-revalidation-claim-'));
let fileNo = 0;
const originalSecret = process.env.ENCRYPTION_SECRET;

function open(file: string): Database.Database {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

beforeEach(() => {
  process.env.ENCRYPTION_SECRET = 'r'.repeat(40);
  const file = path.join(dir, `agents-${(fileNo += 1)}.db`);
  first = open(file);
  initializeTables(first);
  second = open(file);
});

afterEach(() => {
  first.close();
  second.close();
  if (originalSecret === undefined) delete process.env.ENCRYPTION_SECRET;
  else process.env.ENCRYPTION_SECRET = originalSecret;
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const ana = { issuer: 'https://idp.example', subject: 's1', name: 'Ana', email: '', oid: null, tid: null };
const row = (conn: Database.Database, id: string) => conn.prepare('SELECT * FROM auth_users WHERE id = ?').get(id);

describe('the refresh claim, across two connections to one database', () => {
  it('a claim taken through one connection is refused through the other', () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    const now = at(61);
    const mine = newRefreshClaim(now);
    const theirs = newRefreshClaim(now);
    expect(mine).not.toBe(theirs);
    expect(as(first, () => takeRefreshClaim(id, mine, ...cutoffs(now)))).toMatchObject({ user: { id, refreshClaimAt: mine } });
    expect(as(second, () => takeRefreshClaim(id, theirs, ...cutoffs(now)))).toBeNull();
    expect(row(second, id)).toMatchObject({ refresh_claim_at: mine });
  });

  it('a claim older than 60 s is taken over; one 60 s old or younger is not', () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    const mine = newRefreshClaim(at(61));
    expect(as(first, () => takeRefreshClaim(id, mine, ...cutoffs(at(61))))).not.toBeNull();
    for (const now of [at(61, 59), at(62)]) {
      expect(as(second, () => takeRefreshClaim(id, newRefreshClaim(now), ...cutoffs(now)))).toBeNull();
    }
    const later = at(62, 0, 1);
    const theirs = newRefreshClaim(later);
    expect(as(second, () => takeRefreshClaim(id, theirs, ...cutoffs(later)))).toMatchObject({ user: { refreshClaimAt: theirs } });
    expect(row(first, id)).toMatchObject({ refresh_claim_at: theirs });
  });

  it('a take-over records the earlier attempt as failed at the time of its claim, which does not hold back the take-over itself', () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    const mine = newRefreshClaim(at(61));
    expect(as(first, () => takeRefreshClaim(id, mine, ...cutoffs(at(61))))?.user?.refreshFailedAt).toBeNull();
    // Just past the stale boundary: the failure time it records is 60.001 s old, past the 30 s back-off.
    const later = at(62, 0, 1);
    const taken = as(second, () => takeRefreshClaim(id, newRefreshClaim(later), ...cutoffs(later)));
    expect(taken?.user).toMatchObject({ refreshFailedAt: at(61).toISOString() });
    expect(row(first, id)).toMatchObject({ refresh_failed_at: at(61).toISOString() });
  });

  it('a claim taken when none was held records no failure, and a failure already recorded is kept', () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    expect(as(first, () => takeRefreshClaim(id, newRefreshClaim(at(61)), ...cutoffs(at(61))))?.user?.refreshFailedAt).toBeNull();
    // An older failure, and a stale claim on top of it.
    first.prepare('UPDATE auth_users SET refresh_failed_at = ?, refresh_claim_at = ? WHERE id = ?')
      .run(at(50).toISOString(), `${at(55).toISOString()}#0123456789abcdef`, id);
    const taken = as(second, () => takeRefreshClaim(id, newRefreshClaim(at(61)), ...cutoffs(at(61))));
    expect(taken?.user).toMatchObject({ refreshFailedAt: at(50).toISOString() });
  });

  it('the token is read only under the claim: a sign-in through the other connection after the claim leaves nothing to present', () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    const mine = newRefreshClaim(at(61));
    as(first, () => takeRefreshClaim(id, mine, ...cutoffs(at(61))));
    expect(as(first, () => readClaimedRefreshToken(id, mine))).toEqual({ token: 'token-1' });
    // The other process signs the user in: a new token, the claim cleared.
    as(second, () => upsertSignedInUser(ana, 'admin', at(61, 1), 'token-of-the-sign-in'));
    expect(as(first, () => readClaimedRefreshToken(id, mine))).toBeNull();
  });

  it('a claim taken on a row whose role is not one of the four is reported as taken, with no user', () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    first.prepare("UPDATE auth_users SET role = 'superuser' WHERE id = ?").run(id);
    const mine = newRefreshClaim(at(61));
    expect(as(first, () => takeRefreshClaim(id, mine, ...cutoffs(at(61))))).toEqual({ user: null });
    expect(row(second, id)).toMatchObject({ refresh_claim_at: mine });
    expect(as(second, () => releaseRefreshClaim(id, mine))).toBe(true);
  });

  it('is not taken within 30 s of a failed attempt, by either connection', () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    const mine = newRefreshClaim(at(61));
    as(first, () => takeRefreshClaim(id, mine, ...cutoffs(at(61))));
    expect(as(first, () => recordRefreshFailure(id, mine, at(61)))).toBe(true);
    expect(as(second, () => takeRefreshClaim(id, newRefreshClaim(at(61, 29)), ...cutoffs(at(61, 29))))).toBeNull();
    expect(as(second, () => takeRefreshClaim(id, newRefreshClaim(at(61, 31)), ...cutoffs(at(61, 31))))).not.toBeNull();
  });

  it("after a take-over the first owner's writes change no row, and nothing of its result is stored", () => {
    const { id } = as(first, () => upsertSignedInUser(ana, 'admin', T0, 'token-1'));
    const mine = newRefreshClaim(at(61));
    const claimed = as(first, () => takeRefreshClaim(id, mine, ...cutoffs(at(61))));
    expect(claimed).not.toBeNull();
    const later = at(62, 1);
    const theirs = newRefreshClaim(later);
    expect(as(second, () => takeRefreshClaim(id, theirs, ...cutoffs(later)))).not.toBeNull();
    const before = row(second, id);

    expect(as(first, () => recordRefreshSuccess(id, mine, at(61, 5), 'analyst', 'token-from-the-late-answer'))).toBe(false);
    expect(as(first, () => recordRefreshFailure(id, mine, at(61, 5)))).toBe(false);
    expect(as(first, () => deactivateUserById(id, mine))).toBe(false);
    expect(as(first, () => clearRefreshToken(id, mine))).toBe(false);
    expect(as(first, () => releaseRefreshClaim(id, mine))).toBe(false);
    expect(row(second, id)).toEqual(before);

    // The owner of the claim writes.
    expect(as(second, () => recordRefreshSuccess(id, theirs, later, 'operator', null))).toBe(true);
    expect(row(first, id)).toMatchObject({ role: 'operator', validated_at: later.toISOString(), refresh_claim_at: null });
  });
});

describe('ensureValidated in two processes', () => {
  let p: FakeProvider;
  afterEach(async () => {
    setSharedOidcClientForTests(null);
    setAuthConfigForTests(null);
    await p.close();
  });

  it("a take-over's result stays, and the first exchange's late answer is discarded", async () => {
    // No rotation: both exchanges present the same token and both succeed at the provider.
    p = await startFakeProvider({ rotateRefreshTokens: false });
    const config = configFor(p);
    setAuthConfigForTests(config);
    const client = createOidcClient(config);
    setSharedOidcClientForTests(client);
    p.setUser({ sub: 's1', roles: ['admin'] });
    const { url, tx } = await client.beginSignIn('/');
    const who = await client.completeSignIn(new URL(await p.authorize(url)), tx);
    const { id } = as(first, () => upsertSignedInUser(who, 'admin', T0, who.refreshToken));
    as(first, () => createSession({ userId: id, role: 'admin', kind: 'oidc' }, { idleMinutes: 600, maxHours: 720 }, T0));

    // Process one claims and asks the provider; its answer (role admin) is held back.
    p.tamper({ refreshDelayMs: 1_000 });
    const one = as(first, () => ensureValidated(id, at(61)));
    await vi.waitFor(() => expect(p.refreshRequests()).toBe(1), { timeout: 5_000, interval: 5 });

    // Process two, 61 s later, takes the stale claim over; the provider now says operator.
    p.setUser({ sub: 's1', roles: ['operator'] });
    const two = await as(second, () => ensureValidated(id, at(62, 1)));
    expect(two).toMatchObject({ ok: true, user: { role: 'operator', validatedAt: at(62, 1).toISOString() } });

    // Process one's answer arrives: its write changes nothing, and it answers from the row.
    expect(await one).toMatchObject({ ok: true, user: { role: 'operator', validatedAt: at(62, 1).toISOString() } });
    expect(p.refreshRequests()).toBe(2);
    expect(row(first, id)).toMatchObject({ role: 'operator', validated_at: at(62, 1).toISOString(), refresh_claim_at: null, refresh_failed_at: null });
    expect(first.prepare('SELECT role FROM auth_sessions WHERE user_id = ?').all(id)).toEqual([{ role: 'operator' }]);
  });
});
