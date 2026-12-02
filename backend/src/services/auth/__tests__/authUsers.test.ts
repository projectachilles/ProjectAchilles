import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));
const {
  upsertSignedInUser, getAuthUser, listAuthUsers, deactivateUserByIdentity,
  readRefreshToken, REFRESH_TOKEN_MAX_BYTES, resetRefreshTokenNoticesForTests, getStoredRoleByIdentity,
} = await import('../authUsers.js');

const ana = { issuer: 'https://idp', subject: 's1', name: 'Ana', email: 'ana@example.org', oid: null, tid: null };
const t0 = new Date('2026-12-01T10:00:00.000Z');
const t1 = new Date('2026-12-01T10:05:00.000Z');

beforeEach(() => { testDb = createTestDatabase(); });

describe('auth users', () => {
  it('creates a user with an ou_ id', () =>
    expect(upsertSignedInUser(ana, 'admin', t0).id).toMatch(/^ou_[A-Za-z0-9_-]{22}$/));

  it('finds the same person by issuer and subject, and takes the new name, email and role', () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    const b = upsertSignedInUser({ ...ana, name: 'Ana R.', email: 'new@example.org' }, 'analyst', t1);
    expect(b).toMatchObject({ id: a.id, name: 'Ana R.', email: 'new@example.org', role: 'analyst',
      firstSeenAt: t0.toISOString(), lastSeenAt: t1.toISOString(), validatedAt: t1.toISOString(), active: true });
  });

  it('never matches by email, and never across issuers', () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    expect(upsertSignedInUser({ ...ana, subject: 's2' }, 'admin', t0).id).not.toBe(a.id);
    expect(upsertSignedInUser({ ...ana, issuer: 'https://other' }, 'admin', t0).id).not.toBe(a.id);
  });

  it('makes an inactive user active again on sign-in', () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    testDb.prepare('UPDATE auth_users SET active = 0 WHERE id = ?').run(a.id);
    expect(getAuthUser(a.id)?.active).toBe(false);
    expect(upsertSignedInUser(ana, 'admin', t1).active).toBe(true);
  });

  it('gives null for an unknown id and lists users by first sign-in', () => {
    expect(getAuthUser('ou_missing')).toBeNull();
    const a = upsertSignedInUser(ana, 'admin', t0);
    const b = upsertSignedInUser({ ...ana, subject: 's2' }, 'explorer', t1);
    expect(listAuthUsers().map((u) => u.id)).toEqual([a.id, b.id]);
  });

  it('leaves out a stored unknown role, and getAuthUser gives null for it', () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    const b = upsertSignedInUser({ ...ana, subject: 's2' }, 'analyst', t0);
    testDb.prepare("UPDATE auth_users SET role = 'superuser' WHERE id = ?").run(a.id);
    expect(getAuthUser(a.id)).toBeNull();
    expect(listAuthUsers().map((u) => u.id)).toEqual([b.id]);
  });

  it('trims name and email, caps each at 320 characters, and stores empty text when absent', () => {
    const long = 'x'.repeat(400);
    const a = upsertSignedInUser({ ...ana, name: `  ${long}  `, email: '  a@b.org  ' }, 'admin', t0);
    expect(a.name).toBe('x'.repeat(320));
    expect(a.email).toBe('a@b.org');
    const b = upsertSignedInUser({ ...ana, subject: 's2', name: null, email: undefined } as never, 'admin', t0);
    expect(b).toMatchObject({ name: '', email: '' });
    const c = upsertSignedInUser({ ...ana, subject: 's3', email: long }, 'admin', t0);
    expect(c.email).toHaveLength(320);
  });

  it('cannot create two rows for two sign-ins of the same person at the same moment', () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    const b = upsertSignedInUser(ana, 'admin', t0);
    expect(b.id).toBe(a.id);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM auth_users').get()).toEqual({ n: 1 });
  });

  it('refuses an empty issuer or subject and stores nothing', () => {
    for (const who of [{ ...ana, issuer: '' }, { ...ana, subject: '' }, { ...ana, subject: '   ' }, { ...ana, issuer: ' ' }]) {
      expect(() => upsertSignedInUser(who, 'admin', t0)).toThrow();
    }
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM auth_users').get()).toEqual({ n: 0 });
  });

  it('deactivates a user by issuer and subject and returns the id, or null when there is no such user', () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    const b = upsertSignedInUser({ ...ana, subject: 's2' }, 'admin', t0);
    expect(deactivateUserByIdentity('https://other', 's1')).toBeNull();
    expect(deactivateUserByIdentity(ana.issuer, 'nobody')).toBeNull();
    expect(getAuthUser(a.id)?.active).toBe(true);
    expect(deactivateUserByIdentity(ana.issuer, 's1')).toBe(a.id);
    expect(getAuthUser(a.id)?.active).toBe(false);
    expect(getAuthUser(b.id)?.active).toBe(true);
    // A later sign-in makes the row active again.
    expect(upsertSignedInUser(ana, 'analyst', t1)).toMatchObject({ id: a.id, active: true, role: 'analyst' });
  });

  it('stores the object id and tenant id when present, and no refresh token when none is given', () => {
    const a = upsertSignedInUser({ ...ana, oid: 'o1', tid: 't1' }, 'admin', t0);
    expect(testDb.prepare('SELECT oid, tid, refresh_token_enc FROM auth_users WHERE id = ?').get(a.id))
      .toEqual({ oid: 'o1', tid: 't1', refresh_token_enc: null });
    expect(a).toMatchObject({ hasRefreshToken: false, refreshClaimAt: null, refreshFailedAt: null });
  });
});

