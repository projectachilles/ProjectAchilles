import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));
// The CLI user is checked with the provider; each test says what that check answers.
const ensureValidated = vi.hoisted(() => vi.fn());
vi.mock('../../auth/revalidation.js', () => ({ ensureValidated }));
const { upsertSignedInUser, deactivateUserByIdentity } = await import('../../auth/authUsers.js');
const { localDirectory } = await import('../localDirectory.js');

const ana = { issuer: 'https://idp', subject: 's1', name: 'Ana', email: 'ana@example.org', oid: null, tid: null };
const t0 = new Date('2026-12-01T10:00:00.000Z');
const t1 = new Date('2026-12-01T10:05:00.000Z');

beforeEach(() => { testDb = createTestDatabase(); ensureValidated.mockReset(); });

describe('local directory', () => {
  it('answers a user by id and rejects an unknown one', async () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    await expect(localDirectory.getUser(a.id)).resolves.toEqual({ id: a.id, name: 'Ana', email: 'ana@example.org' });
    await expect(localDirectory.getUser('ou_missing')).rejects.toThrow();
  });

  it('lists users in the shape the Users page reads', async () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    expect(await localDirectory.listUsers()).toEqual([{ id: a.id, firstName: 'Ana', lastName: null,
      email: 'ana@example.org', imageUrl: '', role: 'admin', lastActiveAt: t0.getTime(), createdAt: t0.getTime(), active: true }]);
  });

  it('lists the last sign-in as the last activity, and no email as null', async () => {
    const a = upsertSignedInUser({ ...ana, email: '' }, 'admin', t0);
    upsertSignedInUser({ ...ana, email: '' }, 'admin', t1);
    expect(await localDirectory.listUsers()).toMatchObject([
      { id: a.id, email: null, lastActiveAt: t1.getTime(), createdAt: t0.getTime() },
    ]);
  });

  it('lists a user the provider no longer allows as inactive', async () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    deactivateUserByIdentity(ana.issuer, ana.subject);
    expect(await localDirectory.listUsers()).toMatchObject([{ id: a.id, active: false }]);
  });

  it('has no user administration', () => {
    expect(localDirectory.userAdmin).toBeNull();
  });
});

describe('local directory: the user behind a CLI session', () => {
  const addCliSession = (userId: string) => testDb.prepare(`INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at)
    VALUES (?, ?, 'default', 'admin', '2099-01-01T00:00:00.000Z')`).run(`h-${userId}`, userId);
  const cliSessions = (userId: string) =>
    (testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n;
  const revoked = (userId: string) =>
    testDb.prepare('SELECT revoked_at FROM cli_session_revocations WHERE user_id = ?').get(userId);
  const row = (over: Record<string, unknown> = {}) => ({ id: 'ou_1', name: 'Ana', email: 'ana@example.org', role: 'operator', active: true, ...over });

  it("answers with the role, email and name of the user's row once the provider vouches for them", async () => {
    ensureValidated.mockResolvedValue({ ok: true, user: row() });
    await expect(localDirectory.loadActiveCliUser('ou_1', 'org_x')).resolves.toEqual({
      role: 'operator', email: 'ana@example.org', displayName: 'Ana',
    });
    expect(ensureValidated).toHaveBeenCalledExactlyOnceWith('ou_1');
    ensureValidated.mockResolvedValue({ ok: true, user: row({ name: '', email: '' }) });
    await expect(localDirectory.loadActiveCliUser('ou_1', null)).resolves.toEqual({
      role: 'operator', email: undefined, displayName: undefined,
    });
  });

  it('ends the CLI sessions of a user whose sign-in could not be confirmed (expired), 401 with a sign-in-again sentence', async () => {
    addCliSession('ou_1');
    addCliSession('ou_2');
    ensureValidated.mockResolvedValue({ ok: false, reason: 'expired' });
    await expect(localDirectory.loadActiveCliUser('ou_1', null)).rejects.toMatchObject({
      statusCode: 401, message: 'Your sign-in could not be confirmed. Sign in to the console again, then run achilles login.',
    });
    expect(cliSessions('ou_1')).toBe(0);
    expect(revoked('ou_1')).toBeDefined();
    expect(cliSessions('ou_2')).toBe(1);
  });

  it('answers a check that throws as an unreachable provider (503), ends nothing, and logs no message text', async () => {
    addCliSession('ou_1');
    const err = Object.assign(new Error('database is locked while storing secret-refresh-token'), { code: 'SQLITE_BUSY' });
    ensureValidated.mockRejectedValue(err);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(localDirectory.loadActiveCliUser('ou_1', null)).rejects.toMatchObject({
        statusCode: 503, message: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
      });
      expect(cliSessions('ou_1')).toBe(1);
      expect(revoked('ou_1')).toBeUndefined();
      const logged = error.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toContain('ou_1');
      expect(logged).toContain('Error SQLITE_BUSY');
      expect(logged).not.toContain('secret-refresh-token');
      expect(logged).not.toContain('database is locked');
    } finally {
      error.mockRestore();
    }
  });

  it.each(['unknown', 'inactive'])('ends the CLI sessions of a user the provider no longer vouches for (%s), 401', async (reason) => {
    addCliSession('ou_1');
    addCliSession('ou_2');
    ensureValidated.mockResolvedValue({ ok: false, reason });
    await expect(localDirectory.loadActiveCliUser('ou_1', null)).rejects.toMatchObject({
      statusCode: 401, message: 'This account can no longer sign in',
    });
    expect(cliSessions('ou_1')).toBe(0);
    expect(revoked('ou_1')).toBeDefined();
    expect(cliSessions('ou_2')).toBe(1);
  });

  it('answers 503 and ends nothing when the provider cannot be reached', async () => {
    addCliSession('ou_1');
    ensureValidated.mockResolvedValue({ ok: false, reason: 'unavailable' });
    await expect(localDirectory.loadActiveCliUser('ou_1', null)).rejects.toMatchObject({
      statusCode: 503, message: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
    });
    expect(cliSessions('ou_1')).toBe(1);
    expect(revoked('ou_1')).toBeUndefined();
  });
});
