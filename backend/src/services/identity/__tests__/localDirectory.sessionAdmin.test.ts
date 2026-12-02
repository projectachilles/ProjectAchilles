import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));
// Wraps the real revocation so one test can make it fail.
const cliRevoke = vi.hoisted(() => ({ fail: false }));
vi.mock('../../cliSessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cliSessions.js')>();
  return {
    ...actual,
    revokeCliSessions: (userId: string) => {
      if (cliRevoke.fail) throw new Error('boom');
      actual.revokeCliSessions(userId);
    },
  };
});
const { upsertSignedInUser } = await import('../../auth/authUsers.js');
const { createSession, findSession } = await import('../../auth/sessions.js');
const { isCliTokenRevoked } = await import('../../cliSessions.js');
const { localDirectory } = await import('../localDirectory.js');
const { UserNotFoundError } = await import('../directory.js');

const life = { idleMinutes: 30, maxHours: 12 };
const person = (subject: string) =>
  ({ issuer: 'https://idp', subject, name: subject, email: `${subject}@example.org`, oid: null, tid: null });
const future = new Date(Date.now() + 3_600_000).toISOString();

function cliRows(userId: string): void {
  testDb.prepare(`INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at)
    VALUES (?, ?, 'default', 'admin', ?)`).run(`rt-${userId}`, userId, future);
  testDb.prepare(`INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at, user_id)
    VALUES (?, ?, ?, ?)`).run(`dc-${userId}`, `UC-${userId}`, future, userId);
}
const count = (table: string, userId: string) =>
  (testDb.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId) as { n: number }).n;

beforeEach(() => { testDb = createTestDatabase(); cliRevoke.fail = false; });

describe('local directory sessionAdmin', () => {
  it("ends every session of the user and none of another's", async () => {
    const a = upsertSignedInUser(person('a'), 'analyst');
    const b = upsertSignedInUser(person('b'), 'analyst');
    const a1 = createSession({ userId: a.id, role: 'analyst', kind: 'oidc' }, life);
    const a2 = createSession({ userId: a.id, role: 'analyst', kind: 'oidc' }, life);
    const b1 = createSession({ userId: b.id, role: 'analyst', kind: 'oidc' }, life);
    const bg = createSession({ userId: 'break-glass', role: 'admin', kind: 'break_glass' }, life);

    const result = await localDirectory.sessionAdmin!.signOutEverywhere(a.id);

    expect(result).toEqual({ sessions: 2 });
    expect(findSession(a1.cookieValue, life)).toBeNull();
    expect(findSession(a2.cookieValue, life)).toBeNull();
    expect(findSession(b1.cookieValue, life)).not.toBeNull();
    expect(findSession(bg.cookieValue, life)).not.toBeNull();
  });

  it("ends the user's CLI sign-ins", async () => {
    const a = upsertSignedInUser(person('a'), 'analyst');
    const b = upsertSignedInUser(person('b'), 'analyst');
    cliRows(a.id);
    cliRows(b.id);

    await localDirectory.sessionAdmin!.signOutEverywhere(a.id);

    expect(count('cli_refresh_tokens', a.id)).toBe(0);
    expect(count('cli_auth_codes', a.id)).toBe(0);
    expect(isCliTokenRevoked(a.id, Math.floor(Date.now() / 1000))).toBe(true);
    expect(count('cli_refresh_tokens', b.id)).toBe(1);
    expect(isCliTokenRevoked(b.id, Math.floor(Date.now() / 1000))).toBe(false);
  });

  it.each(['ou_nobody', 'break-glass'])('rejects %s, which is no user, and revokes nothing', async (id) => {
    const bg = createSession({ userId: 'break-glass', role: 'admin', kind: 'break_glass' }, life);
    cliRows(id);
    const err = await localDirectory.sessionAdmin!.signOutEverywhere(id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserNotFoundError);
    expect((err as Error).message).toBe('User not found');
    expect(findSession(bg.cookieValue, life)).not.toBeNull();
    expect(count('cli_refresh_tokens', id)).toBe(1);
    expect(isCliTokenRevoked(id, Math.floor(Date.now() / 1000))).toBe(false);
  });

  it('is one transaction', async () => {
    const a = upsertSignedInUser(person('a'), 'analyst');
    const s = createSession({ userId: a.id, role: 'analyst', kind: 'oidc' }, life);
    cliRevoke.fail = true;
    await expect(localDirectory.sessionAdmin!.signOutEverywhere(a.id)).rejects.toThrow('boom');
    expect(findSession(s.cookieValue, life)).not.toBeNull();
  });
});
