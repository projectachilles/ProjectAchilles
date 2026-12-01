// IdentityDirectory backed by Clerk. Imports only the Clerk client, never
// middleware/clerk.middleware.ts, which starts Clerk and opens the database
// when it loads.

import { clerkClient } from '@clerk/express';
import { toDirectoryUser } from './directory.js';
import type { IdentityDirectory, UserAdmin } from './directory.js';

const notImplemented = (): Promise<never> => Promise.reject(new Error('not implemented'));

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
  loadActiveCliUser: notImplemented,
  listUsers: notImplemented,
  userAdmin,
};
