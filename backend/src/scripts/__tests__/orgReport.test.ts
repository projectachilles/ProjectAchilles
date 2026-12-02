import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { orgReport, type OrgReport } from '../orgReport.js';

function okReport(r: OrgReport): Extract<OrgReport, { ok: true }> {
  if (!r.ok) throw new Error('report failed: ' + r.error);
  return r;
}

let dir: string;
let dbPath: string;
let settings: string;

function makeDb(wal = false): Database.Database {
  const db = new Database(dbPath);
  if (wal) db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE agents (id TEXT PRIMARY KEY, org_id TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, org_id TEXT);
    CREATE TABLE plain (id TEXT PRIMARY KEY);
  `);
  return db;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'org-report-'));
  dbPath = path.join(dir, 'agents.db');
  settings = path.join(dir, 'integrations.json');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('orgReport', () => {
  it('importing the module runs nothing', async () => {
    vi.resetModules();
    const write = vi.spyOn(process.stdout, 'write');
    const before = process.exitCode;
    await import('../orgReport.js');
    expect(write).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(before);
    write.mockRestore();
  });

  it('reports no organizations for an empty database', () => {
    makeDb().close();
    expect(orgReport(dbPath, settings)).toEqual({ ok: true, organizations: [], unscopedRows: 0 });
  });

  it('reports no database as an empty install', () => {
    expect(orgReport(dbPath, settings)).toEqual({ ok: true, organizations: [], unscopedRows: 0 });
  });

  it('reports one id', () => {
    const db = makeDb();
    db.prepare('INSERT INTO agents VALUES (?, ?)').run('a1', 'org_A');
    db.close();
    expect(okReport(orgReport(dbPath, settings)).organizations).toEqual([{ id: 'org_A', rows: 1, settings: false }]);
  });

  it('reports two ids with counts, sorted, and counts NULL and default as unscoped', () => {
    const db = makeDb();
    const ins = db.prepare('INSERT INTO agents VALUES (?, ?)');
    ins.run('a1', 'org_B'); ins.run('a2', 'org_A'); ins.run('a3', 'org_A');
    ins.run('a4', null); ins.run('a5', 'default');
    db.prepare('INSERT INTO tasks VALUES (?, ?)').run('t1', 'org_B');
    db.prepare('INSERT INTO tasks VALUES (?, ?)').run('t2', 'default');
    db.prepare('INSERT INTO plain VALUES (?)').run('p1');
    db.close();
    expect(orgReport(dbPath, settings)).toEqual({
      ok: true,
      organizations: [{ id: 'org_A', rows: 2, settings: false }, { id: 'org_B', rows: 2, settings: false }],
      unscopedRows: 3,
    });
  });

  it('reports a settings-only id and marks settings on a known one', () => {
    const db = makeDb();
    db.prepare('INSERT INTO agents VALUES (?, ?)').run('a1', 'org_A');
    db.close();
    writeFileSync(settings, JSON.stringify({ orgs: { org_A: { x: 1 }, org_S: { y: 2 } } }));
    expect(okReport(orgReport(dbPath, settings)).organizations).toEqual([
      { id: 'org_A', rows: 1, settings: true },
      { id: 'org_S', rows: 0, settings: true },
    ]);
  });

  it('settings alone, without a database, still reports the id', () => {
    writeFileSync(settings, JSON.stringify({ orgs: { org_S: { y: 2 } } }));
    expect(okReport(orgReport(dbPath, settings)).organizations).toEqual([{ id: 'org_S', rows: 0, settings: true }]);
  });

  it('a corrupt integrations.json is settings_unreadable', () => {
    makeDb().close();
    writeFileSync(settings, '{ nope');
    expect(orgReport(dbPath, settings)).toEqual({ ok: false, error: 'settings_unreadable' });
  });

  it('a file that is not SQLite is database_unreadable', () => {
    writeFileSync(dbPath, 'this is not a database, just text '.repeat(20));
    expect(orgReport(dbPath, settings)).toEqual({ ok: false, error: 'database_unreadable' });
  });

  for (const wal of [false, true]) {
    it(`leaves the database unchanged (${wal ? 'WAL, another connection open' : 'rollback journal'})`, () => {
      const db = makeDb(wal);
      db.prepare('INSERT INTO agents VALUES (?, ?)').run('a1', 'org_A');
      db.pragma('user_version = 7');
      if (!wal) db.close();
      const before = readFileSync(dbPath);
      if (wal) db.pragma('wal_checkpoint(TRUNCATE)');
      const beforeCheckpointed = readFileSync(dbPath);
      expect(orgReport(dbPath, settings).ok).toBe(true);
      expect(readFileSync(dbPath).equals(wal ? beforeCheckpointed : before)).toBe(true);
      const check = new Database(dbPath, { readonly: true });
      expect(check.pragma('user_version', { simple: true })).toBe(7);
      expect((check.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[])
        .map((r) => r.name)).toEqual(['agents', 'plain', 'tasks']);
      check.close();
      if (wal) db.close();
    });
  }

  it('does not import the server, the auth mode start-up or Clerk', async () => {
    vi.resetModules();
    const loads = { n: 0 };
    vi.doMock('@clerk/express', () => { loads.n++; throw new Error('loaded'); });
    vi.doMock('@clerk/backend', () => { loads.n++; throw new Error('loaded'); });
    vi.doMock('../../env.js', () => { loads.n++; throw new Error('loaded'); });
    vi.doMock('../../services/agent/database.js', () => { loads.n++; throw new Error('loaded'); });
    await import('../orgReport.js');
    expect(loads.n).toBe(0);
    vi.doUnmock('@clerk/express'); vi.doUnmock('@clerk/backend');
    vi.doUnmock('../../env.js'); vi.doUnmock('../../services/agent/database.js');
  });
});

const built = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../dist/scripts/orgReport.js');
describe.skipIf(!existsSync(built))('the built script (SKIPPED when dist/scripts/orgReport.js is missing: run `npm run build` first)', () => {
  function run(home: string) {
    return spawnSync(process.execPath, [built], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
  }
  it('prints the no-database line and nothing else', () => {
    const r = run(dir);
    expect(r.stdout).toBe('{"ok":true,"organizations":[],"unscopedRows":0}\n');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
  it('prints one JSON line for a populated install', () => {
    mkdirSync(path.join(dir, '.projectachilles'));
    dbPath = path.join(dir, '.projectachilles', 'agents.db');
    const db = makeDb();
    db.prepare('INSERT INTO agents VALUES (?, ?)').run('a1', 'org_A');
    db.close();
    const r = run(dir);
    expect(r.stdout).toBe('{"ok":true,"organizations":[{"id":"org_A","rows":1,"settings":false}],"unscopedRows":0}\n');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
  const line = '{"ok":true,"organizations":[],"unscopedRows":0}\n';
  it('runs when started through a symlink to the file', () => {
    const link = path.join(dir, 'link.js');
    symlinkSync(built, link);
    const r = spawnSync(process.execPath, [link], { env: { PATH: process.env.PATH, HOME: dir }, encoding: 'utf8' });
    expect(r.stdout).toBe(line);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
  it('runs when started through a symlink to its directory', () => {
    const link = path.join(dir, 'linkdir');
    symlinkSync(path.dirname(built), link);
    const r = spawnSync(process.execPath, [path.join(link, 'orgReport.js')], { env: { PATH: process.env.PATH, HOME: dir }, encoding: 'utf8' });
    expect(r.stdout).toBe(line);
    expect(r.status).toBe(0);
  });
  it('runs when started through a relative path', () => {
    const r = spawnSync(process.execPath, [path.relative(dir, built)], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir }, encoding: 'utf8' });
    expect(r.stdout).toBe(line);
    expect(r.status).toBe(0);
  });
  it('prints a fixed category and exits 1 on failure', () => {
    mkdirSync(path.join(dir, '.projectachilles'));
    writeFileSync(path.join(dir, '.projectachilles', 'agents.db'), 'not sqlite '.repeat(50));
    const r = run(dir);
    expect(r.stdout).toBe('{"ok":false,"error":"database_unreadable"}\n');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(1);
  });
});
