// The backend's view of the people behind user ids: names, emails and, where
// Achilles manages them, user administration. Callers use this interface and
// never the identity provider's SDK.

import type { AppRole } from '../../types/roles.js';
import { clerkDirectory } from './clerkDirectory.js';

export interface DirectoryUser {
  id: string;
  name: string;
  email: string; // '' when unknown
}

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

/** Name and email of a Clerk-shaped user: first + last name, else username; primary address, else the first. */
export function toDirectoryUser(
  id: string,
  u: {
    firstName?: string | null;
    lastName?: string | null;
    username?: string | null;
    primaryEmailAddressId?: string | null;
    emailAddresses?: Array<{ id: string; emailAddress: string }>;
  },
): DirectoryUser {
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.username || '';
  const email =
    u.emailAddresses?.find((e) => e.id === u.primaryEmailAddressId)?.emailAddress ??
    u.emailAddresses?.[0]?.emailAddress ??
    '';
  return { id, name, email };
}

let override: IdentityDirectory | null = null;

// clerkDirectory imports toDirectoryUser from this module, so it is read only
// here, at call time, never while the module loads.
export function getIdentityDirectory(): IdentityDirectory {
  return override ?? clerkDirectory;
}

/** Tests only. null restores the default. */
export function setIdentityDirectoryForTests(d: IdentityDirectory | null): void {
  override = d;
}
