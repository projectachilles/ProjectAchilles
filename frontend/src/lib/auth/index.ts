// The only door to authentication for the rest of the frontend. Everything
// provider-specific lives in one implementation object (the clerk folder for
// Clerk), which boot.ts loads and registers with setAuthImplementation before
// the app's first render.
//
// Each hook below calls authImplementation() and then that implementation's
// hook. That is a legal hook call only because the implementation is set
// before the app's first render and never changes afterwards, so every render
// calls the same hooks in the same order.
//
// The components are stable functions that render the implementation's
// component as an element, so React never sees a new component type and never
// remounts the subtree. This file is .ts, so they use createElement.
import { createElement, type ReactNode } from 'react';
import { authImplementation } from './implementation';
import type { AuthConfigInfo, AuthHeaders, AuthState, CurrentUser } from './types';

export function useAuthState(): AuthState {
  return authImplementation().useAuthState();
}

export function useAuthHeaders(): AuthHeaders {
  return authImplementation().useAuthHeaders();
}

export function useCurrentUser(): CurrentUser {
  return authImplementation().useCurrentUser();
}

export function useSignOut(): () => Promise<void> {
  return authImplementation().useSignOut();
}

/** The sign-in mode the backend runs in; the same object on every call. */
export function useAuthConfig(): AuthConfigInfo {
  return authImplementation().config;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  return createElement(authImplementation().AuthProvider, null, children);
}

export function SignedInOnly({ children }: { children: ReactNode }) {
  return createElement(authImplementation().SignedInOnly, null, children);
}

export function SignInScreen() {
  return createElement(authImplementation().SignInScreen);
}

export function SignUpScreen() {
  return createElement(authImplementation().SignUpScreen);
}

export function ProfileScreen() {
  return createElement(authImplementation().ProfileScreen);
}

/**
 * Router state for a move to /sign-in that the person asked for with a click
 * (a "Sign in" button on another page): the sign-in screen then starts sign-in
 * at once, even when another tab started one a moment ago.
 */
export const SIGN_IN_CLICKED = { signInClicked: true } as const;

/** True when the router state is SIGN_IN_CLICKED. */
export function isSignInClicked(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as { signInClicked?: unknown }).signInClicked === true;
}

export { setAuthImplementation, hasAuthImplementation, notifyUnauthorized, refreshCsrf } from './implementation';
export type {
  AuthUser,
  AuthState,
  CurrentUser,
  AuthHeaders,
  AuthConfigInfo,
  AuthImplementation,
} from './types';
