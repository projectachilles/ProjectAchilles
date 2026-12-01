import { describe, it, expect, vi } from 'vitest';

// AUTH_MODE is unset: Clerk mode. The claims fallback imports clerkClient,
// which clerk-mock.ts does not provide, so the mock is defined here.
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  clerkClient: { users: { getUser: vi.fn() } },
}));

const { buildSessionAuth } = await import('../authChain.js');

describe('buildSessionAuth in Clerk mode', () => {
  it('is Clerk auth followed by the claims fallback', async () => {
    const chain = await buildSessionAuth({ mode: 'clerk' });
    expect(chain).toHaveLength(2);
    expect(chain[0]).toBe((await import('../clerk.middleware.js')).clerkAuth);
    expect(typeof chain[1]).toBe('function');
  });
});
