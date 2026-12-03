import { useMemo } from 'react';
import { useCurrentUser } from '@/lib/auth';
import type { AppRole, Permission, AppModule } from '@/types/roles';
import { getPermissionsForRole, canAccessModule } from '@/types/roles';

/**
 * Returns the current user's role from the auth seam.
 * Returns undefined if no role is set (= explorer read-only access).
 */
export function useAppRole(): AppRole | undefined {
  return useCurrentUser().role;
}

/**
 * Check if the current user has a specific permission.
 *
 * A break-glass session has an admin API key's permissions: an administrator's,
 * less `settings:users:manage`, which the backend refuses it.
 */
export function useHasPermission(...permissions: Permission[]): boolean {
  const { role, sessionKind } = useCurrentUser();
  return useMemo(() => {
    const granted = new Set(getPermissionsForRole(role));
    if (sessionKind === 'break_glass') granted.delete('settings:users:manage');
    return permissions.every(p => granted.has(p));
  }, [role, sessionKind, ...permissions]);
}

/**
 * Check if the current user can access a module.
 */
export function useCanAccessModule(module: AppModule): boolean {
  const role = useAppRole();
  return useMemo(() => canAccessModule(role, module), [role, module]);
}
