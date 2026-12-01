// A user as the directory names them, and how a Clerk-shaped user becomes
// one. This module imports nothing from the identity folder, so
// clerkDirectory.ts can use it without a value import from directory.ts,
// which loads clerkDirectory.ts and waits for it: a value import back would
// leave both waiting on each other.

export interface DirectoryUser {
  id: string;
  name: string;
  email: string; // '' when unknown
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
