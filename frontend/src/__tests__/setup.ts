import '@testing-library/jest-dom/vitest';
import { beforeEach, vi } from 'vitest';
import { setAuthImplementation } from '@/lib/auth';

// Mock Clerk globally for all frontend tests
vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => ({
    isSignedIn: true,
    isLoaded: true,
    userId: 'test-user-001',
    getToken: vi.fn().mockResolvedValue('test-jwt-token'),
  }),
  useUser: () => ({
    user: { id: 'test-user-001', firstName: 'Test', lastName: 'User' },
    isLoaded: true,
    isSignedIn: true,
  }),
  useClerk: () => ({
    signOut: vi.fn(),
  }),
  ClerkProvider: ({ children }: { children: React.ReactNode }) => children,
  SignedIn: ({ children }: { children: React.ReactNode }) => children,
  SignedOut: () => null,
  RedirectToSignIn: () => null,
}));

// The app loads its sign-in mode from the backend before it renders
// (lib/auth/boot.ts). Tests run in Clerk mode. The Clerk implementation is
// imported in a hook, not at the top of this file: a hook runs after the test
// file has registered its own vi.mock('@clerk/clerk-react'), if it has one, so
// the Clerk code binds to that mock. Imported here, it would bind to the mock
// above in every file.
beforeEach(async () => {
  const { clerkAuth } = await import('@/lib/auth/clerk');
  setAuthImplementation(clerkAuth);
});
