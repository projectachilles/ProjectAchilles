import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));
const { upsertSignedInUser, deactivateUserByIdentity } = await import('../../auth/authUsers.js');
const { localDirectory } = await import('../localDirectory.js');

const ana = { issuer: 'https://idp', subject: 's1', name: 'Ana', email: 'ana@example.org', oid: null, tid: null };
const t0 = new Date('2026-12-01T10:00:00.000Z');
const t1 = new Date('2026-12-01T10:05:00.000Z');

beforeEach(() => { testDb = createTestDatabase(); });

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

  it('has no user administration, and no CLI sign-in yet', async () => {
    expect(localDirectory.userAdmin).toBeNull();
    await expect(localDirectory.loadActiveCliUser('ou_1', null)).rejects.toMatchObject({ statusCode: 503 });
  });
});
