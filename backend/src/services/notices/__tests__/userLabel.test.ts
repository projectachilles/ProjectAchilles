import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));

const { mockGetUser } = vi.hoisted(() => ({ mockGetUser: vi.fn() }));
vi.mock('@clerk/express', () => ({ clerkClient: { users: { getUser: mockGetUser } } }));

const { resolveUserLabel, formatUserLabel, resetUserLabelCache, isUserId } = await import('../userLabel.js');
const { upsertSignedInUser } = await import('../../auth/authUsers.js');
const { localDirectory } = await import('../../identity/localDirectory.js');
const { setIdentityDirectoryForTests } = await import('../../identity/directory.js');

const jane = {
  firstName: 'Jane',
  lastName: 'Doe',
  primaryEmailAddressId: 'e2',
  emailAddresses: [
    { id: 'e1', emailAddress: 'old@x.io' },
    { id: 'e2', emailAddress: 'jane@x.io' },
  ],
};

beforeEach(() => {
  mockGetUser.mockReset();
  resetUserLabelCache();
});

describe('formatUserLabel', () => {
  it('name and primary email', () => {
    expect(formatUserLabel(jane, 'id')).toBe('Jane Doe (jane@x.io)');
  });
  it('email only, username only, nothing', () => {
    expect(formatUserLabel({ emailAddresses: [{ id: 'a', emailAddress: 'a@x.io' }] }, 'id')).toBe('a@x.io');
    expect(formatUserLabel({ username: 'jdoe' }, 'id')).toBe('jdoe');
    expect(formatUserLabel({}, 'user_1')).toBe('user_1');
  });
});

describe('resolveUserLabel', () => {
  it('looks the user up in Clerk', async () => {
    mockGetUser.mockResolvedValue(jane);
    expect(await resolveUserLabel('user_39yw')).toBe('Jane Doe (jane@x.io)');
    expect(mockGetUser).toHaveBeenCalledWith('user_39yw');
  });

  it('caches successful lookups for an hour', async () => {
    mockGetUser.mockResolvedValue(jane);
    const t0 = 1_000_000;
    await resolveUserLabel('user_1', t0);
    await resolveUserLabel('user_1', t0 + 59 * 60_000);
    expect(mockGetUser).toHaveBeenCalledTimes(1);
    await resolveUserLabel('user_1', t0 + 61 * 60_000);
    expect(mockGetUser).toHaveBeenCalledTimes(2);
  });

  it('falls back to the id when Clerk fails, and does not cache the failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockGetUser.mockRejectedValueOnce(new Error('Not Found'));
    expect(await resolveUserLabel('user_gone')).toBe('user_gone');
    mockGetUser.mockResolvedValueOnce(jane);
    expect(await resolveUserLabel('user_gone')).toBe('Jane Doe (jane@x.io)');
    warn.mockRestore();
  });

  it('gives up after 3 seconds', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockGetUser.mockReturnValue(new Promise(() => {}));
    const p = resolveUserLabel('user_slow');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p).toBe('user_slow');
    vi.useRealTimers();
    warn.mockRestore();
  });

  it('does not call Clerk for ids that are not Clerk user ids', async () => {
    expect(await resolveUserLabel('alice')).toBe('alice');
    expect(await resolveUserLabel('')).toBe('');
    expect(mockGetUser).not.toHaveBeenCalled();
  });
});

describe('isUserId', () => {
  it('accepts Clerk and OIDC user ids and nothing else', () => {
    expect(isUserId('user_1')).toBe(true);
    expect(isUserId('ou_1')).toBe(true);
    for (const id of ['ak_1', 'system', 'jane@x.io', '', 'alice']) expect(isUserId(id)).toBe(false);
  });
});

describe('resolveUserLabel for OIDC users', () => {
  const who = { issuer: 'https://idp', subject: 's1', name: 'Ana', email: 'ana@example.org', oid: null, tid: null };
  const t0 = new Date('2026-12-01T10:00:00.000Z');
  beforeEach(() => {
    testDb = createTestDatabase();
    setIdentityDirectoryForTests(localDirectory);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { setIdentityDirectoryForTests(null); vi.restoreAllMocks(); });

  it('shows the name (with the email) of an ou_ user', async () => {
    const u = upsertSignedInUser(who, 'admin', t0);
    expect(u.id.startsWith('ou_')).toBe(true);
    expect(await resolveUserLabel(u.id)).toBe('Ana (ana@example.org)');
  });
  it('shows the email when the name is empty', async () => {
    const u = upsertSignedInUser({ ...who, name: '' }, 'admin', t0);
    expect(await resolveUserLabel(u.id)).toBe('ana@example.org');
  });
  it('shows the id of an unknown ou_ user', async () => {
    expect(await resolveUserLabel('ou_missing')).toBe('ou_missing');
  });
  it('still does not look up other ids', async () => {
    expect(await resolveUserLabel('ak_key')).toBe('ak_key');
  });
});

describe('the break-glass session', () => {
  it('is labelled Break-glass (host) without a directory lookup, by both label functions', async () => {
    const { resolveRequesterLabel } = await import('../../agent/requesterLabel.js');
    const getUser = vi.fn();
    setIdentityDirectoryForTests({ ...localDirectory, getUser });
    try {
      expect(await resolveUserLabel('break-glass')).toBe('Break-glass (host)');
      expect(await resolveRequesterLabel('break-glass')).toBe('Break-glass (host)');
      expect(await resolveRequesterLabel('break-glass', 'org_A')).toBe('Break-glass (host)');
      expect(getUser).not.toHaveBeenCalled();
      expect(mockGetUser).not.toHaveBeenCalled();
      // Only that exact id: any other spelling is shown as it is.
      expect(await resolveUserLabel('Break-Glass')).toBe('Break-Glass');
      expect(await resolveUserLabel('break-glass2')).toBe('break-glass2');
    } finally {
      setIdentityDirectoryForTests(null);
    }
  });
});
