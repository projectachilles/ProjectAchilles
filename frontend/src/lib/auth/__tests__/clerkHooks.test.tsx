import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const clerk = vi.hoisted(() => ({
  auth: { isLoaded: true as boolean, isSignedIn: true as boolean | undefined, userId: 'user_1' as string | null | undefined, getToken: vi.fn() },
  user: null as unknown, userLoaded: true as boolean, signOut: vi.fn(),
}));
vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => clerk.auth,
  useUser: () => ({ user: clerk.user, isLoaded: clerk.userLoaded, isSignedIn: clerk.user !== null }),
  useClerk: () => ({ signOut: clerk.signOut }),
}));

import { useAuthState, useAuthHeaders, useCurrentUser, useSignOut } from '@/lib/auth';

beforeEach(() => {
  clerk.auth.getToken.mockReset(); clerk.user = null; clerk.auth.userId = 'user_1';
  clerk.auth.isLoaded = true; clerk.auth.isSignedIn = true; clerk.userLoaded = true;
});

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
  it('a Clerk session is always a user session, with no end the seam knows', () => {
    clerk.user = { id: 'user_1', fullName: 'Ada', publicMetadata: { role: 'admin' }, reload: vi.fn() };
    const cur = renderHook(() => useCurrentUser()).result.current;
    expect(cur.sessionKind).toBe('user');
    expect(cur.sessionExpiresAt).toBeUndefined();
    clerk.user = null;
    expect(renderHook(() => useCurrentUser()).result.current.sessionKind).toBe('user');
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
  it('trims the username, as the account row does, when the full name is blank', () => {
    clerk.user = { id: 'user_3', fullName: '   ', username: ' ada ', reload: vi.fn() };
    expect(renderHook(() => useCurrentUser()).result.current.user)
      .toEqual({ id: 'user_3', name: 'ada', email: '' });
  });
  it('a signed-in user Clerk gives without an id is still a user, with an empty id', () => {
    clerk.user = { fullName: 'Ada Lovelace' };
    expect(renderHook(() => useCurrentUser()).result.current.user)
      .toEqual({ id: '', name: 'Ada Lovelace', email: '' });
  });
  it('keeps the same user and state objects across renders, and changes them when the data changes', () => {
    clerk.user = { id: 'user_1', fullName: 'Ada', reload: vi.fn() };
    const hook = renderHook(() => ({ cur: useCurrentUser(), state: useAuthState() }));
    const first = hook.result.current;
    hook.rerender();
    expect(hook.result.current.cur.user).toBe(first.cur.user);
    expect(hook.result.current.cur).toBe(first.cur);
    expect(hook.result.current.state).toBe(first.state);
    clerk.user = { id: 'user_1', fullName: 'Ada Byron', reload: vi.fn() };
    hook.rerender();
    expect(hook.result.current.cur.user).not.toBe(first.cur.user);
    expect(hook.result.current.cur.user?.name).toBe('Ada Byron');
    clerk.auth.userId = 'user_9';
    hook.rerender();
    expect(hook.result.current.state).not.toBe(first.state);
  });
  it('reload does nothing, and resolves, when there is no user', async () => {
    await expect(renderHook(() => useCurrentUser()).result.current.reload()).resolves.toBeUndefined();
  });
  it("reload reloads the Clerk user once, so a changed role is read without a page refresh", async () => {
    const reload = vi.fn().mockResolvedValue(undefined);
    clerk.user = { id: 'user_1', fullName: 'Ada', reload };
    await renderHook(() => useCurrentUser()).result.current.reload();
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it("maps Clerk's not-yet-loaded shape to not loaded, signed out, no user", () => {
    Object.assign(clerk.auth, { isLoaded: false, isSignedIn: undefined, userId: undefined });
    clerk.userLoaded = false;
    clerk.user = undefined;
    expect(renderHook(() => useAuthState()).result.current)
      .toEqual({ isLoaded: false, isSignedIn: false, userId: null });
    const cur = renderHook(() => useCurrentUser()).result.current;
    expect(cur.isLoaded).toBe(false);
    expect(cur.user).toBeNull();
    expect(cur.role).toBeUndefined();
  });
});
