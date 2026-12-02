import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Response as TestResponse } from 'supertest';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';
import { configFor, startFakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../__tests__/helpers/fakeOidcProvider.js';
import type { OidcConfig } from '../../services/auth/authConfig.js';

const saved = vi.hoisted(() => {
  const secret = process.env.ENCRYPTION_SECRET;
  process.env.AUTH_MODE = 'oidc';
  process.env.ENCRYPTION_SECRET = 'a'.repeat(32);
  return { secret };
});
vi.mock('@clerk/express', () => { throw new Error('Clerk was loaded in OIDC mode'); });
vi.mock('@clerk/backend', () => { throw new Error('Clerk was loaded in OIDC mode'); });
afterAll(() => {
  delete process.env.AUTH_MODE;
  if (saved.secret === undefined) delete process.env.ENCRYPTION_SECRET;
  else process.env.ENCRYPTION_SECRET = saved.secret;
});

let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => testDb,
}));

// The redeem function throws on demand, to stand for a database error.
const redeemFails = vi.hoisted(() => ({ on: false }));
vi.mock('../../services/auth/breakGlass.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/auth/breakGlass.js')>();
  return {
    ...real,
    redeemBreakGlassToken: (token: string, now?: Date) => {
      if (redeemFails.on) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return real.redeemBreakGlassToken(token, now);
    },
  };
});

// Making a break-glass session fails on demand.
const createFails = vi.hoisted(() => ({ on: false }));
vi.mock('../../services/auth/sessions.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/auth/sessions.js')>();
  return {
    ...real,
    createSession: (...args: Parameters<typeof real.createSession>) => {
      if (createFails.on && args[0].kind === 'break_glass') throw new Error('disk full');
      return real.createSession(...args);
    },
  };
});

const { createAuthRouter, logSafeUrl } = await import('../auth.routes.js');
const { buildSessionAuth } = await import('../../middleware/authChain.js');
const { createOidcClient } = await import('../../services/auth/oidcClient.js');
const { setAuthConfigForTests } = await import('../../services/auth/authConfig.js');
const { createBreakGlassToken } = await import('../../services/auth/breakGlass.js');
const { createSession, findSession } = await import('../../services/auth/sessions.js');
const { upsertSignedInUser } = await import('../../services/auth/authUsers.js');

let p: FakeProvider;
let config: OidcConfig;
let app: express.Express;
let warn: MockInstance<typeof console.warn>;
let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;

async function buildApp(cfg: OidcConfig): Promise<express.Express> {
  const a = express();
  a.use(express.json());
  a.use(await buildSessionAuth(cfg));
  a.use('/api/auth', createAuthRouter(cfg, { client: createOidcClient(cfg) }));
  return a;
}

beforeEach(async () => {
  redeemFails.on = false;
  createFails.on = false;
  testDb = createTestDatabase();
  p = await startFakeProvider();
  config = configFor(p);
  setAuthConfigForTests(config);
  app = await buildApp(config);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  setAuthConfigForTests(null);
  await p.close();
});

const SESSION = 'achilles_session';
const REFUSED = '/signed-out?reason=break-glass';
const fresh = (): string => createBreakGlassToken(testDb).token;
const link = (t: string): string => `/api/auth/break-glass?t=${encodeURIComponent(t)}`;
const rows = (): Array<{ user_id: string; role: string; kind: string; created_at: string; expires_at: string }> =>
  testDb.prepare('SELECT user_id, role, kind, created_at, expires_at FROM auth_sessions WHERE kind = ?').all('break_glass') as never;
function setCookies(res: TestResponse): string[] {
  const h = res.headers['set-cookie'] as unknown;
  if (Array.isArray(h)) return h.map(String);
  return typeof h === 'string' ? [h] : [];
}
const allLogs = (): string => [warn, log, error].flatMap((s) => s.mock.calls.map((c) => c.join(' '))).join('\n');

