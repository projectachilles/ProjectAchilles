import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));
const { upsertSignedInUser, getAuthUser, listAuthUsers, deactivateUserByIdentity } = await import('../authUsers.js');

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

  it('stores the object id and tenant id when present, and no refresh token', () => {
    const a = upsertSignedInUser({ ...ana, oid: 'o1', tid: 't1' }, 'admin', t0);
    expect(testDb.prepare('SELECT oid, tid, refresh_token_enc FROM auth_users WHERE id = ?').get(a.id))
      .toEqual({ oid: 'o1', tid: 't1', refresh_token_enc: null });
  });
});
