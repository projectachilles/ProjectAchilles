import { describe, it, expect } from 'vitest';
import type { Request } from 'express';
import { safeClerkAuth, isUserSession } from '../clerkAuthHelpers.js';
import { getUserId, getUserRole } from '../clerk.middleware.js';

describe('a request whose Clerk auth cannot be read', () => {
  const req = { auth: () => { throw new Error('Unexpected end of data'); } } as unknown as Request;
  it('reads as unauthenticated, never as an error', () => {
    expect(safeClerkAuth(req)).toBeUndefined();
    expect(isUserSession(safeClerkAuth(req) ?? {})).toBe(false);
    expect(getUserId(safeClerkAuth(req))).toBeUndefined();
    expect(getUserRole(safeClerkAuth(req))).toBeUndefined();
  });
});
