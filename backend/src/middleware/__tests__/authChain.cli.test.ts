import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { loadAuthConfig } from '../../services/auth/authConfig.js';

// The revocation lookup of a CLI token reads the database.
let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});

const { buildCliAuth, buildCliRoutes } = await import('../authChain.js');
const { cliTokenAudience } = await import('../cliAuth.middleware.js');
const { safeClerkAuth } = await import('../clerkAuthHelpers.js');

const SECRET = 'authchain-cli-test-secret';
const previousSecret = process.env.CLI_AUTH_SECRET;
process.env.CLI_AUTH_SECRET = SECRET;
afterAll(() => {
  if (previousSecret === undefined) delete process.env.CLI_AUTH_SECRET;
  else process.env.CLI_AUTH_SECRET = previousSecret;
});

beforeEach(() => {
  testDb = createTestDatabase();
});

const token = () => jwt.sign(
  { sub: 'user_x', org_id: 'default', role: 'admin', type: 'cli' },
  SECRET,
  { algorithm: 'HS256', issuer: 'projectachilles', audience: cliTokenAudience() },
);

const oidcConfig = loadAuthConfig({
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', CORS_ORIGIN: 'https://achilles.example.org',
  ENCRYPTION_SECRET: 'x'.repeat(32),
});

function appWith(chain: express.RequestHandler[]) {
  const app = express();
  if (chain.length > 0) app.use(chain);
  app.get('/who', (req, res) => res.json({ userId: safeClerkAuth(req)?.userId ?? null }));
  return app;
}

describe('buildCliAuth', () => {
  it('accepts a CLI token in Clerk mode', async () => {
    const chain = buildCliAuth({ mode: 'clerk' });
    expect(chain).toHaveLength(2);
    const res = await request(appWith(chain)).get('/who').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: 'user_x' });
  });

  it('is the limiter and the CLI token check in OIDC mode too, and a Clerk user id is no principal there', async () => {
    const chain = buildCliAuth(oidcConfig);
    expect(chain).toHaveLength(2);
    expect(chain.every((h) => typeof h === 'function')).toBe(true);
    const res = await request(appWith(chain)).get('/who').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: null });
  });
});

describe('buildCliRoutes', () => {
  it('returns the CLI device-flow router in Clerk mode', async () => {
    const routes = buildCliRoutes({ mode: 'clerk' });
    expect(routes).not.toBeNull();
    const app = express().use(express.json()).use('/api/cli/auth', routes!);
    const res = await request(app).post('/api/cli/auth/device-code');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      data: { device_code: expect.any(String), user_code: expect.any(String), poll_interval: 2 },
    });
    // The code was stored, so the device flow can go on from it.
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM cli_auth_codes').get()).toEqual({ n: 1 });
  });

  it('returns the same router in OIDC mode', async () => {
    const routes = buildCliRoutes(oidcConfig);
    expect(routes).not.toBeNull();
    expect(routes).toBe(buildCliRoutes({ mode: 'clerk' }));
    const app = express().use(express.json()).use('/api/cli/auth', routes!);
    const res = await request(app).post('/api/cli/auth/device-code');
    expect(res.status).toBe(200);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM cli_auth_codes').get()).toEqual({ n: 1 });
  });
});
