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

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('/api/users with Clerk user administration', () => {
  it('GET / lists users in the shape the Users page reads', async () => {
    getUserList.mockResolvedValue({
      data: [{
        id: 'user_1', firstName: 'Jane', lastName: 'Doe', imageUrl: 'http://img/1',
        emailAddresses: [{ emailAddress: 'jane@x.io' }], publicMetadata: { role: 'analyst' },
        lastActiveAt: 111, createdAt: 222,
      }],
    });
    const res = await request(await makeApp()).get('/api/users');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: [{
        id: 'user_1', firstName: 'Jane', lastName: 'Doe', email: 'jane@x.io', imageUrl: 'http://img/1',
        role: 'analyst', lastActiveAt: 111, createdAt: 222,
      }],
    });
  });

  it('POST /invite returns the invitation with the requested role', async () => {
    createInvitation.mockResolvedValue({ id: 'inv_1', emailAddress: 'new@x.io', status: 'pending', createdAt: 333 });
    const res = await request(await makeApp()).post('/api/users/invite').send({ email: 'new@x.io', role: 'operator' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { id: 'inv_1', emailAddress: 'new@x.io', role: 'operator', status: 'pending', createdAt: 333 },
    });
  });

  it('POST /invite relays Clerk\'s rejection with its status and message', async () => {
    createInvitation.mockRejectedValue({ status: 422, errors: [{ longMessage: 'Already a member' }] });
    const res = await request(await makeApp()).post('/api/users/invite').send({ email: 'new@x.io', role: 'operator' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ success: false, error: 'Already a member' });
  });

  it.each([
    [401, 502],
    [403, 502],
    [407, 502],
    [400, 400],
    [429, 429],
    [undefined, 500],
    [99, 500],
  ])('POST /invite answers a Clerk status of %s as %s with Clerk\'s message (the admin\'s own session was not refused)', async (clerkStatus, expected) => {
    createInvitation.mockRejectedValue({ status: clerkStatus, errors: [{ longMessage: 'Clerk says no' }] });
    const res = await request(await makeApp()).post('/api/users/invite').send({ email: 'new@x.io', role: 'operator' });
    expect(res.status).toBe(expected);
    expect(res.body).toEqual({ success: false, error: 'Clerk says no' });
  });

  it('GET /invitations lists pending invitations', async () => {
    getInvitationList.mockResolvedValue({
      data: [{ id: 'inv_1', emailAddress: 'new@x.io', publicMetadata: { role: 'analyst' }, status: 'pending', createdAt: 333 }],
    });
    const res = await request(await makeApp()).get('/api/users/invitations');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: [{ id: 'inv_1', emailAddress: 'new@x.io', role: 'analyst', status: 'pending', createdAt: 333 }],
    });
  });

  it('POST /invitations/:id/revoke revokes that invitation', async () => {
    revokeInvitation.mockResolvedValue({});
    const res = await request(await makeApp()).post('/api/users/invitations/inv_9/revoke');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(revokeInvitation).toHaveBeenCalledWith('inv_9');
  });
});
