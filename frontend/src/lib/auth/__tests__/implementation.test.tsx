import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, renderHook, screen } from '@testing-library/react';
import {
  AuthProvider,
  ProfileScreen,
  SignedInOnly,
  SignInScreen,
  SignUpScreen,
  hasAuthImplementation,
  noteSignInClick,
  setAuthImplementation,
  useAuthConfig,
  useAuthHeaders,
  useAuthState,
  useCurrentUser,
  useSignOut,
} from '@/lib/auth';
import type { AuthImplementation } from '@/lib/auth/types';
import { clerkAuth } from '@/lib/auth/clerk';

const fake = (over: Partial<AuthImplementation> = {}): AuthImplementation => ({
  config: { mode: 'oidc', providerName: 'Contoso' },
  useAuthState: () => ({ isLoaded: true, isSignedIn: true, userId: 'ou_1' }),
  useAuthHeaders: () => async () => ({ 'X-CSRF-Token': 'c' }),
  useCurrentUser: () => ({ isLoaded: true, user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'admin', sessionKind: 'user', reload: async () => {} }),
  useSignOut: () => async () => {},
  AuthProvider: ({ children }) => <div data-testid="provider">{children}</div>,
  SignedInOnly: ({ children }) => <>{children}</>,
  SignInScreen: () => <p>sign in here</p>, SignUpScreen: () => null, ProfileScreen: () => null,
  ...over,
});

// The Clerk implementation is what the seam registers when it loads.
afterEach(() => setAuthImplementation(clerkAuth));

describe('auth seam implementation', () => {
  it('delegates every hook and component to the registered implementation', () => {
    setAuthImplementation(fake());
    function Probe() {
      return <p>{useAuthState().userId} {useCurrentUser().user?.name} {useAuthConfig().providerName}</p>;
    }
    render(<AuthProvider><Probe /><SignInScreen /></AuthProvider>);
    expect(screen.getByTestId('provider')).toHaveTextContent('ou_1 Ana Contoso');
    expect(screen.getByText('sign in here')).toBeInTheDocument();
  });

  it('delegates the header and sign-out hooks and the other screens too', async () => {
    const signOut = vi.fn(async () => {});
    setAuthImplementation(fake({
      useSignOut: () => signOut,
      SignedInOnly: ({ children }) => <section data-testid="gate">{children}</section>,
      SignUpScreen: () => <p>sign up here</p>,
      ProfileScreen: () => <p>profile here</p>,
    }));
    expect(await renderHook(() => useAuthHeaders()).result.current()).toEqual({ 'X-CSRF-Token': 'c' });
    await renderHook(() => useSignOut()).result.current();
    expect(signOut).toHaveBeenCalledTimes(1);
    render(<SignedInOnly><SignUpScreen /><ProfileScreen /></SignedInOnly>);
    expect(screen.getByTestId('gate')).toHaveTextContent('sign up here');
    expect(screen.getByTestId('gate')).toHaveTextContent('profile here');
  });

  it('throws a clear error when a hook runs before the mode is loaded', () => {
    setAuthImplementation(null);
    expect(hasAuthImplementation()).toBe(false);
    // React logs the error it rethrows; this one is expected.
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => renderHook(() => useAuthState())).toThrow('The sign-in mode is not loaded yet');
    } finally {
      quiet.mockRestore();
    }
  });

  it('has the Clerk implementation registered for tests, in Clerk mode', () => {
    expect(hasAuthImplementation()).toBe(true);
    expect(renderHook(() => useAuthConfig()).result.current).toEqual({ mode: 'clerk' });
    const { result, rerender } = renderHook(() => useAuthConfig());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(renderHook(() => useAuthState()).result.current.userId).toBe('test-user-001');   // through the global Clerk mock
  });

  it('noteSignInClick does nothing without a mode or without the method, and calls the mode\'s method when present', () => {
    setAuthImplementation(null);
    expect(() => noteSignInClick()).not.toThrow();
    setAuthImplementation(fake());
    expect(() => noteSignInClick()).not.toThrow();
    const note = vi.fn();
    setAuthImplementation(fake({ noteSignInClick: note }));
    noteSignInClick();
    expect(note).toHaveBeenCalledTimes(1);
  });
});