describe('the refresh token on the user row', () => {
  const original = process.env.ENCRYPTION_SECRET;
  const TOKEN = 'refresh-token-value-0123456789';
  let warn: MockInstance<typeof console.warn>;
  const stored = (id: string) =>
    (testDb.prepare('SELECT refresh_token_enc FROM auth_users WHERE id = ?').get(id) as { refresh_token_enc: string | null }).refresh_token_enc;
  const logged = () => warn.mock.calls.map((c) => c.join(' ')).join('\n');

  beforeEach(() => {
    process.env.ENCRYPTION_SECRET = 'r'.repeat(40);
    resetRefreshTokenNoticesForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (original === undefined) delete process.env.ENCRYPTION_SECRET;
    else process.env.ENCRYPTION_SECRET = original;
  });

  it('names the longest token it stores, in bytes', () => expect(REFRESH_TOKEN_MAX_BYTES).toBe(6000));

  it('stores the token sealed, not as it is, and reads it back', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    const value = stored(a.id);
    expect(value).toEqual(expect.any(String));
    expect(value).not.toBe(TOKEN);
    expect(value).not.toContain(TOKEN);
    expect(a.hasRefreshToken).toBe(true);
    expect(getAuthUser(a.id)?.hasRefreshToken).toBe(true);
    expect(readRefreshToken(a.id)).toBe(TOKEN);
  });

  it('keeps the id of an existing row and seals for it on a second sign-in', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, 'first-token');
    const b = upsertSignedInUser(ana, 'admin', t1, 'second-token');
    expect(b.id).toBe(a.id);
    expect(readRefreshToken(a.id)).toBe('second-token');
  });

  it('a sign-in with no refresh token clears the stored one', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    const b = upsertSignedInUser(ana, 'admin', t1);
    expect(b.hasRefreshToken).toBe(false);
    expect(stored(a.id)).toBeNull();
    expect(readRefreshToken(a.id)).toBeNull();
  });

  it('reads null for an unknown user and for a user with no token', () => {
    expect(readRefreshToken('ou_missing')).toBeNull();
    const a = upsertSignedInUser(ana, 'admin', t0);
    expect(readRefreshToken(a.id)).toBeNull();
    expect(logged()).toBe('');
  });

  it('reads a value sealed for another user as null, clears it, and logs the user id once', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    const b = upsertSignedInUser({ ...ana, subject: 's2' }, 'admin', t0, 'bo-token');
    testDb.prepare('UPDATE auth_users SET refresh_token_enc = ? WHERE id = ?').run(stored(b.id), a.id);
    expect(readRefreshToken(a.id)).toBeNull();
    expect(stored(a.id)).toBeNull();
    expect(getAuthUser(a.id)?.hasRefreshToken).toBe(false);
    expect(readRefreshToken(b.id)).toBe('bo-token');
    // Garbage too; the line is written once per process.
    testDb.prepare("UPDATE auth_users SET refresh_token_enc = 'not-sealed' WHERE id = ?").run(a.id);
    expect(readRefreshToken(a.id)).toBeNull();
    expect(stored(a.id)).toBeNull();
    const lines = warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('could not be opened'));
    expect(lines).toHaveLength(1);
    // It names the user, and says a changed secret would hit every user and that later failures go unlogged.
    expect(lines[0]).toBe(`[auth] The stored refresh token of user ${a.id} could not be opened and was cleared: `
      + 'that user is checked again only when they sign in. If ENCRYPTION_SECRET changed, this applies to every user. '
      + 'Further failures in this process are not logged.');
    expect(logged()).not.toContain(TOKEN);
    expect(logged()).not.toContain('bo-token');
  });

  it('reads null after ENCRYPTION_SECRET changes, and clears the value', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    process.env.ENCRYPTION_SECRET = 's'.repeat(40);
    expect(readRefreshToken(a.id)).toBeNull();
    expect(stored(a.id)).toBeNull();
  });

  it('does not store a token longer than 6000 bytes, clears an older one, and logs once without the token', () => {
    const long = 'L'.repeat(6001);
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    const b = upsertSignedInUser(ana, 'admin', t1, long);
    expect(b.hasRefreshToken).toBe(false);
    expect(stored(a.id)).toBeNull();
    upsertSignedInUser({ ...ana, subject: 's2' }, 'admin', t1, long);
    const lines = warn.mock.calls.map((c) => c.join(' '))
      .filter((l) => l.includes('A refresh token longer than 6000 bytes was not stored: that user is checked only when they sign in'));
    expect(lines).toHaveLength(1);
    expect(logged()).not.toContain(long.slice(0, 100));
    // 6000 ASCII characters (6000 bytes) exactly is stored and read back.
    const c = upsertSignedInUser({ ...ana, subject: 's3' }, 'admin', t1, 'x'.repeat(6000));
    expect(readRefreshToken(c.id)).toBe('x'.repeat(6000));
  });

  it('counts UTF-8 bytes: 2001 three-byte characters (6003 bytes) are not stored, and say so', () => {
    const wide = '€'.repeat(2001);
    expect(Buffer.byteLength(wide, 'utf8')).toBe(6003);
    const a = upsertSignedInUser(ana, 'admin', t0, wide);
    expect(a.hasRefreshToken).toBe(false);
    expect(stored(a.id)).toBeNull();
    const lines = warn.mock.calls.map((c) => c.join(' '));
    expect(lines.filter((l) => l.includes('longer than 6000 bytes was not stored'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('could not be opened'))).toHaveLength(0);
  });

  it('a deactivated user keeps no refresh token, refresh claim or last failure', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    const b = upsertSignedInUser({ ...ana, subject: 's2' }, 'admin', t0, 'bo-token');
    testDb.prepare('UPDATE auth_users SET refresh_claim_at = ?, refresh_failed_at = ?')
      .run(t0.toISOString(), t0.toISOString());
    expect(deactivateUserByIdentity(ana.issuer, ana.subject)).toBe(a.id);
    expect(readRefreshToken(a.id)).toBeNull();
    expect(getAuthUser(a.id)).toMatchObject({ active: false, hasRefreshToken: false, refreshClaimAt: null, refreshFailedAt: null });
    expect(stored(a.id)).toBeNull();
    // Another user's row is untouched.
    expect(readRefreshToken(b.id)).toBe('bo-token');
    expect(getAuthUser(b.id)).toMatchObject({ refreshClaimAt: t0.toISOString(), refreshFailedAt: t0.toISOString() });
  });

  it('reads the stored role as it is, even one that is not one of the four', () => {
    const a = upsertSignedInUser(ana, 'admin', t0);
    expect(getStoredRoleByIdentity(ana.issuer, ana.subject)).toEqual({ id: a.id, role: 'admin' });
    testDb.prepare("UPDATE auth_users SET role = 'superuser' WHERE id = ?").run(a.id);
    expect(getStoredRoleByIdentity(ana.issuer, ana.subject)).toEqual({ id: a.id, role: 'superuser' });
    expect(getStoredRoleByIdentity(ana.issuer, 'nobody')).toBeNull();
  });

  it('never returns the token or the sealed value from getAuthUser or listAuthUsers', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    const sealedValue = stored(a.id)!;
    for (const out of [JSON.stringify(getAuthUser(a.id)), JSON.stringify(listAuthUsers()),
      JSON.stringify(getStoredRoleByIdentity(ana.issuer, ana.subject)), JSON.stringify(upsertSignedInUser(ana, 'admin', t1, TOKEN))]) {
      expect(out).not.toContain(TOKEN);
      expect(out).not.toContain(sealedValue);
      expect(out).not.toContain(stored(a.id)!);
    }
  });

  it('a sign-in clears the refresh claim and the last failure', () => {
    const a = upsertSignedInUser(ana, 'admin', t0, TOKEN);
    testDb.prepare('UPDATE auth_users SET refresh_claim_at = ?, refresh_failed_at = ? WHERE id = ?')
      .run(t0.toISOString(), t0.toISOString(), a.id);
    expect(getAuthUser(a.id)).toMatchObject({ refreshClaimAt: t0.toISOString(), refreshFailedAt: t0.toISOString() });
    expect(listAuthUsers()[0]).toMatchObject({ refreshClaimAt: t0.toISOString(), refreshFailedAt: t0.toISOString() });
    expect(upsertSignedInUser(ana, 'admin', t1, TOKEN)).toMatchObject({ refreshClaimAt: null, refreshFailedAt: null });
    expect(testDb.prepare('SELECT refresh_claim_at, refresh_failed_at FROM auth_users WHERE id = ?').get(a.id))
      .toEqual({ refresh_claim_at: null, refresh_failed_at: null });
  });

  it('writes nothing when sealing fails', () => {
    upsertSignedInUser(ana, 'admin', t0, TOKEN);
    const before = testDb.prepare('SELECT * FROM auth_users').all();
    delete process.env.ENCRYPTION_SECRET;
    expect(() => upsertSignedInUser({ ...ana, name: 'Changed' }, 'analyst', t1, 'another')).toThrow();
    expect(() => upsertSignedInUser({ ...ana, subject: 'new' }, 'analyst', t1, 'another')).toThrow();
    expect(testDb.prepare('SELECT * FROM auth_users').all()).toEqual(before);
  });
});
