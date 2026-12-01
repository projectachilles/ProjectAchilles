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
  revokeSession, revokeUserSessions, deleteExpiredSessions,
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
});
