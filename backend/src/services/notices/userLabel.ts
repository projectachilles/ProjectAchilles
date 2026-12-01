// Display name for the person who triggered a run ("Jane Doe (jane@x.io)"),
// looked up in the identity directory when a notice is sent. Notices store
// only the user id, and the default session token carries no name or email.

import { getIdentityDirectory, toDirectoryUser } from '../identity/directory.js';
import type { DirectoryUser } from '../identity/directory.js';

const CACHE_TTL_MS = 60 * 60_000;
const LOOKUP_TIMEOUT_MS = 3_000;

const cache = new Map<string, { label: string; at: number }>();

/** Clerk user ids look like `user_…`; anything else (API keys, test ids) is shown as is. */
const isClerkUserId = (id: string) => id.startsWith('user_');

interface ClerkUserLike {
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  primaryEmailAddressId?: string | null;
  emailAddresses?: Array<{ id: string; emailAddress: string }>;
}

function labelOf(u: DirectoryUser, fallback: string): string {
  if (u.name && u.email) return `${u.name} (${u.email})`;
  return u.name || u.email || fallback;
}

export function formatUserLabel(u: ClerkUserLike, fallback: string): string {
  return labelOf(toDirectoryUser(fallback, u), fallback);
}

/**
 * Resolves a user id to "Name (email)". Never throws and never waits more
 * than a few seconds: on any failure it returns the id, so an
 * identity provider outage can't hold up a notice. Successful lookups are cached for an hour.
 */
export async function resolveUserLabel(userId: string, now = Date.now()): Promise<string> {
  if (!userId || !isClerkUserId(userId)) return userId;
  const hit = cache.get(userId);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.label;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const user = await Promise.race([
      getIdentityDirectory().getUser(userId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Clerk lookup timed out')), LOOKUP_TIMEOUT_MS);
      }),
    ]);
    const label = labelOf(user, userId);
    cache.set(userId, { label, at: now });
    return label;
  } catch (err) {
    console.warn(`[notices] Could not resolve user ${userId}:`, err instanceof Error ? err.message : err);
    return userId;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** For tests. */
export function resetUserLabelCache(): void {
  cache.clear();
}
