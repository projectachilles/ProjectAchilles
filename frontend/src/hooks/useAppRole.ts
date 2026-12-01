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
 */
export function useHasPermission(...permissions: Permission[]): boolean {
  const role = useAppRole();
  return useMemo(() => {
    const granted = getPermissionsForRole(role);
    return permissions.every(p => granted.has(p));
  }, [role, ...permissions]);
}

/**
 * Check if the current user can access a module.
 */
export function useCanAccessModule(module: AppModule): boolean {
  const role = useAppRole();
  return useMemo(() => canAccessModule(role, module), [role, module]);
}
