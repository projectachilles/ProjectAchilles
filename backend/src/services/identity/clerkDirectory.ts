// IdentityDirectory backed by Clerk. Imports only the Clerk client, never
// middleware/clerk.middleware.ts, which starts Clerk and opens the database
// when it loads.

import { clerkClient } from '@clerk/express';
import { AppError } from '../../middleware/error.middleware.js';
import { parseAppRole } from '../../types/roles.js';
import { revokeCliSessions } from '../cliSessions.js';
import { toDirectoryUser } from './directory.js';
import type { ActiveCliUser, IdentityDirectory, UserAdmin } from './directory.js';

const notImplemented = (): Promise<never> => Promise.reject(new Error('not implemented'));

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

const userAdmin: UserAdmin = {
  invite: notImplemented,
  listInvitations: notImplemented,
  revokeInvitation: notImplemented,
  setRole: notImplemented,
  deleteUser: notImplemented,
};

export const clerkDirectory: IdentityDirectory = {
  async getUser(userId) {
    return toDirectoryUser(userId, await clerkClient.users.getUser(userId));
  },
  loadActiveCliUser,
  listUsers: notImplemented,
  userAdmin,
};
