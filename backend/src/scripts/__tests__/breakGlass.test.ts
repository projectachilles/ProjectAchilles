import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, existsSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';

const state = vi.hoisted(() => ({ db: undefined as unknown, getDatabase: undefined as unknown }));
vi.mock('../../services/agent/database.js', () => {
  const getDatabase = vi.fn(() => state.db);
  state.getDatabase = getDatabase;
  return { getDatabase };
});

const { breakGlassLink } = await import('../breakGlass.js');
const { redeemBreakGlassToken, BREAK_GLASS_SESSION_MINUTES } = await import('../../services/auth/breakGlass.js');

const OIDC_ENV: NodeJS.ProcessEnv = {
  AUTH_MODE: 'oidc',
  OIDC_ISSUER: 'https://idp.example.invalid',
  OIDC_CLIENT_ID: 'fake-client-id',
  OIDC_CLIENT_SECRET: 'fake-client-secret-value',
  ENCRYPTION_SECRET: 'x'.repeat(40),
  PUBLIC_APP_URL: 'https://achilles.example.invalid',
};
const NOW = new Date('2026-12-02T10:00:00.000Z');
const TOKEN_RUN = /[A-Za-z0-9_-]{43}/;

let dir: string;
let dbPath: string;

function makeDb(withTable = true): Database.Database {
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE agents (id TEXT PRIMARY KEY);`);
  if (withTable) {
    db.exec(`CREATE TABLE auth_break_glass_tokens (
      token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);`);
  }
  return db;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'break-glass-'));
  dbPath = path.join(dir, 'agents.db');
  state.db = undefined;
  (state.getDatabase as ReturnType<typeof vi.fn>).mockClear();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('breakGlassLink', () => {
  it('importing the module runs nothing', async () => {
    vi.resetModules();
    const write = vi.spyOn(process.stdout, 'write');
    const before = process.exitCode;
    await import('../breakGlass.js');
    expect(write).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(before);
    write.mockRestore();
  });

  it('does not load Clerk, the server start-up or the database set-up', async () => {
    vi.resetModules();
    const loads = { n: 0 };
    vi.doMock('@clerk/express', () => { loads.n++; throw new Error('loaded'); });
    vi.doMock('@clerk/backend', () => { loads.n++; throw new Error('loaded'); });
    vi.doMock('../../env.js', () => { loads.n++; throw new Error('loaded'); });
    vi.doMock('../../server.js', () => { loads.n++; throw new Error('loaded'); });
    await import('../breakGlass.js');
    expect(loads.n).toBe(0);
    for (const m of ['@clerk/express', '@clerk/backend', '../../env.js', '../../server.js']) vi.doUnmock(m);
    makeDb().close();
    const { breakGlassLink: fresh } = await import('../breakGlass.js');
    expect(fresh(OIDC_ENV, dbPath, NOW, () => {}).ok).toBe(true);
    expect(state.getDatabase).not.toHaveBeenCalled();
  });

  for (const env of [{}, { AUTH_MODE: 'clerk' }, { AUTH_MODE: 'nonsense' }]) {
    it(`outside OIDC mode it answers not_oidc and writes nothing (${JSON.stringify(env)})`, () => {
      const lines: string[] = [];
      expect(breakGlassLink(env, dbPath, NOW, (l) => lines.push(l))).toEqual({ ok: false, error: 'not_oidc' });
      expect(lines).toEqual([]);
      expect(existsSync(dbPath)).toBe(false);
    });
  }

  it('invalid OIDC settings answer unexpected', () => {
    makeDb().close();
    expect(breakGlassLink({ AUTH_MODE: 'oidc' }, dbPath, NOW, () => {})).toEqual({ ok: false, error: 'unexpected' });
  });

  it('it prints one link built from the public URL, and the token redeems', () => {
    const db = makeDb();
    const answer = breakGlassLink({ ...OIDC_ENV, PUBLIC_APP_URL: 'https://achilles.example.invalid/' }, dbPath, NOW, () => {});
    if (!answer.ok) throw new Error('failed: ' + answer.error);
    expect(answer.url).toMatch(/^https:\/\/achilles\.example\.invalid\/api\/auth\/break-glass\?t=[A-Za-z0-9_-]{43}$/);
    expect(answer.expiresAt).toBe('2026-12-02T10:10:00.000Z');
    expect(answer.sessionMinutes).toBe(BREAK_GLASS_SESSION_MINUTES);
    expect(answer.sessionMinutes).toBe(60);
    const token = new URL(answer.url).searchParams.get('t') as string;
    state.db = db;
    expect(redeemBreakGlassToken(token, new Date(NOW.getTime() + 60_000)).ok).toBe(true);
    db.close();
  });

  it('falls back to CORS_ORIGIN as the backend does', () => {
    makeDb().close();
    const env: NodeJS.ProcessEnv = { ...OIDC_ENV, CORS_ORIGIN: 'http://localhost:5173' };
    delete env.PUBLIC_APP_URL;
    const answer = breakGlassLink(env, dbPath, NOW, () => {});
    if (!answer.ok) throw new Error('failed');
    expect(answer.url.startsWith('http://localhost:5173/api/auth/break-glass?t=')).toBe(true);
  });

  it('it adds nothing to the database but one token row, and runs no migration', () => {
    const db = makeDb();
    db.prepare('INSERT INTO tasks VALUES (?, ?)').run('t1', 'pending');
    const count = (name: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n;
    const tables = ['tasks', 'agents', 'auth_break_glass_tokens'];
    const before = tables.map(count);
    const schemaBefore = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
    expect(breakGlassLink(OIDC_ENV, dbPath, NOW, () => {}).ok).toBe(true);
    expect(tables.map(count)).toEqual([before[0], before[1], before[2] + 1]);
    expect(db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()).toEqual(schemaBefore);
    const cols = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).not.toContain('schedule_run');
    db.close();
  });

  it('a database without the token table answers not_ready', () => {
    makeDb(false).close();
    expect(breakGlassLink(OIDC_ENV, dbPath, NOW, () => {})).toEqual({ ok: false, error: 'not_ready' });
  });

  it('no database file answers database_unreadable and creates none', () => {
    expect(breakGlassLink(OIDC_ENV, dbPath, NOW, () => {})).toEqual({ ok: false, error: 'database_unreadable' });
    expect(existsSync(dbPath)).toBe(false);
  });

  it('the creation line goes to the log sink after the row is committed and holds no token', () => {
    const db = makeDb();
    const lines: string[] = [];
    const answer = breakGlassLink(OIDC_ENV, dbPath, NOW, (l) => {
      lines.push(l);
      expect((db.prepare('SELECT COUNT(*) AS n FROM auth_break_glass_tokens').get() as { n: number }).n).toBe(1);
    });
    if (!answer.ok) throw new Error('failed');
    expect(lines).toEqual(['[auth] Break-glass link created (valid until 2026-12-02T10:10:00.000Z)']);
    expect(lines[0]).not.toMatch(TOKEN_RUN);
    db.close();
  });

  it('writes no log line on a failure', () => {
    const lines: string[] = [];
    breakGlassLink(OIDC_ENV, dbPath, NOW, (l) => lines.push(l));
    makeDb(false).close();
    breakGlassLink(OIDC_ENV, dbPath, NOW, (l) => lines.push(l));
    expect(lines).toEqual([]);
  });

  it('a failing log sink does not fail the script', () => {
    makeDb().close();
    const answer = breakGlassLink(OIDC_ENV, dbPath, NOW, () => { throw new Error('EACCES'); });
    expect(answer.ok).toBe(true);
  });
});

const built = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../dist/scripts/breakGlass.js');
describe.skipIf(!existsSync(built))('the built script (SKIPPED when dist/scripts/breakGlass.js is missing: run `npm run build` first)', () => {
  function run(home: string, env: NodeJS.ProcessEnv = OIDC_ENV, script = built) {
    return spawnSync(process.execPath, [script], {
      env: { PATH: process.env.PATH, HOME: home, ...env }, encoding: 'utf8',
    });
  }
  function homeWithDb(withTable = true): string {
    mkdirSync(path.join(dir, '.projectachilles'));
    dbPath = path.join(dir, '.projectachilles', 'agents.db');
    makeDb(withTable).close();
    return dir;
  }

  it('prints one JSON line with the link and nothing on standard error', () => {
    const r = run(homeWithDb());
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.url).toMatch(/^https:\/\/achilles\.example\.invalid\/api\/auth\/break-glass\?t=[A-Za-z0-9_-]{43}$/);
    expect(parsed.sessionMinutes).toBe(60);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
  });

  it('runs when started through a symlink', () => {
    const home = homeWithDb();
    const link = path.join(dir, 'link.js');
    symlinkSync(built, link);
    const r = run(home, OIDC_ENV, link);
    expect(JSON.parse(r.stdout).ok).toBe(true);
    expect(r.status).toBe(0);
  });

  const failures: [string, () => ReturnType<typeof run>, string][] = [
    ['not_oidc', () => run(homeWithDb(), { AUTH_MODE: 'clerk' }), 'not_oidc'],
    ['not_ready', () => run(homeWithDb(false)), 'not_ready'],
    ['database_unreadable', () => run(dir), 'database_unreadable'],
    ['unexpected', () => run(homeWithDb(), { AUTH_MODE: 'oidc' }), 'unexpected'],
  ];
  for (const [name, go, error] of failures) {
    it(`${name}: a fixed category, exit 1, and no token-like text on either stream`, () => {
      const r = go();
      expect(r.stdout).toBe(`{"ok":false,"error":"${error}"}\n`);
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).not.toMatch(TOKEN_RUN);
      expect(r.stderr).toBe('');
    });
  }

  it('a file that is not SQLite is database_unreadable', () => {
    mkdirSync(path.join(dir, '.projectachilles'));
    writeFileSync(path.join(dir, '.projectachilles', 'agents.db'), 'not sqlite '.repeat(50));
    const r = run(dir);
    expect(r.stdout).toBe('{"ok":false,"error":"database_unreadable"}\n');
    expect(r.status).toBe(1);
  });
});