describe('GET /api/auth/break-glass', () => {
  it('a fresh link opens a 60-minute session', async () => {
    const res = await request(app).get(link(fresh()));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    const cookies = setCookies(res);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(new RegExp(`^${SESSION}=[A-Za-z0-9_-]{43};`));
    expect(cookies[0]).toContain('Max-Age=3600');
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('SameSite=Lax');
    expect(cookies[0]).toContain('Path=/');
    const [row, ...rest] = rows();
    expect(rest).toHaveLength(0);
    expect(row.kind).toBe('break_glass');
    expect(row.user_id).toBe('break-glass');
    expect(row.role).toBe('admin');
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(60 * 60_000);
    // The cookie is the one the row belongs to.
    const value = /^achilles_session=([^;]+)/.exec(cookies[0])![1];
    const found = findSession(value, { idleMinutes: config.sessionIdleMinutes, maxHours: config.sessionMaxHours });
    expect(found?.kind).toBe('break_glass');
  });

  it('the same link a second time is refused', async () => {
    const t = fresh();
    await request(app).get(link(t));
    const again = await request(app).get(link(t));
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe(REFUSED);
    expect(setCookies(again)).toHaveLength(0);
    expect(again.headers['referrer-policy']).toBe('no-referrer');
    expect(again.headers['cache-control']).toBe('no-store');
    expect(rows()).toHaveLength(1);
  });

  it('an expired, an unknown and a missing token are refused the same way', async () => {
    const t = fresh();
    testDb.prepare('UPDATE auth_break_glass_tokens SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
    const unknown = 'A'.repeat(43);
    for (const url of [link(t), link(unknown), '/api/auth/break-glass', '/api/auth/break-glass?t=', '/api/auth/break-glass?t=a&t=b']) {
      const res = await request(app).get(url);
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe(REFUSED);
      expect(setCookies(res)).toHaveLength(0);
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
    expect(rows()).toHaveLength(0);
  });

  it('two requests at once: one session', async () => {
    const t = fresh();
    const [a, b] = await Promise.all([request(app).get(link(t)), request(app).get(link(t))]);
    expect([a.headers.location, b.headers.location].sort()).toEqual(['/', REFUSED].sort());
    expect(rows()).toHaveLength(1);
  });

  it('it replaces a session the browser carried', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), null,
    );
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const res = await request(app).get(link(fresh())).set('Cookie', `${SESSION}=${carried.cookieValue}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('a refused link leaves a carried session untouched', async () => {
    const carried = createSession({ userId: 'someone', role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const res = await request(app).get(link('B'.repeat(43))).set('Cookie', `${SESSION}=${carried.cookieValue}`);
    expect(res.headers.location).toBe(REFUSED);
    expect(setCookies(res)).toHaveLength(0);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).not.toBeNull();
  });

  it('a carried session is not checked with the provider first', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), 'refresh-token-1',
    );
    // A refresh token and a check that is due: any other request with this
    // session would ask the provider.
    testDb.prepare('UPDATE auth_users SET validated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 30 * 24 * 3_600_000).toISOString(), user.id);
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 24 * 60 });
    p.down(true);
    const before = p.requestUrls().length;
    const res = await request(app).get(link(fresh())).set('Cookie', `${SESSION}=${carried.cookieValue}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
    expect(p.requestUrls().length).toBe(before);
  });

  it('a link clicked from another site works for someone who holds a session', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), null,
    );
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const res = await request(app).get(link(fresh()))
      .set('Cookie', `${SESSION}=${carried.cookieValue}`)
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Origin', 'https://mail.example.invalid');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
    expect(setCookies(res)[0]).toMatch(/^achilles_session=/);
    expect(rows()).toHaveLength(1);
  });

  it('a session that cannot be made loses nothing: 500, the carried session still works', async () => {
    const carried = createSession({ userId: 'someone', role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    createFails.on = true;
    const res = await request(app).get(link(fresh())).set('Cookie', `${SESSION}=${carried.cookieValue}`);
    expect(res.status).toBe(500);
    expect(setCookies(res)).toHaveLength(0);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('a database error is a 500, not a refused link, and sets no cookie', async () => {
    const t = fresh();
    const carried = createSession({ userId: 'someone', role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    redeemFails.on = true;
    const res = await request(app).get(link(t)).set('Cookie', `${SESSION}=${carried.cookieValue}`);
    expect(res.status).toBe(500);
    expect(setCookies(res)).toHaveLength(0);
    expect(allLogs()).not.toContain(t);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).not.toBeNull();
    redeemFails.on = false;
    // The token was not spent.
    expect((await request(app).get(link(t))).headers.location).toBe('/');
  });

  it('the route does not exist in Clerk mode', async () => {
    const clerkApp = express().use('/api/auth', createAuthRouter({ mode: 'clerk' }));
    expect((await request(clerkApp).get(link(fresh()))).status).toBe(404);
  });

  it('POST is 405', async () => {
    const res = await request(app).post('/api/auth/break-glass');
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET');
  });

  it('it is rate limited', async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await request(app).get(link('C'.repeat(43)))).status;
    expect(last).toBe(429);
  });

  it('the request log line holds no token', () => {
    expect(logSafeUrl('/api/auth/break-glass?t=abc')).toBe('/api/auth/break-glass?[redacted]');
    expect(logSafeUrl('/API/Auth/Break-Glass/?t=abc')).toBe('/API/Auth/Break-Glass/?[redacted]');
    expect(logSafeUrl('/api/auth/break-glass')).toBe('/api/auth/break-glass');
  });

  it('use and refusals are logged without the token', async () => {
    const t = fresh();
    const created = (testDb.prepare('SELECT created_at FROM auth_break_glass_tokens').get() as { created_at: string }).created_at;
    await request(app).get(link(t));
    await request(app).get(link(t));
    await request(app).get(link('D'.repeat(43)));
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(new RegExp(`^\\[auth\\] Break-glass session opened \\(link made ${created.replace(/[.]/g, '\\.')}\\) from \\S+$`));
    expect(lines[1]).toMatch(/^\[auth\] Break-glass link refused \(used\) from \S+$/);
    expect(lines[2]).toMatch(/^\[auth\] Break-glass link refused \(unknown\) from \S+$/);
    expect(allLogs()).not.toContain(t);
    const hash = createHash('sha256').update(t).digest('hex');
    expect(allLogs()).not.toContain(hash);
  });
});
