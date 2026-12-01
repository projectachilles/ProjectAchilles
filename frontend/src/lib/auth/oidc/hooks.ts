// The four seam hooks over the OIDC session store. Their return values keep
// their identity while the data they show stays the same, as the Clerk hooks'
// do, because consumers put them in effect dependency lists.
import { useMemo, useSyncExternalStore } from 'react';
import type { AuthHeaders, AuthState, AuthUser, CurrentUser } from '../types';
import { getSnapshot, loadSession, signOut, subscribe } from './session';
import type { SessionSnapshot } from './session';

/** The store's current state; renders again when it changes. */
export function useSession(): SessionSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useAuthState(): AuthState {
  const { status, session } = useSession();
  const isLoaded = status !== 'loading';
  const isSignedIn = status === 'signedIn';
  const userId = session?.user.id ?? null;
  return useMemo(() => ({ isLoaded, isSignedIn, userId }), [isLoaded, isSignedIn, userId]);
}

// One function for the life of the app. The API client keeps it and calls it
// for every request, possibly long after the render that handed it over, so it
// reads the token from the store at the time of the call.
const authHeaders: AuthHeaders = async (): Promise<Record<string, string>> => {
  const { session } = getSnapshot();
  return session ? { 'X-CSRF-Token': session.csrfToken } : {};
};

export function useAuthHeaders(): AuthHeaders {
  return authHeaders;
}

const reload = async (): Promise<void> => {
  await loadSession();
};

export function useCurrentUser(): CurrentUser {
  const { status, session } = useSession();
  const isLoaded = status !== 'loading';
  const present = !!session;
  const id = session?.user.id ?? '';
  const name = session?.user.name ?? '';
  const email = session?.user.email ?? '';
  const role = session?.role;
  // The user object changes only when id, name or email do, not when the
  // CSRF token is renewed.
  const user = useMemo<AuthUser | null>(
    () => (present ? { id, name, email } : null),
    [present, id, name, email],
  );
  return useMemo(() => ({ isLoaded, user, role, reload }), [isLoaded, user, role]);
}

// After sign-out the browser goes to the provider's sign-out page when the
// backend named one, else to the console's own signed-out page.
const signOutAndLeave = async (): Promise<void> => {
  const logoutUrl = await signOut();
  window.location.assign(logoutUrl ?? '/signed-out');
};

export function useSignOut(): () => Promise<void> {
  return signOutAndLeave;
}
