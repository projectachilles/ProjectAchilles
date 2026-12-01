import { useCallback } from 'react';
import { useAuth, useClerk, useUser } from '@clerk/clerk-react';
import type { AppRole } from '@/types/roles';
import type { AuthHeaders, AuthState, CurrentUser } from '../types';

export function useAuthState(): AuthState {
  const { isLoaded, isSignedIn, userId } = useAuth();
  return { isLoaded, isSignedIn: !!isSignedIn, userId: userId ?? null };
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
  if (!user) return { isLoaded, user: null, role: undefined, reload };
  const role = validRole((user.publicMetadata as Record<string, unknown> | undefined)?.role);
  return {
    isLoaded,
    user: {
      id: user.id,
      name: (user.fullName ?? '').trim() || user.username || '',
      email: user.primaryEmailAddress?.emailAddress ?? '',
    },
    role,
    reload,
  };
}

export function useSignOut(): () => Promise<void> {
  const { signOut } = useClerk();
  return useCallback(async (): Promise<void> => {
    await signOut();
  }, [signOut]);
}
