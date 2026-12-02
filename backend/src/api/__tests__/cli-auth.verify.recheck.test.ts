// /verify re-reads the session it was made with when it writes the approval:
// a session revoked while the request waited approves nothing.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import type Database from 'better-sqlite3';

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});
vi.mock('@clerk/express', () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  clerkClient: { users: {} },
}));
vi.mock('express-rate-limit', () => ({
  default: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../middleware/clerk.middleware.js', () => ({
  requireClerkAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  getUserId: (auth: { userId?: string }) => auth?.userId,
  getUserRole: () => 'admin',
}));
vi.mock('../../middleware/userSession.middleware.js', () => ({
  requireUserSession: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { createSession, revokeSession } = await import('../../services/auth/sessions.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const router = (await import('../cli-auth.routes.js')).default;

const CODE = 'ABCD-EFGH';
const row = () => testDb.prepare('SELECT verified_at, user_id FROM cli_auth_codes WHERE user_code = ?')
  .get(CODE) as { verified_at: string | null; user_id: string | null };

// What the session chain does, then (optionally) the revoke that lands during
// the provider exchange, before the handler writes.
function appFor(cookieValue: string | null, revokeBefore: boolean) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    (req as unknown as { auth: unknown }).auth = { userId: 'u_1', session: true };
    if (cookieValue) res.locals.oidcSession = { cookieValue };
    if (revokeBefore && cookieValue) revokeSession(cookieValue);
    next();
  });
  app.use('/api/cli/auth', router);
  app.use(errorHandler);
  return app;
}

beforeEach(() => {
  testDb = createTestDatabase();
  testDb.prepare(`INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at) VALUES ('h', ?, ?)`)
    .run(CODE, new Date(Date.now() + 5 * 60_000).toISOString());
});

describe('POST /api/cli/auth/verify in OIDC mode', () => {
  it('answers 401 and writes nothing when the caller session was revoked before the write', async () => {
    const { cookieValue } = createSession({ userId: 'u_1', role: 'admin', kind: 'oidc' }, { idleMinutes: 60, maxHours: 8 });
    const res = await request(appFor(cookieValue, true)).post('/api/cli/auth/verify').send({ user_code: CODE });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Not signed in');
    expect(row()).toEqual({ verified_at: null, user_id: null });
  });

  it('approves the code while the session is live', async () => {
    const { cookieValue } = createSession({ userId: 'u_1', role: 'admin', kind: 'oidc' }, { idleMinutes: 60, maxHours: 8 });
    const res = await request(appFor(cookieValue, false)).post('/api/cli/auth/verify').send({ user_code: CODE });
    expect(res.status).toBe(200);
    expect(row().user_id).toBe('u_1');
  });

  it('is unchanged without an OIDC session (Clerk mode)', async () => {
    const res = await request(appFor(null, false)).post('/api/cli/auth/verify').send({ user_code: CODE });
    expect(res.status).toBe(200);
    expect(row().user_id).toBe('u_1');
  });
});
