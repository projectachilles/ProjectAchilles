import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../../agent/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/database.js')>()),
  getDatabase: () => testDb,
}));

const {
  createSession, findSession, csrfTokenFor, csrfTokenMatches,
  revokeSession, revokeUserSessions, deleteExpiredSessions, setUserSessionsRole,
} = await import('../sessions.js');

const life = { idleMinutes: 120, maxHours: 12 };
const t0 = new Date('2026-12-01T10:00:00.000Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const make = () => createSession({ userId: 'ou_1', role: 'admin', kind: 'oidc' }, life, t0);

describe('session store', () => {
  beforeEach(() => { testDb = createTestDatabase(); });
  afterEach(() => { testDb.close(); });

  it('issues 256 random bits and stores only their hash', () => {
    const s = make();
    expect(s.cookieValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(make().cookieValue).not.toBe(s.cookieValue);
    const stored = JSON.stringify(testDb.prepare('SELECT * FROM auth_sessions').all());
    expect(stored).not.toContain(s.cookieValue);
    expect(stored).not.toContain(s.csrfToken);
    expect(s.expiresAt).toBe('2026-12-01T22:00:00.000Z');
  });

  it('finds a live session', () => {
    expect(findSession(make().cookieValue, life, at(5))).toMatchObject({ userId: 'ou_1', role: 'admin', kind: 'oidc' });
  });

  it('refuses unknown, malformed and empty values without throwing', () => {
    for (const v of ['', 'x', 'a'.repeat(43), "' OR 1=1 --", 'a'.repeat(5000)]) expect(findSession(v, life, t0)).toBeNull();
  });

  it('refuses a stored role or kind that is not a known one', () => {
    const s = make();
    testDb.prepare("UPDATE auth_sessions SET role = 'root'").run();
    expect(findSession(s.cookieValue, life, at(1))).toBeNull();
    testDb.prepare("UPDATE auth_sessions SET role = 'admin', kind = 'other'").run();
    expect(findSession(s.cookieValue, life, at(1))).toBeNull();
  });

  it('ends at the idle timeout, counted from the last request', () => {
    const s = make();
    expect(findSession(s.cookieValue, life, at(119))).not.toBeNull();
    expect(findSession(s.cookieValue, life, at(238))).not.toBeNull();
    expect(findSession(s.cookieValue, life, at(360))).toBeNull();
  });

  it('ends at the absolute lifetime however active it is', () => {
    const s = make();
    for (let m = 60; m < 720; m += 60) expect(findSession(s.cookieValue, life, at(m))).not.toBeNull();
    expect(findSession(s.cookieValue, life, at(720))).toBeNull();
  });

  it('writes last_seen_at at most once a minute', () => {
    const s = make();
    const seen = () => (testDb.prepare('SELECT last_seen_at AS v FROM auth_sessions').get() as { v: string }).v;
    findSession(s.cookieValue, life, new Date(t0.getTime() + 30_000));
    expect(seen()).toBe(t0.toISOString());
    findSession(s.cookieValue, life, at(2));
    expect(seen()).toBe(at(2).toISOString());
  });

  it('revokes one session, or every session of a user', () => {
    const a = make(), b = make();
    revokeSession(a.cookieValue, at(1));
    expect(findSession(a.cookieValue, life, at(1))).toBeNull();
    expect(findSession(b.cookieValue, life, at(1))).not.toBeNull();
    expect(revokeUserSessions('ou_1', at(2))).toBe(1);
    expect(findSession(b.cookieValue, life, at(2))).toBeNull();
  });

  it('gives one CSRF token per session, the same every time', () => {
    const a = make(), b = make();
    expect(csrfTokenFor(a.cookieValue)).toBe(a.csrfToken);
    expect(csrfTokenMatches(a.cookieValue, a.csrfToken)).toBe(true);
    for (const bad of [b.csrfToken, '', undefined, 123, a.csrfToken + 'x', ['a']]) expect(csrfTokenMatches(a.cookieValue, bad)).toBe(false);
  });

  it('deletes sessions past their absolute lifetime and keeps the rest', () => {
    make(); createSession({ userId: 'ou_2', role: 'analyst', kind: 'oidc' }, life, at(600));
    expect(deleteExpiredSessions(at(721))).toBe(1);
    expect(testDb.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 1 });
  });

  it('ends existing sessions sooner when the absolute lifetime is lowered', () => {
    const s = make();
    const shorter = { idleMinutes: 120, maxHours: 2 };
    expect(findSession(s.cookieValue, shorter, at(119))).not.toBeNull();
    expect(findSession(s.cookieValue, shorter, at(120))).toBeNull();
    // The stored expiry is still the earlier bound when the lifetime is raised.
    expect(findSession(s.cookieValue, { idleMinutes: 120, maxHours: 24 }, at(720))).toBeNull();
  });

  it.each([['expires_at'], ['created_at']])('is no session when the stored %s is not a time', (column) => {
    for (const bad of ['not a date', '', '9999-99-99T00:00:00.000Z']) {
      const s = make();
      testDb.prepare(`UPDATE auth_sessions SET ${column} = ?`).run(bad);
      expect(findSession(s.cookieValue, life, at(1))).toBeNull();
      testDb.prepare('DELETE FROM auth_sessions').run();
    }
  });

  it('pins the idle boundary: alive 1 ms before last seen + idle, gone exactly at it', () => {
    const idleMs = life.idleMinutes * 60_000;
    expect(findSession(make().cookieValue, life, new Date(t0.getTime() + idleMs - 1))).not.toBeNull();
    expect(findSession(make().cookieValue, life, new Date(t0.getTime() + idleMs))).toBeNull();
  });

  it('works with an idle timeout of one minute: last_seen_at is written at least every half timeout', () => {
    const short = { idleMinutes: 1, maxHours: 12 };
    const s = createSession({ userId: 'ou_1', role: 'admin', kind: 'oidc' }, short, t0);
    const seen = () => (testDb.prepare('SELECT last_seen_at AS v FROM auth_sessions').get() as { v: string }).v;
    const sec = (n: number) => new Date(t0.getTime() + n * 1000);
    expect(findSession(s.cookieValue, short, sec(40))).not.toBeNull();
    expect(seen()).toBe(sec(40).toISOString());
    expect(findSession(s.cookieValue, short, sec(99))).not.toBeNull();
    expect(findSession(s.cookieValue, short, sec(99 + 60))).toBeNull();
  });

  it('still finds the session when writing last_seen_at fails, and logs one line without the cookie', () => {
    const s = make();
    testDb.exec(`CREATE TRIGGER no_touch BEFORE UPDATE OF last_seen_at ON auth_sessions
      BEGIN SELECT RAISE(ABORT, 'read-only'); END`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(findSession(s.cookieValue, life, at(5))).toMatchObject({ userId: 'ou_1', role: 'admin' });
      const lines = [...errors.mock.calls, ...warns.mock.calls].map((c) => c.map(String).join(' '));
      expect(lines).toHaveLength(1);
      expect(lines[0].startsWith('[sessions]')).toBe(true);
      expect(lines[0]).not.toContain(s.cookieValue);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('logs failed touches at most once a minute per process, and says the rest of that minute is not logged', () => {
    // A day after the other tests' times, so their lines do not count here.
    const base = new Date(t0.getTime() + 24 * 3_600_000);
    const sec = (n: number) => new Date(base.getTime() + n * 1000);
    const s = createSession({ userId: 'ou_1', role: 'admin', kind: 'oidc' }, life, base);
    testDb.exec(`CREATE TRIGGER no_touch BEFORE UPDATE OF last_seen_at ON auth_sessions
      BEGIN SELECT RAISE(ABORT, 'read-only'); END`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lines = () => [...errors.mock.calls, ...warns.mock.calls].map((c) => c.map(String).join(' '));
    try {
      // Each lookup is due a touch (last_seen_at stays at base) and each touch fails.
      for (const n of [60, 80, 100]) expect(findSession(s.cookieValue, life, sec(n))).not.toBeNull();
      expect(lines()).toHaveLength(1);
      expect(lines()[0].startsWith('[sessions]')).toBe(true);
      expect(lines()[0]).toContain('not logged');
      expect(lines()[0]).not.toContain(s.cookieValue);
      // A minute after the line, the next failure is logged again.
      expect(findSession(s.cookieValue, life, sec(119))).not.toBeNull();
      expect(lines()).toHaveLength(1);
      expect(findSession(s.cookieValue, life, sec(120))).not.toBeNull();
      expect(lines()).toHaveLength(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('answers false, without throwing, for a cookie value that is not of the cookie\'s shape', () => {
    const a = make();
    for (const bad of [undefined, null, 7, '', 'short', 'a'.repeat(44), ['x']] as unknown[]) {
      expect(() => csrfTokenMatches(bad as string, a.csrfToken)).not.toThrow();
      expect(csrfTokenMatches(bad as string, a.csrfToken)).toBe(false);
    }
    // A token derived from a malformed value is refused too.
    expect(csrfTokenMatches('short', csrfTokenFor('short'))).toBe(false);
  });

  it('sets the role of every live session of a user, and of no other', () => {
    const a = make();
    const b = make();
    const other = createSession({ userId: 'ou_2', role: 'admin', kind: 'oidc' }, life, t0);
    revokeSession(b.cookieValue, at(1));
    expect(setUserSessionsRole('ou_1', 'analyst')).toBe(1);
    expect(findSession(a.cookieValue, life, at(2))?.role).toBe('analyst');
    expect(findSession(other.cookieValue, life, at(2))?.role).toBe('admin');
    const revoked = testDb.prepare('SELECT role FROM auth_sessions WHERE revoked_at IS NOT NULL').all();
    expect(revoked).toEqual([{ role: 'admin' }]);
  });
});
