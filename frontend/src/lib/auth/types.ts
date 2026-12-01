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
  /** Re-reads the user from the provider; does nothing when there is no user. */
  reload: () => Promise<void>;
}

/** Headers that authenticate a request; empty when there is no credential to send. */
export type AuthHeaders = () => Promise<Record<string, string>>;
