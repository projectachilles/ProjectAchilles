// The backend's view of the people behind user ids: names, emails and, where
// Achilles manages them, user administration. Callers use this interface and
// never the identity provider's SDK.

import { AppError } from '../../middleware/error.middleware.js';
import { authMode } from '../auth/authMode.js';
import type { AppRole } from '../../types/roles.js';
import type { DirectoryUser } from './directoryUser.js';

export { toDirectoryUser } from './directoryUser.js';
export type { DirectoryUser } from './directoryUser.js';

export interface ActiveCliUser {
  role: AppRole | null;
  email: string | undefined;
  displayName: string | undefined;
}

export interface ListedUser {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  imageUrl: string;
  role: AppRole | null;
  lastActiveAt: number | null;
  createdAt: number;
}

export interface ListedInvitation {
  id: string;
  emailAddress: string;
  role: string | null;
  status: string;
  createdAt: number;
}

export interface UserAdmin {
  invite(email: string, role: AppRole, redirectUrl: string): Promise<ListedInvitation>;
  listInvitations(): Promise<ListedInvitation[]>;
  revokeInvitation(invitationId: string): Promise<void>;
  setRole(userId: string, role: AppRole | null): Promise<void>;
  deleteUser(userId: string): Promise<void>;
}

export interface IdentityDirectory {
  /** Rejects when the lookup fails or the user does not exist. */
  getUser(userId: string): Promise<DirectoryUser>;
  /**
   * The user behind a CLI session as they are now, checked before every token
   * the CLI flow issues. Resolves with their current role, email and display
   * name. Failures are thrown as AppError.
   *
   * Ends the user's CLI sessions (`revokeCliSessions`) and throws 401 when the
   * user is deleted, banned, or no longer a member of the stored organization
   * (`null` and `'default'` mean no organization, so no membership check).
   * A locked user gets 401 and keeps their sessions, since the lock is
   * temporary. When the provider cannot be reached the answer is 503 and
   * nothing is ended, so the CLI can try again.
   */
  loadActiveCliUser(userId: string, organizationId: string | null): Promise<ActiveCliUser>;
  listUsers(): Promise<ListedUser[]>;
  /** null when users are managed outside Achilles. */
  readonly userAdmin: UserAdmin | null;
}

// Stands in for the OIDC directory until it exists. It knows no user, lists
// none, manages none, and never touches the database.
const oidcPlaceholderDirectory: IdentityDirectory = {
  async getUser() {
    throw new Error('User lookup is not available in this sign-in mode');
  },
  async loadActiveCliUser() {
    throw new AppError('CLI sign-in is not available in this sign-in mode', 503);
  },
  async listUsers() {
    return [];
  },
  userAdmin: null,
};

// Chosen once, while the module loads. The Clerk directory is loaded only in
// Clerk mode, so OIDC mode never loads the Clerk SDK. clerkDirectory.ts takes
// only types from this module, so it can finish loading while this one waits.
const defaultDirectory: IdentityDirectory = authMode() === 'oidc'
  ? oidcPlaceholderDirectory
  : (await import('./clerkDirectory.js')).clerkDirectory;

let override: IdentityDirectory | null = null;

export function getIdentityDirectory(): IdentityDirectory {
  return override ?? defaultDirectory;
}

/** Tests only. null restores the default. */
export function setIdentityDirectoryForTests(d: IdentityDirectory | null): void {
  override = d;
}
