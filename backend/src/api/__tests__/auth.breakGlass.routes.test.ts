import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import express from 'express';
import morgan from 'morgan';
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

// Counts the database reads, so a test can show a request made none.
const dbReads = vi.hoisted(() => ({ n: 0 }));
let testDb: Database.Database;
vi.mock('../../services/agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agent/database.js')>()),
  getDatabase: () => {
    dbReads.n++;
    return testDb;
  },
}));

// The redeem function throws on demand, to stand for a database error, and counts its calls.
const redeem = vi.hoisted(() => ({ fails: false, calls: 0 }));
vi.mock('../../services/auth/breakGlass.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/auth/breakGlass.js')>();
  return {
    ...real,
    redeemBreakGlassToken: (token: string, now?: Date) => {
      redeem.calls++;
      if (redeem.fails) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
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

const { createAuthRouter, logSafeUrl, breakGlassPage } = await import('../auth.routes.js');
const { buildSessionAuth } = await import('../../middleware/authChain.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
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

// Mounted as server.ts mounts them: both body parsers, the session chain, the
// router, then the project's error handler (it logs what reaches it).
async function buildApp(cfg: OidcConfig, before?: express.RequestHandler): Promise<express.Express> {
  const a = express();
  if (before) a.use(before);
  a.use(express.json());
  a.use(express.urlencoded({ extended: true }));
  a.use(await buildSessionAuth(cfg));
  a.use('/api/auth', createAuthRouter(cfg, { client: createOidcClient(cfg) }));
  a.use(errorHandler);
  return a;
}

beforeEach(async () => {
  redeem.fails = false;
  redeem.calls = 0;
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
const PATH = '/api/auth/break-glass';
const fresh = (): string => createBreakGlassToken(testDb).token;
const link = (t: string): string => `${PATH}?t=${encodeURIComponent(t)}`;
const rows = (): Array<{ user_id: string; role: string; kind: string; created_at: string; expires_at: string }> =>
  testDb.prepare('SELECT user_id, role, kind, created_at, expires_at FROM auth_sessions WHERE kind = ?').all('break_glass') as never;
const unspent = (): number =>
  (testDb.prepare('SELECT COUNT(*) AS n FROM auth_break_glass_tokens WHERE used_at IS NULL').get() as { n: number }).n;
function setCookies(res: TestResponse): string[] {
  const h = res.headers['set-cookie'] as unknown;
  if (Array.isArray(h)) return h.map(String);
  return typeof h === 'string' ? [h] : [];
}
const allLogs = (): string => [warn, log, error].flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))).join('\n');

// The form's POST as a browser on the console's own page sends it.
function open(t: string | string[] | null, opts: { cookie?: string; origin?: string | null; site?: string; path?: string } = {}) {
  let req = request(app).post(opts.path ?? PATH).type('form');
  const origin = opts.origin === undefined ? config.publicUrl : opts.origin;
  if (origin !== null) req = req.set('Origin', origin);
  if (opts.site) req = req.set('Sec-Fetch-Site', opts.site);
  if (opts.cookie) req = req.set('Cookie', opts.cookie);
  if (t === null) return req.send('');
  if (Array.isArray(t)) return req.send(t.map((v) => `t=${encodeURIComponent(v)}`).join('&'));
  return req.send(`t=${encodeURIComponent(t)}`);
}

describe('GET /api/auth/break-glass: a page with a button, nothing spent', () => {
  it('answers the page with the form and the token, and spends nothing', async () => {
    const t = fresh();
    redeem.calls = 0;
    dbReads.n = 0;
    const res = await request(app).get(link(t));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html; charset=utf-8/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('strict-origin');
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(setCookies(res)).toHaveLength(0);
    expect(res.text).toContain('<meta name="referrer" content="strict-origin">');
    expect(res.text).toContain('<title>Break-glass session</title>');
    expect(res.text).toContain('This opens a 60-minute administrator session on localhost:5173. The link works once.');
    expect(res.text).toContain('<form method="post" action="/api/auth/break-glass">');
    expect(res.text).toContain(`<input type="hidden" name="t" value="${t}">`);
    expect(res.text).toContain('<button type="submit">Open the break-glass session</button>');
    expect(res.text).not.toContain('This link is not complete');
    // No script, no style, no external resource.
    expect(res.text).not.toMatch(/<script|<style|style=|<link|src=/i);
    expect(redeem.calls).toBe(0);
    expect(dbReads.n).toBe(0);
    expect(unspent()).toBe(1);
    expect(rows()).toHaveLength(0);
    // Opened twice (a scanner, then the person): the link still works.
    await request(app).get(link(t));
    expect((await open(t)).headers.location).toBe('/dashboard');
  });

  // By the Fetch standard a form POST (a non-CORS request) sends `Origin: null`
  // when its referrer policy is no-referrer, and the CSRF guard refuses null:
  // the button did nothing in a real browser. strict-origin sends the console's
  // origin as Origin and as Referer, never the path or query (the token).
  it('lets the browser send its origin: strict-origin in the header and the meta, no rel="noreferrer"', async () => {
    const res = await request(app).get(link(fresh()));
    expect(res.headers['referrer-policy']).toBe('strict-origin');
    const metas = res.text.match(/<meta name="referrer" content="[^"]*">/g);
    expect(metas).toEqual(['<meta name="referrer" content="strict-origin">']);
    expect(res.text).not.toMatch(/noreferrer|no-referrer/i);
    expect(res.text).not.toMatch(/\brel=/);
  });

  it('its own Content-Security-Policy allows the form and nothing else', async () => {
    const res = await request(app).get(link(fresh()));
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/unsafe-inline|script-src|style-src/);
  });

  it('a link that is not complete gets the page without the form, and nothing is read', async () => {
    for (const url of [PATH, `${PATH}?t=`, `${PATH}?t=${'A'.repeat(42)}`, `${PATH}?t=${'A'.repeat(44)}`,
      `${PATH}?t=${'A'.repeat(42)}%2B`, `${PATH}?t=${'A'.repeat(43)}&t=${'B'.repeat(43)}`]) {
      dbReads.n = 0;
      const res = await request(app).get(url);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('strict-origin');
      expect(res.headers['x-robots-tag']).toBe('noindex');
      expect(res.text).toContain('This link is not complete. Copy the whole link from the server.');
      expect(res.text).not.toContain('<form');
      expect(res.text).not.toContain('name="t"');
      expect(dbReads.n).toBe(0);
    }
    expect(redeem.calls).toBe(0);
  });

  it('the page escapes what it shows', () => {
    const page = breakGlassPage('a<b>&"c', 'x"><script>');
    expect(page).toContain('on a&lt;b&gt;&amp;&quot;c.');
    expect(page).toContain('value="x&quot;&gt;&lt;script&gt;"');
    expect(page).not.toContain('<script>');
  });

  it('a session the browser carries is not checked with the provider and is left alone', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), 'refresh-token-1',
    );
    testDb.prepare('UPDATE auth_users SET validated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 30 * 24 * 3_600_000).toISOString(), user.id);
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 24 * 60 });
    p.down(true);
    const before = p.requestUrls().length;
    const res = await request(app).get(link(fresh())).set('Cookie', `${SESSION}=${carried.cookieValue}`)
      .set('Sec-Fetch-Site', 'cross-site').set('Origin', 'https://mail.example.invalid');
    expect(res.status).toBe(200);
    expect(p.requestUrls().length).toBe(before);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 24 * 60 })).not.toBeNull();
  });

  it('the route does not exist in Clerk mode', async () => {
    const clerkApp = express().use('/api/auth', createAuthRouter({ mode: 'clerk' }));
    expect((await request(clerkApp).get(link(fresh()))).status).toBe(404);
    expect((await request(clerkApp).post(PATH).type('form').send(`t=${fresh()}`)).status).toBe(404);
  });

  it('methods other than GET and POST are 405', async () => {
    for (const method of ['put', 'patch', 'delete', 'head'] as const) {
      const res = await request(app)[method](PATH);
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('GET, POST');
    }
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
});

