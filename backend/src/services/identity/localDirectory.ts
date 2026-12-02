// The directory for OIDC mode: the people who have signed in, read from the
// local auth_users table. Takes only types from directory.ts, which loads this
// module and waits for it: a value import back would leave both waiting.

import { AppError } from '../../middleware/error.middleware.js';
import { getAuthUser, listAuthUsers } from '../auth/authUsers.js';
import { ensureValidated } from '../auth/revalidation.js';
import { revokeCliSessions } from '../cliSessions.js';
import type { ActiveCliUser, IdentityDirectory, ListedUser } from './directory.js';

/**
 * The user behind a CLI session, as the provider vouches for them now (the
 * same check as every request: ensureValidated). Every token the CLI flow
 * issues goes through this. The organization is not checked: an OIDC install
 * has one.
 *
 *   - vouched for: their role, email and name from their row;
 *   - unknown, deactivated, or their sign-in expired: their CLI sessions are
 *     ended, 401;
 *   - the provider cannot be reached past the grace period: 503, and nothing
 *     is ended, so the CLI can try again.
 */
async function loadActiveCliUser(userId: string): Promise<ActiveCliUser> {
  const v = await ensureValidated(userId);
  if (v.ok) {
    return { role: v.user.role, email: v.user.email || undefined, displayName: v.user.name || undefined };
  }
  if (v.reason === 'unavailable') {
    throw new AppError('The identity provider cannot be reached to confirm your sign-in. Try again shortly.', 503);
  }
  revokeCliSessions(userId);
  throw new AppError('This account can no longer sign in', 401);
}

export const localDirectory: IdentityDirectory = {
  async getUser(userId) {
    const user = getAuthUser(userId);
    if (!user) throw new Error('User not found');
    return { id: user.id, name: user.name, email: user.email };
  },
  loadActiveCliUser,
  async listUsers(): Promise<ListedUser[]> {
    return listAuthUsers().map((u) => ({
      id: u.id,
      firstName: u.name || null,
      lastName: null,
      email: u.email || null,
      imageUrl: '',
      role: u.role,
      lastActiveAt: Date.parse(u.lastSeenAt),
      createdAt: Date.parse(u.firstSeenAt),
      active: u.active,
    }));
  },
  userAdmin: null,
};
