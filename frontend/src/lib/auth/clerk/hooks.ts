import { useCallback, useMemo } from 'react';
import { useAuth, useClerk, useUser } from '@clerk/clerk-react';
import type { AppRole } from '@/types/roles';
import type { AuthHeaders, AuthState, AuthUser, CurrentUser } from '../types';

export function useAuthState(): AuthState {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const signedIn = !!isSignedIn;
  const id = userId ?? null;
  return useMemo(() => ({ isLoaded, isSignedIn: signedIn, userId: id }), [isLoaded, signedIn, id]);
}

export function useAuthHeaders(): AuthHeaders {
  const { getToken } = useAuth();
  return useCallback(async (): Promise<Record<string, string>> => {
    const token = await getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, [getToken]);
}

function validRole(value: unknown): AppRole | undefined {
  return value === 'admin' || value === 'operator' || value === 'analyst' || value === 'explorer'
    ? value
    : undefined;
}

export function useCurrentUser(): CurrentUser {
  const { user, isLoaded } = useUser();
  const reload = useCallback(async () => {
    await user?.reload?.();
  }, [user]);
  const role = validRole((user?.publicMetadata as Record<string, unknown> | undefined)?.role);
  const present = !!user;
  const id = user?.id ?? '';
  const name = user ? (user.fullName ?? '').trim() || user.username?.trim() || '' : '';
  const email = user?.primaryEmailAddress?.emailAddress ?? '';
  // Stable identity: the object only changes when id, name or email do, so
  // consumers can put `user` in effect dependency lists.
  const authUser = useMemo<AuthUser | null>(
    () => (present ? { id, name, email } : null),
    [present, id, name, email],
  );
  // A Clerk session is always a user's: break-glass exists in OIDC mode only.
  return useMemo(
    () => ({ isLoaded, user: authUser, role, sessionKind: 'user' as const, reload }),
    [isLoaded, authUser, role, reload],
  );
}

export function useSignOut(): () => Promise<void> {
  const { signOut } = useClerk();
  return useCallback(async (): Promise<void> => {
    await signOut();
  }, [signOut]);
}