describe('POST /api/auth/break-glass: the button opens the session', () => {
  it('a fresh link opens a 60-minute session', async () => {
    const res = await open(fresh());
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/dashboard');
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
    await open(t);
    const again = await open(t);
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe(REFUSED);
    expect(setCookies(again)).toHaveLength(0);
    expect(again.headers['referrer-policy']).toBe('no-referrer');
    expect(again.headers['cache-control']).toBe('no-store');
    expect(rows()).toHaveLength(1);
  });

  it('an expired, an unknown, a missing and a doubled token are refused the same way', async () => {
    const t = fresh();
    testDb.prepare('UPDATE auth_break_glass_tokens SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
    for (const body of [t, 'A'.repeat(43), null, '', [fresh(), fresh()]]) {
      const res = await open(body);
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe(REFUSED);
      expect(setCookies(res)).toHaveLength(0);
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
    expect(rows()).toHaveLength(0);
  });

  it('a token in the query is not read: the body is', async () => {
    const res = await request(app).post(link(fresh())).type('form').set('Origin', config.publicUrl).send('');
    expect(res.headers.location).toBe(REFUSED);
    expect(rows()).toHaveLength(0);
  });

  it('runs two requests in turn with one token: the conditional UPDATE lets one through', async () => {
    const t = fresh();
    const [a, b] = await Promise.all([open(t), open(t)]);
    expect([a.headers.location, b.headers.location].sort()).toEqual(['/dashboard', REFUSED].sort());
    expect(rows()).toHaveLength(1);
  });

  it('it replaces a session the browser carried', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), null,
    );
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const res = await open(fresh(), { cookie: `${SESSION}=${carried.cookieValue}` });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/dashboard');
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('a refused link leaves a carried session untouched', async () => {
    const carried = createSession({ userId: 'someone', role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const res = await open('B'.repeat(43), { cookie: `${SESSION}=${carried.cookieValue}` });
    expect(res.headers.location).toBe(REFUSED);
    expect(setCookies(res)).toHaveLength(0);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).not.toBeNull();
  });

  it('a carried session is not checked with the provider first, and needs no CSRF token', async () => {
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
    const res = await open(fresh(), { cookie: `${SESSION}=${carried.cookieValue}`, site: 'same-origin' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/dashboard');
    expect(p.requestUrls().length).toBe(before);
  });

  it('from the console\'s own page it works for someone who holds a session', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), null,
    );
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const res = await open(fresh(), { cookie: `${SESSION}=${carried.cookieValue}`, site: 'same-origin' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/dashboard');
    expect(setCookies(res)[0]).toMatch(/^achilles_session=/);
    expect(rows()).toHaveLength(1);
  });

  it('a POST from another site is refused, with or without a carried session, and spends nothing', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), null,
    );
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const t = fresh();
    for (const opts of [
      { origin: 'https://evil.example.invalid', site: 'cross-site' },
      { origin: 'https://evil.example.invalid' },
      { origin: 'null' },
      { origin: null },
      { site: 'cross-site' },
      { site: 'same-site' },
      { origin: 'https://evil.example.invalid', site: 'cross-site', cookie: `${SESSION}=${carried.cookieValue}` },
      { origin: null, cookie: `${SESSION}=${carried.cookieValue}` },
    ]) {
      const res = await open(t, opts);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ success: false, error: 'Cross-site request refused', code: 'cross_site' });
      expect(setCookies(res)).toHaveLength(0);
    }
    expect(redeem.calls).toBe(0);
    expect(unspent()).toBe(1);
    expect(rows()).toHaveLength(0);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).not.toBeNull();
    expect(allLogs()).not.toContain(t);
    // The same token from the console's own page still works.
    expect((await open(t)).headers.location).toBe('/dashboard');
  });

  it('only this route\'s POST skips the CSRF token: sign-out still needs it', async () => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), null,
    );
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    const res = await request(app).post('/api/auth/logout').set('Cookie', `${SESSION}=${carried.cookieValue}`)
      .set('Origin', config.publicUrl);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('csrf_token');
  });

  it('a session that cannot be made loses nothing: 500, the carried session still works', async () => {
    const carried = createSession({ userId: 'someone', role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    createFails.on = true;
    const t = fresh();
    const res = await open(t, { cookie: `${SESSION}=${carried.cookieValue}` });
    expect(res.status).toBe(500);
    expect(setCookies(res)).toHaveLength(0);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).not.toBeNull();
    expect(rows()).toHaveLength(0);
    expect(allLogs()).not.toContain(t);
    // Spending the link and making the session are one transaction: the
    // failed session leaves the link unspent.
    expect(unspent()).toBe(1);
    createFails.on = false;
    expect((await open(t)).headers.location).toBe('/dashboard');
  });

  it('a database error is a 500, not a refused link, and sets no cookie', async () => {
    const t = fresh();
    const carried = createSession({ userId: 'someone', role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 8 });
    redeem.fails = true;
    const res = await open(t, { cookie: `${SESSION}=${carried.cookieValue}` });
    expect(res.status).toBe(500);
    expect(setCookies(res)).toHaveLength(0);
    // The error handler logged the error: the line is there, the token is not.
    expect(error).toHaveBeenCalled();
    expect(allLogs()).toContain('database is locked');
    expect(allLogs()).not.toContain(t);
    expect(findSession(carried.cookieValue, { idleMinutes: 120, maxHours: 8 })).not.toBeNull();
    redeem.fails = false;
    // The token was not spent.
    expect((await open(t)).headers.location).toBe('/dashboard');
  });

  it('it shares the sign-in rate limit with the page', async () => {
    let last = 0;
    for (let i = 0; i < 30; i++) await request(app).get(link('C'.repeat(43)));
    last = (await open(fresh())).status;
    expect(last).toBe(429);
  });

  it('use and refusals are logged without the token', async () => {
    const t = fresh();
    const created = (testDb.prepare('SELECT created_at FROM auth_break_glass_tokens').get() as { created_at: string }).created_at;
    await request(app).get(link(t));
    await open(t);
    await open(t);
    await open('D'.repeat(43));
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(3);
    const opened = `[auth] Break-glass session opened (link made ${created}) from `;
    expect(lines[0].startsWith(opened)).toBe(true);
    expect(lines[0].slice(opened.length)).toMatch(/^\S+$/);
    expect(lines[1]).toMatch(/^\[auth\] Break-glass link refused \(used\) from \S+$/);
    expect(lines[2]).toMatch(/^\[auth\] Break-glass link refused \(unknown\) from \S+$/);
    expect(allLogs()).not.toContain(t);
    const hash = createHash('sha256').update(t).digest('hex');
    expect(allLogs()).not.toContain(hash);
  });

  it('the request log (morgan, as server.ts sets it up) shows neither the query\'s nor the body\'s token', async () => {
    const lines: string[] = [];
    morgan.token('url', (req) => logSafeUrl((req as express.Request).originalUrl || req.url || ''));
    const logged = await buildApp(config, morgan('dev', { stream: { write: (l: string) => { lines.push(l); } } }));
    const t = fresh();
    await request(logged).get(link(t));
    await request(logged).post(PATH).type('form').set('Origin', config.publicUrl).send(`t=${t}`);
    expect(lines).toHaveLength(2);
    expect(lines.join('')).toContain('/api/auth/break-glass');
    expect(lines.join('')).not.toContain(t);
  });
});

