import { afterEach, describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { setAuthImplementation } from '@/lib/auth';
import type { CurrentUser } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import { ROLE_PERMISSIONS } from '@/types/roles';
import type { AppRole } from '@/types/roles';
import { useHasPermission } from '../useAppRole';

function signedIn(role: AppRole, sessionKind: CurrentUser['sessionKind']) {
  const current: CurrentUser = {
    isLoaded: true,
    user: { id: sessionKind === 'break_glass' ? 'break-glass' : 'ou_1', name: 'X', email: '' },
    role,
    sessionKind,
    reload: async () => {},
  };
  setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' }, useCurrentUser: () => current });
}

afterEach(() => setAuthImplementation(clerkAuth));

describe('useHasPermission', () => {
  it('a break-glass session has no settings:users:manage', () => {
    signedIn('admin', 'break_glass');
    expect(renderHook(() => useHasPermission('settings:users:manage')).result.current).toBe(false);
    // Asked together with a permission it holds, the answer is still no.
    expect(renderHook(() => useHasPermission('settings:platform:read', 'settings:users:manage')).result.current).toBe(false);
  });

  it('keeps every other admin permission', () => {
    signedIn('admin', 'break_glass');
    for (const permission of ROLE_PERMISSIONS.admin) {
      if (permission === 'settings:users:manage') continue;
      expect(renderHook(() => useHasPermission(permission)).result.current, permission).toBe(true);
    }
  });

  it('an administrator signed in as a user keeps settings:users:manage', () => {
    signedIn('admin', 'user');
    expect(renderHook(() => useHasPermission('settings:users:manage')).result.current).toBe(true);
  });
});
