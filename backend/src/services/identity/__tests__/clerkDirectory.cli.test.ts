import { describe, it, expect, vi, beforeEach } from 'vitest';

const users = vi.hoisted(() => ({ getUser: vi.fn(), getOrganizationMembershipList: vi.fn() }));
const revokeCliSessions = vi.hoisted(() => vi.fn());
vi.mock('@clerk/express', () => ({ clerkClient: { users } }));
vi.mock('../../cliSessions.js', () => ({ revokeCliSessions, isCliTokenRevoked: () => false }));

const { clerkDirectory } = await import('../clerkDirectory.js');
const user = (over = {}) => ({
  firstName: 'Jane', lastName: 'Doe', banned: false, locked: false,
  publicMetadata: { role: 'operator' }, emailAddresses: [{ id: 'e1', emailAddress: 'jane@x.io' }], ...over,
});

beforeEach(() => { vi.clearAllMocks(); });

describe('clerkDirectory.loadActiveCliUser', () => {
  it('returns role, first email and display name for an active user without an organization', async () => {
    users.getUser.mockResolvedValue(user());
    expect(await clerkDirectory.loadActiveCliUser('user_1', 'default'))
      .toEqual({ role: 'operator', email: 'jane@x.io', displayName: 'Jane Doe' });
    expect(users.getOrganizationMembershipList).not.toHaveBeenCalled();
  });
  it('a deleted user: 401 and their CLI sessions are ended', async () => {
    users.getUser.mockRejectedValue({ status: 404 });
    await expect(clerkDirectory.loadActiveCliUser('user_1', null))
      .rejects.toMatchObject({ statusCode: 401, message: 'This account can no longer sign in' });
    expect(revokeCliSessions).toHaveBeenCalledWith('user_1');
  });
  it('a banned user: 401 and sessions ended; a locked user: 401 and sessions kept', async () => {
    users.getUser.mockResolvedValue(user({ banned: true }));
    await expect(clerkDirectory.loadActiveCliUser('user_1', null))
      .rejects.toMatchObject({ statusCode: 401, message: 'This account can no longer sign in' });
    expect(revokeCliSessions).toHaveBeenCalledTimes(1);
    users.getUser.mockResolvedValue(user({ locked: true }));
    await expect(clerkDirectory.loadActiveCliUser('user_1', null))
      .rejects.toMatchObject({ statusCode: 401, message: 'This account is locked. Try again later.' });
    expect(revokeCliSessions).toHaveBeenCalledTimes(1);
  });
  it('Clerk unreachable: 503 and nothing is ended', async () => {
    users.getUser.mockRejectedValue(new Error('timeout'));
    await expect(clerkDirectory.loadActiveCliUser('user_1', null)).rejects.toMatchObject({ statusCode: 503 });
    expect(revokeCliSessions).not.toHaveBeenCalled();
  });
  it('no longer a member of the stored organization: 401 and sessions ended', async () => {
    users.getUser.mockResolvedValue(user());
    users.getOrganizationMembershipList.mockResolvedValue({ data: [{ organization: { id: 'org_other' } }], totalCount: 1 });
    await expect(clerkDirectory.loadActiveCliUser('user_1', 'org_mine'))
      .rejects.toMatchObject({ statusCode: 401, message: 'You no longer have access to this organization' });
    expect(revokeCliSessions).toHaveBeenCalledWith('user_1');
  });
});
