import type { AuthImplementation } from '../types';
import { useAuthState, useAuthHeaders, useCurrentUser, useSignOut } from './hooks';
import { AuthProvider, SignedInOnly, SignInScreen, SignUpScreen, ProfileScreen } from './components';

// Clerk as one sign-in mode. Requests carry a Clerk bearer token, so there is
// no CSRF token to refresh and a 401 needs nothing from the seam: it has
// neither onUnauthorized nor refreshCsrf.
export const clerkAuth: AuthImplementation = {
  config: { mode: 'clerk' },
  useAuthState,
  useAuthHeaders,
  useCurrentUser,
  useSignOut,
  AuthProvider,
  SignedInOnly,
  SignInScreen,
  SignUpScreen,
  ProfileScreen,
};
