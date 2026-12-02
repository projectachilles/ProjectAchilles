// IdentityDirectory backed by Clerk. Loaded only in Clerk mode, by
// directory.ts. Imports only the Clerk client, never
// middleware/clerk.middleware.ts, which builds Clerk's session middleware when
// it loads and also reads the database.

import { clerkClient } from '@clerk/express';
import { AppError, upstreamStatus } from '../../middleware/error.middleware.js';
import { parseAppRole } from '../../types/roles.js';
import { revokeCliSessions } from '../cliSessions.js';
import { toDirectoryUser } from './directoryUser.js';
import type { ActiveCliUser, IdentityDirectory, ListedInvitation, ListedUser, UserAdmin } from './directory.js';
import type { AppRole } from '../../types/roles.js';

/**
 * The Clerk user behind a CLI session, as they are now. Every token the CLI
 * flow issues (first sign-in and each refresh) goes through this, so a user
 * removed or demoted since they approved the code gets no token, or one with
 * their current role. Organization membership is live authorization state too:
 * a stored organization is accepted only while Clerk still lists the user as
 * one of its members.
 *
 *   - deleted or banned: their CLI sessions are ended, 401;
 *   - removed from the stored organization: their CLI sessions are ended, 401;
 *   - locked (temporary, failed sign-in attempts): 401, sessions kept;
 *   - Clerk unreachable: 503. We don't issue a token for a user we can't
 *     vouch for, and nothing is deleted, so the CLI can try again.
 */
async function requireActiveCliMembership(userId: string, organizationId: string | null): Promise<void> {
  // "default" represents a deployment/user without Clerk Organizations. It
  // must retain the same organization-less behavior as the browser session.
  if (!organizationId || organizationId === 'default') return;

  const limit = 100;
  let offset = 0;
  try {
    while (true) {
      const memberships = await clerkClient.users.getOrganizationMembershipList({
        userId,
        limit,
        offset,
      });
      if (memberships.data.some((membership) => membership.organization.id === organizationId)) return;

      offset += memberships.data.length;
      if (memberships.data.length === 0 || offset >= memberships.totalCount) break;
    }
  } catch (err) {
    if ((err as { status?: number })?.status === 404) {
      revokeCliSessions(userId);
      throw new AppError('This account can no longer sign in', 401);
    }
    throw new AppError('Could not confirm your organization access. Try again shortly.', 503);
  }

  // Membership removal ends every CLI session for the user. Besides removing
  // this refresh token/device code, the revocation record rejects access
  // tokens issued before this check.
  revokeCliSessions(userId);
  throw new AppError('You no longer have access to this organization', 401);
}

async function loadActiveCliUser(userId: string, organizationId: string | null): Promise<ActiveCliUser> {
  let user: Awaited<ReturnType<typeof clerkClient.users.getUser>>;
  try {
    user = await clerkClient.users.getUser(userId);
  } catch (err) {
    if ((err as { status?: number })?.status === 404) {
      revokeCliSessions(userId);
      throw new AppError('This account can no longer sign in', 401);
    }
    throw new AppError('Could not confirm your account. Try again shortly.', 503);
  }
  if (user.banned) {
    revokeCliSessions(userId);
    throw new AppError('This account can no longer sign in', 401);
  }
  if (user.locked) {
    throw new AppError('This account is locked. Try again later.', 401);
  }
  await requireActiveCliMembership(userId, organizationId);
  return {
    role: parseAppRole(user.publicMetadata?.role) ?? null,
    email: user.emailAddresses?.[0]?.emailAddress,
    displayName: [user.firstName, user.lastName].filter(Boolean).join(' ') || undefined,
  };
}

// The role is whatever public metadata holds, not validated: the Users page
// shows what Clerk has.
async function listUsers(): Promise<ListedUser[]> {
  const userList = await clerkClient.users.getUserList({ limit: 100 });
  return userList.data.map((u) => ({
    id: u.id,
    firstName: u.firstName,
    lastName: u.lastName,
    email: u.emailAddresses[0]?.emailAddress ?? null,
    imageUrl: u.imageUrl,
    role: ((u.publicMetadata as Record<string, unknown>).role as AppRole | undefined) ?? null,
    lastActiveAt: u.lastActiveAt,
    createdAt: u.createdAt,
  }));
}

const userAdmin: UserAdmin = {
  async invite(email, role, redirectUrl) {
    let invitation;
    try {
      invitation = await clerkClient.invitations.createInvitation({
        emailAddress: email,
        publicMetadata: { role },
        redirectUrl,
        ignoreExisting: true,
      });
    } catch (err: unknown) {
      const clerkErr = err as { status?: number; errors?: Array<{ message?: string; longMessage?: string; code?: string }> };
      const detail = clerkErr.errors?.[0]?.longMessage || clerkErr.errors?.[0]?.message || String(err);
      throw new AppError(detail, upstreamStatus(clerkErr.status));
    }
    return {
      id: invitation.id,
      emailAddress: invitation.emailAddress,
      role,
      status: invitation.status,
      createdAt: invitation.createdAt,
    };
  },
  async listInvitations(): Promise<ListedInvitation[]> {
    const invitations = await clerkClient.invitations.getInvitationList({ status: 'pending' });
    return invitations.data.map((inv) => ({
      id: inv.id,
      emailAddress: inv.emailAddress,
      role: ((inv.publicMetadata as Record<string, unknown>).role as string | null) ?? null,
      status: inv.status,
      createdAt: inv.createdAt,
    }));
  },
  async revokeInvitation(invitationId) {
    await clerkClient.invitations.revokeInvitation(invitationId);
  },
  async setRole(userId, role) {
    await clerkClient.users.updateUserMetadata(userId, { publicMetadata: { role } });
  },
  async deleteUser(userId) {
    await clerkClient.users.deleteUser(userId);
  },
};

export const clerkDirectory: IdentityDirectory = {
  async getUser(userId) {
    return toDirectoryUser(userId, await clerkClient.users.getUser(userId));
  },
  loadActiveCliUser,
  listUsers,
  userAdmin,
  sessionAdmin: null,
};
