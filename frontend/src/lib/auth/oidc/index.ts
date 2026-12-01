import type { AuthConfigInfo, AuthImplementation } from '../types';
import { useAuthState, useAuthHeaders, useCurrentUser, useSignOut } from './hooks';
import { AuthProvider, SignedInOnly, SignInScreen, SignUpScreen, ProfileScreen } from './components';
import { loadSession, markSignedOut } from './session';
import { noteSignInClick } from './signInStart';

/**
 * Re-reads the session after the backend refused a CSRF token. Writes refused
 * at the same time share one request (loadSession shares it), and the refused
 * request is worth repeating only when the session is still there.
 */
async function refreshCsrf(): Promise<boolean> {
  return (await loadSession()).status === 'signedIn';
}

// OIDC as one sign-in mode: a cookie session read from GET /api/auth/session,
// with a CSRF header on every request. On a 401 the API client calls
// onUnauthorized, possibly many times at once: it only marks the session ended,
// which changes nothing the second time, and never navigates. SignedInOnly then
// renders without a session and moves to sign-in, once.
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
    onUnauthorized: markSignedOut,
    refreshCsrf,
    noteSignInClick,
  };
}
