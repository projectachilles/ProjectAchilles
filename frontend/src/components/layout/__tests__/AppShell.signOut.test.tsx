import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setAuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

// The setup file's Clerk mock, with one sign-out function the test can see.
const clerk = vi.hoisted(() => ({ signOut: vi.fn() }));
vi.mock('@clerk/react', () => ({
  useAuth: () => ({ isSignedIn: true, isLoaded: true, userId: 'test-user-001', getToken: vi.fn().mockResolvedValue('test-jwt-token') }),
  useUser: () => ({ user: { id: 'test-user-001', firstName: 'Test', lastName: 'User' }, isLoaded: true, isSignedIn: true }),
  useClerk: () => ({ signOut: clerk.signOut }),
  ClerkProvider: ({ children }: { children: React.ReactNode }) => children,
  Show: ({ when, children }: { when: string; children: React.ReactNode }) => (when === 'signed-in' ? children : null),
  RedirectToSignIn: () => null,
}));
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ about: false }) }));
vi.mock('@/hooks/useAnalyticsAuth', () => ({ useAnalyticsAuth: () => ({ configured: true }) }));
vi.mock('@/hooks/useAppRole', () => ({
  useAppRole: () => 'admin',
  useCanAccessModule: () => true,
  useHasPermission: () => true,
}));
vi.mock('@/hooks/useOutdatedAgentCount', () => ({
  useOutdatedAgentCount: () => ({ outdatedCount: 0, loaded: true, registeredVersions: [], fleetByVersion: [] }),
}));
vi.mock('@/hooks/useAppHotkeys', () => ({ useAppHotkeys: () => undefined }));

import { AppShell } from '../AppShell';

const NOT_CONFIRMED = 'Sign-out could not be confirmed. Your session may still be open. Try again.';

const shell = () => render(<MemoryRouter><AppShell><div /></AppShell></MemoryRouter>);
// The sidebar renders once for desktop; the mobile sheet is closed.
const logOut = () => screen.getByRole('button', { name: /log out/i });

afterEach(() => setAuthImplementation(clerkAuth));

describe('AppShell log out', () => {
  it('shows why a sign-out failed, next to the button', async () => {
    const signOut = vi.fn(async (): Promise<void> => { throw new Error(NOT_CONFIRMED); });
    setAuthImplementation({ ...clerkAuth, useSignOut: () => signOut });
    shell();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { logOut().click(); });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent(NOT_CONFIRMED);

    // A new attempt clears the old message first.
    signOut.mockImplementationOnce(() => new Promise<void>(() => {}));
    await act(async () => { logOut().click(); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('in Clerk mode, signs out through Clerk and shows nothing', async () => {
    clerk.signOut.mockClear();
    shell();
    await act(async () => { logOut().click(); });
    expect(clerk.signOut).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
