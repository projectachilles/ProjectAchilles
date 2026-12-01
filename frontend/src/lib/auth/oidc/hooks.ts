// The four seam hooks over the OIDC session store. Their return values keep
// their identity while the data they show stays the same, as the Clerk hooks'
// do, because consumers put them in effect dependency lists.
import { useMemo, useSyncExternalStore } from 'react';
import type { AuthHeaders, AuthState, AuthUser, CurrentUser } from '../types';
import { getSnapshot, loadSession, signOut, subscribe } from './session';
import type { OidcSession, SessionSnapshot, SignOutResult } from './session';

/** The store's current state; renders again when it changes. */
export function useSession(): SessionSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot);
}

// While a sign-out runs (leaving) the hooks still show the session held when
// it began: the backend has not confirmed it yet, and when it does not, the
// person is still signed in. Pages that reacted to a sign-out that then failed
// (a role guard moving to the dashboard, a build run stopped) would not come back.
function heldSession({ status, session }: SessionSnapshot): OidcSession | null {
  return status === 'signedIn' || status === 'leaving' ? session : null;
}

export function useAuthState(): AuthState {
  const snapshot = useSession();
  const session = heldSession(snapshot);
  const isLoaded = snapshot.status !== 'loading';
  const isSignedIn = session !== null;
  const userId = session?.user.id ?? null;
  return useMemo(() => ({ isLoaded, isSignedIn, userId }), [isLoaded, isSignedIn, userId]);
}

// One function for the life of the app. The API client keeps it and calls it
// for every request, possibly long after the render that handed it over, so it
// reads the token from the store at the time of the call.
const authHeaders: AuthHeaders = async (): Promise<Record<string, string>> => {
  const { status, session } = getSnapshot();
  return status === 'signedIn' && session ? { 'X-CSRF-Token': session.csrfToken } : {};
};

export function useAuthHeaders(): AuthHeaders {
  return authHeaders;
}

const reload = async (): Promise<void> => {
  await loadSession();
};

export function useCurrentUser(): CurrentUser {
  const snapshot = useSession();
  const session = heldSession(snapshot);
  const isLoaded = snapshot.status !== 'loading';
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

export const SIGN_OUT_NOT_CONFIRMED = 'Sign-out could not be confirmed. Your session may still be open. Try again.';

// Callers during one sign-out share its result; the browser is moved once per result.
const navigated = new WeakSet<SignOutResult>();

// After a confirmed sign-out the browser goes to the provider's sign-out page
// when the backend named one, else to the console's own signed-out page. A
// sign-out the backend did not confirm moves nothing and rejects, so the
// caller can tell the person.
const signOutAndLeave = async (): Promise<void> => {
  const result = await signOut();
  if (!result.ok) throw new Error(SIGN_OUT_NOT_CONFIRMED);
  if (navigated.has(result)) return;
  navigated.add(result);
  window.location.assign(result.logoutUrl ?? '/signed-out');
};

export function useSignOut(): () => Promise<void> {
  return signOutAndLeave;
}
