import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const getUserList = vi.fn();
const createInvitation = vi.fn();
const getInvitationList = vi.fn();
const revokeInvitation = vi.fn();
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  clerkClient: {
    users: { getUserList: (...a: unknown[]) => getUserList(...a) },
    invitations: {
      createInvitation: (...a: unknown[]) => createInvitation(...a),
      getInvitationList: (...a: unknown[]) => getInvitationList(...a),
      revokeInvitation: (...a: unknown[]) => revokeInvitation(...a),
    },
  },
}));
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = { userId: 'user_admin_1', tokenType: 'session_token', sessionClaims: { metadata: { role: 'admin' } } };
    next();
  },
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  getUserId: (auth: { userId?: string }) => auth?.userId,
}));

const { errorHandler } = await import('../../middleware/error.middleware.js');

async function makeApp() {
  const router = (await import('../users.routes.js')).default;
  const app = express();
  app.use(express.json());
  app.use('/api/users', router);
  app.use(errorHandler);
  return app;
}

describe('POST /api/users/invite failures', () => {
  beforeEach(() => {
    createInvitation.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    [422, 422],
    [401, 502],
    [403, 502],
    [407, 502],
    [400, 400],
    [429, 429],
    [undefined, 500],
    [99, 500],
  ])('answers a Clerk status of %s as %s with Clerk\'s message', async (clerkStatus, expected) => {
    createInvitation.mockRejectedValue({ status: clerkStatus, errors: [{ longMessage: 'Clerk says no' }] });
    const res = await request(await makeApp()).post('/api/users/invite').send({ email: 'new@x.io', role: 'operator' });
    expect(res.status).toBe(expected);
    expect(res.body).toEqual({ success: false, error: 'Clerk says no' });
  });
});
