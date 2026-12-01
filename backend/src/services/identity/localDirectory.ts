// The directory for OIDC mode: the people who have signed in, read from the
// local auth_users table. Takes only types from directory.ts, which loads this
// module and waits for it: a value import back would leave both waiting.

import { AppError } from '../../middleware/error.middleware.js';
import { getAuthUser, listAuthUsers } from '../auth/authUsers.js';
import type { IdentityDirectory, ListedUser } from './directory.js';

export const localDirectory: IdentityDirectory = {
  async getUser(userId) {
    const user = getAuthUser(userId);
    if (!user) throw new Error('User not found');
    return { id: user.id, name: user.name, email: user.email };
  },
  async loadActiveCliUser() {
    throw new AppError('CLI sign-in is not available in this sign-in mode', 503);
  },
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
