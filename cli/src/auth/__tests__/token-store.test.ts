import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { dir } = vi.hoisted(() => ({ dir: { path: '' } }));
vi.mock('../../config/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/constants.js')>();
  return { ...actual, get CONFIG_DIR() { return dir.path; } };
});
vi.mock('../../config/store.js', () => ({ getAuthFilePath: () => join(dir.path, 'auth.json') }));

const { saveTokens, loadTokens } = await import('../token-store.js');

const TOKENS = {
  access_token: 'a', refresh_token: 'r', expires_at: '2030-01-01T00:00:00.000Z',
  user_id: 'u', org_id: 'o', issued_at: '2029-01-01T00:00:00.000Z',
};

beforeEach(() => { dir.path = mkdtempSync(join(tmpdir(), 'achilles-store-test-')); });
afterEach(() => { rmSync(dir.path, { recursive: true, force: true }); });

describe('saveTokens', () => {
  it('writes the file with mode 0600 and leaves no temporary file', () => {
    saveTokens(TOKENS);
    expect(loadTokens()).toEqual(TOKENS);
    expect(statSync(join(dir.path, 'auth.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir.path)).toEqual(['auth.json']);
  });

  it('tightens an existing file that had looser permissions', () => {
    writeFileSync(join(dir.path, 'auth.json'), '{}', { mode: 0o644 });
    saveTokens(TOKENS);
    expect(statSync(join(dir.path, 'auth.json')).mode & 0o777).toBe(0o600);
  });

  it('removes the temporary file and rethrows when the rename fails', () => {
    mkdirSync(join(dir.path, 'auth.json')); // a folder cannot be replaced by a file
    expect(() => saveTokens(TOKENS)).toThrow();
    expect(readdirSync(dir.path)).toEqual(['auth.json']);
  });
});
