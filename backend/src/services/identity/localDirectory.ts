// The directory for OIDC mode: the people who have signed in, read from the
// local auth_users table. Takes only types from directory.ts, which loads this
// module and waits for it: a value import back would leave both waiting.

import { AppError } from '../../middleware/error.middleware.js';
import { getAuthUser, listAuthUsers } from '../auth/authUsers.js';
import { revokeUserSessions } from '../auth/sessions.js';
import { getDatabase } from '../agent/database.js';
import { ensureValidated } from '../auth/revalidation.js';
import type { Validation } from '../auth/revalidation.js';
import { revokeCliSessions } from '../cliSessions.js';
import { UserNotFoundError } from './userNotFound.js';
import type { ActiveCliUser, IdentityDirectory, ListedUser } from './directory.js';

const UNREACHABLE = 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.';

// The name of an error, and its code when it has a string one (SQLITE_BUSY,
// ...). Never its message: it can quote what was being stored.
function errorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? `${name} ${code}` : name;
}

/**
 * The user behind a CLI session, as the provider vouches for them now (the
 * same check as every request: ensureValidated). Every token the CLI flow
 * issues goes through this. The organization is not checked: an OIDC install
 * has one.
 *
 *   - vouched for: their role, email and name from their row;
 *   - unknown or deactivated: their CLI sessions are ended, 401;
 *   - their sign-in could not be confirmed (expired: no refresh token past
 *     OIDC_SESSION_MAX_HOURS, or one the provider can no longer take): their
 *     CLI sessions are ended, 401, and the answer says to sign in again;
 *   - the provider cannot be reached past the grace period, or the check
 *     could not be made: 503, and nothing is ended, so the CLI can try again.
 */
async function loadActiveCliUser(userId: string): Promise<ActiveCliUser> {
  let v: Validation;
  try {
    v = await ensureValidated(userId);
  } catch (err) {
    console.error(`[cli] Could not check the CLI sign-in of user ${userId} (${errorKind(err)}); answered as an unreachable provider`);
    throw new AppError(UNREACHABLE, 503);
  }
  if (v.ok) {
    return { role: v.user.role, email: v.user.email || undefined, displayName: v.user.name || undefined };
  }
  if (v.reason === 'unavailable') throw new AppError(UNREACHABLE, 503);
  revokeCliSessions(userId);
  if (v.reason === 'expired') {
    throw new AppError('Your sign-in could not be confirmed. Sign in to the console again, then run achilles login.', 401);
  }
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
  sessionAdmin: {
    async signOutEverywhere(userId) {
      if (!getAuthUser(userId)) throw new UserNotFoundError();
      // One transaction: either both the console sessions and the CLI sign-ins end, or neither.
      const sessions = getDatabase().transaction(() => {
        const ended = revokeUserSessions(userId, new Date());
        revokeCliSessions(userId);
        return ended;
      })();
      return { sessions };
    },
  },
};
