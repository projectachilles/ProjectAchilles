import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../__tests__/helpers/db.js';

let testDb: Database.Database;
vi.mock('../agent/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent/database.js')>();
  return { ...actual, getDatabase: () => testDb };
});

const { deleteExpiredCliRows } = await import('../cliSessions.js');

const NOW = new Date('2026-12-01T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  testDb = createTestDatabase();
});

const keys = (sql: string) => (testDb.prepare(sql).all() as { k: string }[]).map((r) => r.k).sort();

describe('deleteExpiredCliRows', () => {
  it('the hourly tick removes expired codes, expired refresh rows and old revocations', () => {
    const code = testDb.prepare('INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at) VALUES (?, ?, ?)');
    code.run('code-gone', 'AAAA-AAAA', ago(HOUR + 1000)); // expired more than an hour ago
    code.run('code-recent', 'BBBB-BBBB', ago(30 * 60 * 1000)); // expired, but within the hour
    code.run('code-live', 'CCCC-CCCC', ago(-5 * 60 * 1000));

    const token = testDb.prepare(`
      INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, expires_at, session_expires_at)
      VALUES (?, 'user_1', 'default', ?, ?)
    `);
    token.run('token-gone', ago(1000), ago(1000));
    token.run('token-live', ago(-6 * 24 * HOUR), ago(-6 * 24 * HOUR));

    const revocation = testDb.prepare('INSERT INTO cli_session_revocations (user_id, revoked_at) VALUES (?, ?)');
    revocation.run('user_old', ago(24 * HOUR + 1000));
    revocation.run('user_recent', ago(23 * HOUR));

    expect(deleteExpiredCliRows(NOW)).toBe(3);

    expect(keys('SELECT device_code_hash AS k FROM cli_auth_codes')).toEqual(['code-live', 'code-recent']);
    expect(keys('SELECT token_hash AS k FROM cli_refresh_tokens')).toEqual(['token-live']);
    expect(keys('SELECT user_id AS k FROM cli_session_revocations')).toEqual(['user_recent']);

    // Nothing left to remove.
    expect(deleteExpiredCliRows(NOW)).toBe(0);
  });

  it('counts from the current time when none is given', () => {
    testDb.prepare(`
      INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, expires_at) VALUES ('t', 'user_1', 'default', ?)
    `).run(new Date(Date.now() - 1000).toISOString());
    expect(deleteExpiredCliRows()).toBe(1);
  });
});
