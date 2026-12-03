import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';
import '../../../__tests__/helpers/clerk-mock.js';

let testDb: Database.Database;

vi.mock('../../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});


const { agentEnrollmentRouter, adminEnrollmentRouter } = await import('../enrollment.routes.js');
const { createToken } = await import('../../../services/agent/enrollment.service.js');
const { errorHandler } = await import('../../../middleware/error.middleware.js');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/agent', agentEnrollmentRouter);
  app.use('/agent/admin', adminEnrollmentRouter);
  app.use(errorHandler);
  return app;
}

describe('enrollment routes', () => {
  beforeEach(() => {
    testDb = createTestDatabase();
  });

  describe('POST /agent/enroll', () => {
    it('returns 400 for missing fields', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/agent/enroll')
        .send({ token: 'test' });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toContain('Validation failed');
    });

    it('returns 400 for invalid OS', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/agent/enroll')
        .send({
          token: 'test',
          hostname: 'host',
          os: 'macos',
          arch: 'amd64',
          agent_version: '1.0.0',
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation failed');
    });

    it('returns 400 for invalid arch', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/agent/enroll')
        .send({
          token: 'test',
          hostname: 'host',
          os: 'linux',
          arch: 'x86',
          agent_version: '1.0.0',
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation failed');
    });

    it('returns 201 for valid enrollment', async () => {
      const app = createApp();
      const token = await createToken('org-001', 'user-001', 24, 5);

      const res = await request(app)
        .post('/agent/enroll')
        .send({
          token: token.token,
          hostname: 'test-host',
          os: 'linux',
          arch: 'amd64',
          agent_version: '1.0.0',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.agent_id).toBeDefined();
      expect(res.body.data.agent_key).toMatch(/^ak_/);
    });
  });

  describe('GET /agent/config', () => {
    it('returns server URL', async () => {
      const app = createApp();

      const res = await request(app).get('/agent/config');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.server_url).toBeDefined();
    });
  });

  describe('POST /agent/admin/tokens', () => {
    it('creates an enrollment token', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/agent/admin/tokens')
        .send({ org_id: 'org-001', ttl_hours: 48, max_uses: 10 });

      expect(res.status).toBe(201);
      expect(res.body.data.token).toMatch(/^acht_/);
      expect(res.body.data.max_uses).toBe(10);
    });

    it('uses the default organization without org_id for a caller with none', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/agent/admin/tokens')
        .send({});

      expect(res.status).toBe(201);
      const row = testDb.prepare('SELECT org_id FROM enrollment_tokens WHERE id = ?').get(res.body.data.id) as { org_id: string };
      expect(row.org_id).toBe('default');
    });
  });

  describe('GET /agent/admin/tokens', () => {
    it('lists tokens for an org', async () => {
      const app = createApp();
      await createToken('org-001', 'user-001');

      const res = await request(app)
        .get('/agent/admin/tokens')
        .query({ org_id: 'org-001' });

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
    });

    it('lists the default organization without org_id for a caller with none', async () => {
      const app = createApp();
      await createToken('default', 'user-001');
      await createToken('org-001', 'user-001');

      const res = await request(app).get('/agent/admin/tokens');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].org_id).toBe('default');
    });
  });

  describe('DELETE /agent/admin/tokens/:id', () => {
    it('revokes a token', async () => {
      const app = createApp();
      const token = await createToken('org-001', 'user-001');

      const res = await request(app).delete(`/agent/admin/tokens/${token.id}`);

      expect(res.status).toBe(200);
      expect(res.body.data.message).toBe('Token revoked');
    });
  });

  describe('org scoping of token admin routes', () => {
    function createAppAs(orgId: string) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).auth = { userId: 'user-002', orgId };
        next();
      });
      app.use('/agent/admin', adminEnrollmentRouter);
      app.use(errorHandler);
      return app;
    }

    it("refuses to list another org's tokens", async () => {
      await createToken('org-001', 'user-001');
      const res = await request(createAppAs('org-002')).get('/agent/admin/tokens').query({ org_id: 'org-001' });
      expect(res.status).toBe(403);
    });

    it('lists the caller org tokens', async () => {
      await createToken('org-002', 'user-002');
      const res = await request(createAppAs('org-002')).get('/agent/admin/tokens').query({ org_id: 'org-002' });
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
    });

    it('answers 400 for an org_id query that is not a string', async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).auth = { userId: 'user-003' };
        next();
      });
      app.use('/agent/admin', adminEnrollmentRouter);
      app.use(errorHandler);
      expect((await request(app).get('/agent/admin/tokens?org_id[a]=b')).status).toBe(400);
      expect((await request(app).get('/agent/admin/tokens?org_id=a&org_id=b')).status).toBe(400);
    });

    it('lists only the caller org tokens when org_id is omitted', async () => {
      await createToken('org-002', 'user-002');
      await createToken('default', 'user-002');
      const res = await request(createAppAs('org-002')).get('/agent/admin/tokens');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].org_id).toBe('org-002');
    });

    it('creates the token in the caller org when org_id is omitted', async () => {
      const res = await request(createAppAs('org-002')).post('/agent/admin/tokens').send({});
      expect(res.status).toBe(201);
      const row = testDb.prepare('SELECT org_id FROM enrollment_tokens WHERE id = ?').get(res.body.data.id) as { org_id: string };
      expect(row.org_id).toBe('org-002');
    });

    it('treats an empty org_id as omitted: the token goes to the caller org', async () => {
      const res = await request(createAppAs('org-002')).post('/agent/admin/tokens').send({ org_id: '' });
      expect(res.status).toBe(201);
      const row = testDb.prepare('SELECT org_id FROM enrollment_tokens WHERE id = ?').get(res.body.data.id) as { org_id: string };
      expect(row.org_id).toBe('org-002');
    });

    it('still refuses a sent org_id that is not the caller org, "default" included', async () => {
      const res = await request(createAppAs('org-002')).post('/agent/admin/tokens').send({ org_id: 'default' });
      expect(res.status).toBe(403);
    });

    it('rejects an org-less caller without org_id when REQUIRE_ORG_ISOLATION=true', async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).auth = { userId: 'user-003' };
        next();
      });
      app.use('/agent/admin', adminEnrollmentRouter);
      app.use(errorHandler);
      process.env.REQUIRE_ORG_ISOLATION = 'true';
      try {
        expect((await request(app).get('/agent/admin/tokens')).status).toBe(403);
        expect((await request(app).post('/agent/admin/tokens').send({})).status).toBe(403);
      } finally {
        delete process.env.REQUIRE_ORG_ISOLATION;
      }
    });

    it('rejects org-less callers when REQUIRE_ORG_ISOLATION=true', async () => {
      const token = await createToken('org-001', 'user-001');
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).auth = { userId: 'user-003' };
        next();
      });
      app.use('/agent/admin', adminEnrollmentRouter);
      app.use(errorHandler);
      process.env.REQUIRE_ORG_ISOLATION = 'true';
      try {
        expect((await request(app).get('/agent/admin/tokens').query({ org_id: 'org-001' })).status).toBe(403);
        expect((await request(app).delete(`/agent/admin/tokens/${token.id}`)).status).toBe(403);
        expect((await request(app).post('/agent/admin/tokens').send({ org_id: 'org-001' })).status).toBe(403);
      } finally {
        delete process.env.REQUIRE_ORG_ISOLATION;
      }
      const still = await request(createAppAs('org-001')).get('/agent/admin/tokens').query({ org_id: 'org-001' });
      expect(still.body.data).toHaveLength(1);
    });

    it("answers 404 for another org's token and does not revoke it", async () => {
      const token = await createToken('org-001', 'user-001');
      const res = await request(createAppAs('org-002')).delete(`/agent/admin/tokens/${token.id}`);
      expect(res.status).toBe(404);
      const still = await request(createAppAs('org-001')).get('/agent/admin/tokens').query({ org_id: 'org-001' });
      expect(still.body.data).toHaveLength(1);
    });
  });
});
