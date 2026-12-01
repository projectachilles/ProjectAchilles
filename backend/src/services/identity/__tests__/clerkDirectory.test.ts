import { describe, it, expect, vi, beforeEach } from 'vitest';

const getUser = vi.hoisted(() => vi.fn());
vi.mock('@clerk/express', () => ({ clerkClient: { users: { getUser } } }));

const { clerkDirectory } = await import('../clerkDirectory.js');
const { toDirectoryUser } = await import('../directory.js');
const { resolveUserLabel, resetUserLabelCache } = await import('../../notices/userLabel.js');

beforeEach(() => { getUser.mockReset(); resetUserLabelCache(); });

describe('clerkDirectory.getUser', () => {
  it('gives name and primary email', async () => {
    getUser.mockResolvedValue({
      firstName: 'Jane', lastName: 'Doe', username: 'jd', primaryEmailAddressId: 'e2',
      emailAddresses: [{ id: 'e1', emailAddress: 'old@x.io' }, { id: 'e2', emailAddress: 'jane@x.io' }],
    });
    expect(await clerkDirectory.getUser('user_1')).toEqual({ id: 'user_1', name: 'Jane Doe', email: 'jane@x.io' });
    expect(getUser).toHaveBeenCalledWith('user_1');
  });
  it('falls back to the username, then to nothing', () => {
    expect(toDirectoryUser('user_2', { username: 'jd' })).toEqual({ id: 'user_2', name: 'jd', email: '' });
    expect(toDirectoryUser('user_3', {})).toEqual({ id: 'user_3', name: '', email: '' });
  });
});

describe('resolveUserLabel through the directory', () => {
  it('labels a user with no name and no email by id', async () => {
    getUser.mockResolvedValue({});
    expect(await resolveUserLabel('user_3')).toBe('user_3');
  });
  it('returns the id when the lookup fails, without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getUser.mockRejectedValue(new Error('Clerk is down'));
      expect(await resolveUserLabel('user_4')).toBe('user_4');
    } finally {
      warn.mockRestore();
    }
  });
});
