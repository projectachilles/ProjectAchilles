import { describe, it, expect, vi } from 'vitest';

// setup.ts registers the Clerk implementation before every test. A test file
// that resets modules gets a fresh registry, and the next test must still find
// Clerk registered in it, since that is the registry its code reads.
describe('test set-up', () => {
  it('lets a test reset modules', () => {
    vi.resetModules();
  });

  it('registers Clerk in the registry the next test imports', async () => {
    const { hasAuthImplementation } = await import('@/lib/auth');
    expect(hasAuthImplementation()).toBe(true);
  });
});
