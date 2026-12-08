import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';
import { initializeTables } from '../../agent/database.js';
import { ROLE_PERMISSIONS } from '../../../types/roles.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));

const {
  createBreakGlassToken, redeemBreakGlassToken, deleteExpiredBreakGlassTokens, endBreakGlassSessions,
  inBreakGlassWriteLock, BreakGlassNotReadyError, BREAK_GLASS_USER_ID, BREAK_GLASS_LABEL,
  BREAK_GLASS_TOKEN_MINUTES, BREAK_GLASS_SESSION_MINUTES,
} = await import('../breakGlass.js');
const { ADMIN_API_KEY_PERMISSIONS } = await import('../../../middleware/apiKeyAuth.middleware.js');
const { createSession } = await import('../sessions.js');

const t0 = new Date('2026-12-02T10:00:00.000Z');
const at = (sec: number) => new Date(t0.getTime() + sec * 1000);
const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

describe('break-glass token store', () => {
  beforeEach(() => { testDb = createTestDatabase(); });
  afterEach(() => { testDb.close(); });

  it('exports the fixed names and lifetimes', () => {
    expect(BREAK_GLASS_USER_ID).toBe('break-glass');
    expect(BREAK_GLASS_LABEL).toBe('Break-glass (host)');
    expect(BREAK_GLASS_TOKEN_MINUTES).toBe(10);
    expect(BREAK_GLASS_SESSION_MINUTES).toBe(60);
  });

  it('a token is 43 URL-safe characters and only its hash is stored', () => {
    const { token } = createBreakGlassToken(testDb, t0);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createBreakGlassToken(testDb, t0).token).not.toBe(token);
    const rows = testDb.prepare('SELECT * FROM auth_break_glass_tokens').all() as { token_hash: string }[];
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows.map((r) => r.token_hash)).toContain(hash(token));
  });

  it('it expires 10 minutes after it was made', () => {
    const { token, expiresAt } = createBreakGlassToken(testDb, t0);
    expect(expiresAt).toBe(at(600).toISOString());
    const early = redeemBreakGlassToken(token, at(599));
    expect(early).toEqual({ ok: true, createdAt: t0.toISOString() });
    const late = createBreakGlassToken(testDb, t0);
    expect(redeemBreakGlassToken(late.token, at(600))).toEqual({ ok: false, reason: 'expired' });
  });

  it('it can be used once', () => {
    const { token } = createBreakGlassToken(testDb, t0);
    expect(redeemBreakGlassToken(token, at(10)).ok).toBe(true);
    expect(redeemBreakGlassToken(token, at(11))).toEqual({ ok: false, reason: 'used' });
  });

  it('two redemptions at once: exactly one wins', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-'));
    const file = path.join(dir, 'a.db');
    const a = new Database(file);
    const b = new Database(file);
    try {
      a.pragma('journal_mode = WAL');
      initializeTables(a);
      const { token } = createBreakGlassToken(a, t0);
      testDb = a;
      const first = redeemBreakGlassToken(token, at(5));
      testDb = b;
      const second = redeemBreakGlassToken(token, at(5));
      expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    } finally {
      a.close(); b.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unknown token is unknown', () => {
    const before = testDb.prepare('SELECT COUNT(*) AS n FROM auth_break_glass_tokens').get();
    for (const t of ['', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}!`, 'A'.repeat(43)]) {
      expect(redeemBreakGlassToken(t, at(1))).toEqual({ ok: false, reason: 'unknown' });
    }
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM auth_break_glass_tokens').get()).toEqual(before);
  });

  it('a missing table is "not ready"', () => {
    const bare = new Database(':memory:');
    try {
      expect(() => createBreakGlassToken(bare, t0)).toThrow(BreakGlassNotReadyError);
    } finally { bare.close(); }
  });

  it('other database errors pass through unchanged', () => {
    const bare = new Database(':memory:');
    bare.exec('CREATE TABLE auth_break_glass_tokens (x TEXT)');
    try {
      let caught: unknown;
      try { createBreakGlassToken(bare, t0); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(BreakGlassNotReadyError);
    } finally { bare.close(); }
  });

  it('old rows are deleted, fresh and unused ones kept', () => {
    const old = createBreakGlassToken(testDb, t0);   // expires t0+10min
    const fresh = createBreakGlassToken(testDb, at(23 * 3600));
    const now = at(25 * 3600);
    expect(deleteExpiredBreakGlassTokens(now)).toBe(1);
    const left = testDb.prepare('SELECT token_hash FROM auth_break_glass_tokens').all();
    expect(left).toEqual([{ token_hash: hash(fresh.token) }]);
    expect(left).not.toContainEqual({ token_hash: hash(old.token) });
  });

  it('keeps a row whose expiry is less than a day old', () => {
    createBreakGlassToken(testDb, t0);
    expect(deleteExpiredBreakGlassTokens(at(600 + 24 * 3600 - 1))).toBe(0);
  });

  it('the admin API key permission set is the admin role without user management', () => {
    expect([...ADMIN_API_KEY_PERMISSIONS].sort()).toEqual(
      ROLE_PERMISSIONS.admin.filter((p) => p !== 'settings:users:manage').sort(),
    );
    expect(ADMIN_API_KEY_PERMISSIONS.has('settings:users:manage')).toBe(false);
  });
});

describe('ending every break-glass session from the server', () => {
  beforeEach(() => { testDb = createTestDatabase(); });
  afterEach(() => { testDb.close(); });

  const addSession = (id: string, userId: string, kind: string, revokedAt: string | null = null) => testDb
    .prepare(`INSERT INTO auth_sessions (id_hash, user_id, role, kind, created_at, last_seen_at, expires_at, revoked_at)
              VALUES (?, ?, 'admin', ?, ?, ?, ?, ?)`)
    .run(id, userId, kind, t0.toISOString(), t0.toISOString(), at(3600).toISOString(), revokedAt);
  const revokedAt = (id: string) =>
    (testDb.prepare('SELECT revoked_at FROM auth_sessions WHERE id_hash = ?').get(id) as { revoked_at: string | null }).revoked_at;

  it('ends the open break-glass sessions and cancels the unused links, and counts them', () => {
    addSession('g1', 'break-glass', 'break_glass');
    addSession('g2', 'break-glass', 'break_glass');
    addSession('g3', 'break-glass', 'break_glass', at(-60).toISOString());
    addSession('u1', 'ou_ana', 'oidc');
    const before = createBreakGlassToken(testDb, t0);
    createBreakGlassToken(testDb, t0);
    const spent = createBreakGlassToken(testDb, t0);
    expect(redeemBreakGlassToken(spent.token, at(10)).ok).toBe(true);
    // Expired already: it cannot be opened, so it is not counted.
    createBreakGlassToken(testDb, at(-3600));

    expect(endBreakGlassSessions(testDb, at(60))).toEqual({ ended: 2, linksCancelled: 2 });
    expect(revokedAt('g1')).toBe(at(60).toISOString());
    expect(revokedAt('g2')).toBe(at(60).toISOString());
    // An already ended one keeps its own time; a user's session is untouched.
    expect(revokedAt('g3')).toBe(at(-60).toISOString());
    expect(revokedAt('u1')).toBeNull();
    // A link made before is refused after.
    expect(redeemBreakGlassToken(before.token, at(61))).toEqual({ ok: false, reason: 'used' });
    // Run again: nothing left to end.
    expect(endBreakGlassSessions(testDb, at(120))).toEqual({ ended: 0, linksCancelled: 0 });
  });

  // The route spends the link and makes its session inside inBreakGlassWriteLock.
  // --end runs from its own connection; it must wait for both writes, never
  // run between them (it would find nothing to end, and the session would open after it).
  it('--end cannot run between spending a link and making its session', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-end-'));
    const file = path.join(dir, 'a.db');
    const console_ = new Database(file);
    const script = new Database(file, { timeout: 0 });
    try {
      console_.pragma('journal_mode = WAL');
      initializeTables(console_);
      const { token } = createBreakGlassToken(console_, t0);
      testDb = console_;
      let endInBetween: unknown = 'not refused';
      const opened = inBreakGlassWriteLock(() => {
        const redeemed = redeemBreakGlassToken(token, at(5));
        try { endBreakGlassSessions(script, at(5)); } catch (err) { endInBetween = err; }
        createSession({ userId: BREAK_GLASS_USER_ID, role: 'admin', kind: 'break_glass' },
          { idleMinutes: 60, maxHours: 1 }, at(5));
        return redeemed;
      });
      expect(opened.ok).toBe(true);
      expect((endInBetween as { code?: string }).code).toBe('SQLITE_BUSY');
      // Once both writes are in, --end finds the session and ends it.
      expect(endBreakGlassSessions(script, at(6))).toEqual({ ended: 1, linksCancelled: 0 });
    } finally {
      console_.close(); script.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a session that could not be made leaves the link unspent', () => {
    const { token } = createBreakGlassToken(testDb, t0);
    expect(() => inBreakGlassWriteLock(() => {
      expect(redeemBreakGlassToken(token, at(5)).ok).toBe(true);
      throw new Error('disk full');
    })).toThrow('disk full');
    expect(redeemBreakGlassToken(token, at(6)).ok).toBe(true);
  });

  it('a database the console has not set up yet is not ready', () => {
    const bare = new Database(':memory:');
    expect(() => endBreakGlassSessions(bare, t0)).toThrow(BreakGlassNotReadyError);
    bare.close();
  });
});
