import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import type Database from 'better-sqlite3';

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});

const clerkCall = vi.fn();
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  clerkClient: {
    users: {
      getUserList: (...args: unknown[]) => clerkCall(...args),
      deleteUser: (...args: unknown[]) => clerkCall(...args),
      updateUserMetadata: (...args: unknown[]) => clerkCall(...args),
    },
    invitations: {
      createInvitation: (...args: unknown[]) => clerkCall(...args),
      getInvitationList: (...args: unknown[]) => clerkCall(...args),
      revokeInvitation: (...args: unknown[]) => clerkCall(...args),
    },
  },
}));
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = {
      userId: 'user_admin_1',
      tokenType: 'session_token',
      sessionClaims: { metadata: { role: 'admin' } },
    };
    next();
  },
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  getUserId: (auth: { userId?: string }) => auth?.userId,
}));

const { setIdentityDirectoryForTests } = await import('../../services/identity/directory.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');

async function makeApp() {
  const router = (await import('../users.routes.js')).default;
  const app = express();
  app.use(express.json());
  app.use('/api/users', router);
  app.use(errorHandler);
  return app;
}

const LISTED = [{
  id: 'user_9', firstName: 'Jane', lastName: 'Doe', email: 'jane@x.io', imageUrl: '',
  role: 'analyst' as const, lastActiveAt: null, createdAt: 1,
}];
const MANAGED = { success: false, error: 'Users are managed in your identity provider' };

beforeEach(() => {
  testDb = createTestDatabase();
  clerkCall.mockReset();
  testDb.prepare(`
    INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at)
    VALUES ('hash-a', 'user_1', 'default', 'admin', ?)
  `).run(new Date(Date.now() + 30 * 60 * 1000).toISOString());
  vi.spyOn(console, 'error').mockImplementation(() => {});
  setIdentityDirectoryForTests({
    getUser: async () => { throw new Error('unused'); },
    loadActiveCliUser: async () => { throw new Error('unused'); },
    listUsers: async () => LISTED,
    userAdmin: null,
    sessionAdmin: null,
  });
});

afterEach(() => {
  setIdentityDirectoryForTests(null);
  vi.restoreAllMocks();
});

describe('users managed in an identity provider (no user administration)', () => {
  it.each([
    ['POST /invite', (app: express.Express) => request(app).post('/api/users/invite').send({ email: 'a@x.io', role: 'analyst' })],
    ['PUT /:userId/role', (app: express.Express) => request(app).put('/api/users/user_1/role').send({ role: 'analyst' })],
    ['DELETE /:userId/role', (app: express.Express) => request(app).delete('/api/users/user_1/role')],
    ['DELETE /:userId', (app: express.Express) => request(app).delete('/api/users/user_1')],
    ['DELETE /:userId of the caller', (app: express.Express) => request(app).delete('/api/users/user_admin_1')],
    ['POST /invitations/:id/revoke', (app: express.Express) => request(app).post('/api/users/invitations/inv_1/revoke')],
  ])('%s answers 409, does not call the provider and keeps the CLI sessions', async (_name, call) => {
    const res = await call(await makeApp());
    expect(res.status).toBe(409);
    expect(res.body).toEqual(MANAGED);
    expect(clerkCall).not.toHaveBeenCalled();
    const n = (testDb.prepare('SELECT COUNT(*) AS n FROM cli_refresh_tokens WHERE user_id = ?').get('user_1') as { n: number }).n;
    expect(n).toBe(1);
  });

  it('GET / answers the directory\'s user list', async () => {
    const res = await request(await makeApp()).get('/api/users');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: LISTED });
    expect(clerkCall).not.toHaveBeenCalled();
  });

  it('GET /invitations answers an empty list', async () => {
    const res = await request(await makeApp()).get('/api/users/invitations');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: [] });
    expect(clerkCall).not.toHaveBeenCalled();
  });
});
