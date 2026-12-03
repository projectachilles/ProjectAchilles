import type { ComponentType, ReactNode } from 'react';
import type { AppRole } from '@/types/roles';

/** The signed-in user as the app needs to show it. Fields are '' when unknown. */
export interface AuthUser {
  id: string;
  name: string;
  email: string;
}

export interface AuthState {
  isLoaded: boolean;
  isSignedIn: boolean;
  userId: string | null;
}

export interface CurrentUser {
  isLoaded: boolean;
  user: AuthUser | null;
  role: AppRole | undefined;
  /**
   * 'break_glass' for a session opened on the server with a one-time link
   * (OIDC mode): not a user's, never checked with the provider, and refused by
   * every route only a signed-in user may use. 'user' otherwise, and always in Clerk mode.
   */
  sessionKind: 'user' | 'break_glass';
  /** When the session ends at the latest (ISO time), when the implementation knows it; Clerk: undefined. */
  sessionExpiresAt?: string;
  /** Re-reads the user from the provider; does nothing when there is no user. */
  reload: () => Promise<void>;
}

/** Headers that authenticate a request; empty when there is no credential to send. */
export type AuthHeaders = () => Promise<Record<string, string>>;

/** What the backend says about its sign-in mode. */
export interface AuthConfigInfo {
  mode: 'clerk' | 'oidc';
  providerName?: string;
}

/** One sign-in mode: the hooks and screens the seam hands to the rest of the app. */
export interface AuthImplementation {
  config: AuthConfigInfo;
  useAuthState(): AuthState;
  useAuthHeaders(): AuthHeaders;
  useCurrentUser(): CurrentUser;
  useSignOut(): () => Promise<void>;
  AuthProvider: ComponentType<{ children: ReactNode }>;
  SignedInOnly: ComponentType<{ children: ReactNode }>;
  SignInScreen: ComponentType;
  SignUpScreen: ComponentType;
  ProfileScreen: ComponentType;
  /** Called by the API client on a 401. Clerk: nothing. */
  onUnauthorized?(): void;
  /**
   * Called by the API client on a 403 whose body has no code: the backend
   * refused a permission, so the role it holds may have changed. Clerk: nothing.
   */
  onForbidden?(): void;
  /** Called by the API client on a 403 with code 'csrf_token'. Resolves true when the request is worth repeating. */
  refreshCsrf?(): Promise<boolean>;
  /** Called by a page's "Sign in" button before it moves to /sign-in: the sign-in screen then starts at once. Clerk: nothing. */
  noteSignInClick?(): void;
}
