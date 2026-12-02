import type { AuthConfigInfo, AuthImplementation } from '../types';
import { useAuthState, useAuthHeaders, useCurrentUser, useSignOut } from './hooks';
import { AuthProvider, SignedInOnly, SignInScreen, SignUpScreen, ProfileScreen } from './components';
import { loadSession } from './session';
import { noteSignInClick } from './signInStart';

/**
 * Re-reads the session after the backend refused a CSRF token. Writes refused
 * at the same time share one request (loadSession shares it), and the refused
 * request is worth repeating only when that read proved a session.
 */
async function refreshCsrf(): Promise<boolean> {
  return (await loadSession()) === 'signedIn';
}

/**
 * Called by the API client on any 401, possibly many times at once. A route
 * other than the session's may answer 401 for reasons of its own (the backend
 * forwards an upstream service's 401), so this only asks the session route
 * again: callers at the same time share one request, and only that route's
 * own 401 ends the session. It never navigates; SignedInOnly moves to
 * sign-in, once, when the session has ended.
 */
function onUnauthorized(): void {
  void loadSession();
}

// OIDC as one sign-in mode: a cookie session read from GET /api/auth/session,
// with a CSRF header on every request.
export function oidcAuth(config: AuthConfigInfo): AuthImplementation {
  return {
    config,
    useAuthState,
    useAuthHeaders,
    useCurrentUser,
    useSignOut,
    AuthProvider,
    SignedInOnly,
    SignInScreen,
    SignUpScreen,
    ProfileScreen,
    onUnauthorized,
    refreshCsrf,
    noteSignInClick,
  };
}
