import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const clerk = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: true, userId: 'user_1' as string | null, getToken: vi.fn() },
  user: null as unknown, userLoaded: true, signOut: vi.fn(),
}));
vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => clerk.auth,
  useUser: () => ({ user: clerk.user, isLoaded: clerk.userLoaded, isSignedIn: clerk.user !== null }),
  useClerk: () => ({ signOut: clerk.signOut }),
}));

import { useAuthState, useAuthHeaders, useCurrentUser, useSignOut } from '@/lib/auth';

beforeEach(() => { clerk.auth.getToken.mockReset(); clerk.user = null; clerk.auth.userId = 'user_1'; });

describe('auth seam over Clerk', () => {
  it('reports the signed-in state and user id', () => {
    expect(renderHook(() => useAuthState()).result.current)
      .toEqual({ isLoaded: true, isSignedIn: true, userId: 'user_1' });
    clerk.auth.userId = null;
    expect(renderHook(() => useAuthState()).result.current.userId).toBeNull();
  });
  it('sends a bearer when Clerk has a token, and nothing when it has none', async () => {
    clerk.auth.getToken.mockResolvedValue('jwt');
    expect(await renderHook(() => useAuthHeaders()).result.current()).toEqual({ Authorization: 'Bearer jwt' });
    clerk.auth.getToken.mockResolvedValue(null);
    expect(await renderHook(() => useAuthHeaders()).result.current()).toEqual({});
  });
  it('maps the user: full name, else username; primary email; role from public metadata', () => {
    clerk.user = { id: 'user_1', fullName: ' Ada Lovelace ', username: 'ada',
      primaryEmailAddress: { emailAddress: 'ada@example.com' }, publicMetadata: { role: 'operator' }, reload: vi.fn() };
    const { user, role } = renderHook(() => useCurrentUser()).result.current;
    expect(user).toEqual({ id: 'user_1', name: 'Ada Lovelace', email: 'ada@example.com' });
    expect(role).toBe('operator');
  });
  it('a user with no name and no email has empty strings, and an unknown role is no role', () => {
    clerk.user = { id: 'user_2', publicMetadata: { role: 'owner' }, reload: vi.fn() };
    const { user, role } = renderHook(() => useCurrentUser()).result.current;
    expect(user).toEqual({ id: 'user_2', name: '', email: '' });
    expect(role).toBeUndefined();
  });
  it('signs out through Clerk', async () => {
    await renderHook(() => useSignOut()).result.current();
    expect(clerk.signOut).toHaveBeenCalled();
  });
});
