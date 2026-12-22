import '@testing-library/jest-dom/vitest';
import { beforeEach, vi } from 'vitest';

// Mock Clerk globally for all frontend tests
vi.mock('@clerk/react', () => ({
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
  Show: ({ when, children }: { when: string; children: React.ReactNode }) => (when === 'signed-in' ? children : null),
  RedirectToSignIn: () => null,
}));

// The app loads its sign-in mode from the backend before it renders
// (lib/auth/boot.ts). Tests run in Clerk mode. Both modules are imported in a
// hook, not at the top of this file, so each test registers into the modules
// its own code will read:
// - the Clerk code binds to the test file's own vi.mock('@clerk/react')
//   when it has one (the hook runs after the file registered its mocks);
// - after a vi.resetModules() the registry is a fresh module, and the hook
//   imports that one.
// The registry comes from lib/auth/implementation, which @/lib/auth re-exports:
// a test file may mock @/lib/auth itself, without setAuthImplementation.
beforeEach(async () => {
  const [{ setAuthImplementation }, { clerkAuth }] = await Promise.all([
    import('@/lib/auth/implementation'),
    import('@/lib/auth/clerk'),
  ]);
  setAuthImplementation(clerkAuth);
});
