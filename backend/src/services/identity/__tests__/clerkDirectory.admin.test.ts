import { describe, it, expect, vi, beforeEach } from 'vitest';

const users = vi.hoisted(() => ({ getUserList: vi.fn(), updateUserMetadata: vi.fn(), deleteUser: vi.fn() }));
const invitations = vi.hoisted(() => ({ createInvitation: vi.fn(), getInvitationList: vi.fn(), revokeInvitation: vi.fn() }));
vi.mock('@clerk/express', () => ({ clerkClient: { users, invitations } }));

const { clerkDirectory } = await import('../clerkDirectory.js');
beforeEach(() => { vi.clearAllMocks(); });

describe('clerkDirectory user management', () => {
  it('lists up to 100 users in the shape the Users page reads', async () => {
    users.getUserList.mockResolvedValue({ data: [{
      id: 'user_1', firstName: 'Jane', lastName: 'Doe', imageUrl: 'i', lastActiveAt: 5, createdAt: 1,
      emailAddresses: [{ emailAddress: 'jane@x.io' }], publicMetadata: { role: 'admin' },
    }] });
    expect(await clerkDirectory.listUsers()).toEqual([{
      id: 'user_1', firstName: 'Jane', lastName: 'Doe', email: 'jane@x.io', imageUrl: 'i',
      role: 'admin', lastActiveAt: 5, createdAt: 1,
    }]);
    expect(users.getUserList).toHaveBeenCalledWith({ limit: 100 });
  });
  it('invites with the role in public metadata and ignores an existing invitation', async () => {
    invitations.createInvitation.mockResolvedValue({ id: 'inv_1', emailAddress: 'a@x.io', status: 'pending', createdAt: 2 });
    expect(await clerkDirectory.userAdmin!.invite('a@x.io', 'analyst', 'https://h/sign-up'))
      .toEqual({ id: 'inv_1', emailAddress: 'a@x.io', role: 'analyst', status: 'pending', createdAt: 2 });
    expect(invitations.createInvitation).toHaveBeenCalledWith({
      emailAddress: 'a@x.io', publicMetadata: { role: 'analyst' }, redirectUrl: 'https://h/sign-up', ignoreExisting: true,
    });
  });
  it("turns Clerk's invitation error into an AppError with Clerk's message and status", async () => {
    invitations.createInvitation.mockRejectedValue({ status: 422, errors: [{ longMessage: 'Already a member' }] });
    await expect(clerkDirectory.userAdmin!.invite('a@x.io', 'analyst', 'u'))
      .rejects.toMatchObject({ statusCode: 422, message: 'Already a member' });
  });
  it('sets and clears a role in public metadata', async () => {
    await clerkDirectory.userAdmin!.setRole('user_1', 'operator');
    await clerkDirectory.userAdmin!.setRole('user_1', null);
    expect(users.updateUserMetadata).toHaveBeenNthCalledWith(1, 'user_1', { publicMetadata: { role: 'operator' } });
    expect(users.updateUserMetadata).toHaveBeenNthCalledWith(2, 'user_1', { publicMetadata: { role: null } });
  });
  it('lists pending invitations, revokes one, deletes a user', async () => {
    invitations.getInvitationList.mockResolvedValue({ data: [
      { id: 'inv_1', emailAddress: 'a@x.io', status: 'pending', createdAt: 2, publicMetadata: { role: 'analyst' } }] });
    expect(await clerkDirectory.userAdmin!.listInvitations())
      .toEqual([{ id: 'inv_1', emailAddress: 'a@x.io', role: 'analyst', status: 'pending', createdAt: 2 }]);
    expect(invitations.getInvitationList).toHaveBeenCalledWith({ status: 'pending' });
    await clerkDirectory.userAdmin!.revokeInvitation('inv_1');
    expect(invitations.revokeInvitation).toHaveBeenCalledWith('inv_1');
    await clerkDirectory.userAdmin!.deleteUser('user_9');
    expect(users.deleteUser).toHaveBeenCalledWith('user_9');
  });
});