describe('the break-glass path, however its slashes and case are written', () => {
  // The spellings Express routes to the break-glass route.
  const ROUTED = ['/api/auth//break-glass', '/API/Auth/Break-Glass', '/api/auth/break-glass/', '/api/auth//break-glass/'];

  it('the request log redacts the token in every spelling, routed or not', () => {
    for (const path of [...ROUTED, '//api/auth/break-glass', '///api//auth//break-glass//', '/api//auth/oidc//callback',
      'http://achilles.example.invalid/api/auth/break-glass', 'HTTPS://achilles.example.invalid//api/auth//break-glass']) {
      expect(logSafeUrl(`${path}?t=SECRET-TOKEN`)).toBe(`${path}?[redacted]`);
    }
    expect(logSafeUrl('/api/auth/break-glassx?t=1')).toBe('/api/auth/break-glassx?t=1');
    expect(logSafeUrl('/api/auth/glass/break-glass?t=1')).toBe('/api/auth/glass/break-glass?t=1');
  });

  it.each(ROUTED)('GET %s shows the page, reads nothing and checks no carried session', async (path) => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), 'refresh-token-1',
    );
    testDb.prepare('UPDATE auth_users SET validated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 30 * 24 * 3_600_000).toISOString(), user.id);
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 24 * 60 });
    const t = fresh();
    p.down(true);
    const before = p.requestUrls().length;
    dbReads.n = 0;
    const res = await request(app).get(`${path}?t=${t}`).set('Cookie', `${SESSION}=${carried.cookieValue}`)
      .set('Sec-Fetch-Site', 'cross-site').set('Origin', 'https://mail.example.invalid');
    expect(res.status).toBe(200);
    expect(res.text).toContain(`value="${t}"`);
    expect(dbReads.n).toBe(0);
    expect(p.requestUrls().length).toBe(before);
  });

  it.each(ROUTED)('POST %s opens the session from the console\'s page, with a carried session checked nowhere', async (path) => {
    const user = upsertSignedInUser(
      { issuer: config.issuer, subject: 's1', name: 'Ana', email: 'ana@example.org', claims: {} } as never, 'admin', new Date(), 'refresh-token-1',
    );
    testDb.prepare('UPDATE auth_users SET validated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 30 * 24 * 3_600_000).toISOString(), user.id);
    const carried = createSession({ userId: user.id, role: 'admin', kind: 'oidc' }, { idleMinutes: 120, maxHours: 24 * 60 });
    p.down(true);
    const before = p.requestUrls().length;
    const res = await open(fresh(), { path, cookie: `${SESSION}=${carried.cookieValue}`, site: 'same-origin' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/dashboard');
    expect(p.requestUrls().length).toBe(before);
  });

  it.each(ROUTED)('POST %s from another site is refused, with no session carried', async (path) => {
    const t = fresh();
    const res = await open(t, { path, origin: 'https://evil.example.invalid', site: 'cross-site' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('cross_site');
    expect(redeem.calls).toBe(0);
    expect(unspent()).toBe(1);
  });
});
