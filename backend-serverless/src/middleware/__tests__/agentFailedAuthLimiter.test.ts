import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import type { DbHelper } from '../../services/agent/database.js';
import { createTestDatabase, insertTestAgent } from '../../__tests__/helpers/db.js';

let testDb: DbHelper;
vi.mock('../../services/agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agent/database.js')>();
  return { ...actual, getDb: async () => testDb };
});

const { requireAgentAuth } = await import('../agentAuth.middleware.js');
const { AGENT_FAILED_AUTH_MAX, AGENT_FAILED_AUTH_WINDOW_MS, unknownAgentOverLimit } = await import('../agentFailedAuthLimiter.js');

const KEY = 'ak_known-agent-key';
const app = express();
app.set('trust proxy', 1);
app.get('/poll', requireAgentAuth, (_req, res) => { res.json({ ok: true }); });
const poll = (id: string, ip = '203.0.113.7', key = 'ak_guess') => request(app).get('/poll')
  .set({ authorization: `Bearer ${key}`, 'x-agent-id': id, 'x-forwarded-for': ip, 'x-request-timestamp': new Date().toISOString() });
const from = (ip: string) => ({ ip, headers: {} }) as never;

beforeEach(async () => {
  testDb = await createTestDatabase();
  await insertTestAgent(testDb, { id: 'agent-001', api_key_hash: await bcrypt.hash(KEY, 4) });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('failed sign-ins by unknown agent ids', () => {
  it('a burst with a new id each time runs no more compares than the limit, then gets 429', async () => {
    const compare = vi.spyOn(bcrypt, 'compare').mockImplementation(async () => false);
    const extra = 15;
    const answers = await Promise.all(Array.from({ length: AGENT_FAILED_AUTH_MAX + extra }, (_, i) => poll(`random-${i}`)));
    const of = (status: number) => answers.filter((a) => a.status === status);
    expect([of(401).length, of(429).length]).toEqual([AGENT_FAILED_AUTH_MAX, extra]);
    expect(compare).toHaveBeenCalledTimes(AGENT_FAILED_AUTH_MAX);
    expect(of(429)[0].headers['retry-after']).toBe('60');
  });

  it('an enrolled agent behind the same address still signs in, and is not counted', async () => {
    for (let i = 0; i <= AGENT_FAILED_AUTH_MAX; i++) await unknownAgentOverLimit(from('203.0.113.7'));
    expect((await poll('random')).status).toBe(429);
    expect((await poll('agent-001', '203.0.113.7', KEY)).status).toBe(200);
    expect((await poll('agent-001', '198.51.100.1', KEY)).status).toBe(200);
    expect(await testDb.all('SELECT client_key FROM agent_auth_failures')).toHaveLength(1);
  });

  it('each address has its own count, and a new window starts over', async () => {
    const start = Date.now();
    for (let i = 0; i < AGENT_FAILED_AUTH_MAX; i++) expect(await unknownAgentOverLimit(from('203.0.113.7'), start)).toBe(false);
    expect(await unknownAgentOverLimit(from('203.0.113.7'), start)).toBe(true);
    expect(await unknownAgentOverLimit(from('203.0.113.8'), start)).toBe(false);
    expect(await unknownAgentOverLimit(from('203.0.113.7'), start + AGENT_FAILED_AUTH_WINDOW_MS)).toBe(false);
  });

  it('drops the counts of addresses that went away', async () => {
    await unknownAgentOverLimit(from('203.0.113.7'), 1_000);
    await unknownAgentOverLimit(from('203.0.113.8'), 1_000 + AGENT_FAILED_AUTH_WINDOW_MS);
    expect(await testDb.all('SELECT client_key FROM agent_auth_failures')).toHaveLength(1);
  });
});
