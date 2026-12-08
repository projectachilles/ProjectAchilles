import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, statSync, writeFileSync, mkdirSync, readFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

const { dir } = vi.hoisted(() => ({ dir: { path: '' } }));
vi.mock('../../config/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/constants.js')>();
  return { ...actual, get CONFIG_DIR() { return dir.path; } };
});
vi.mock('../../config/store.js', () => ({ getAuthFilePath: () => join(dir.path, 'auth.json') }));

// renameSync goes through a mock that calls the real one unless a test says otherwise.
const { renameMock } = vi.hoisted(() => ({ renameMock: vi.fn() }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  renameMock.mockImplementation(actual.renameSync);
  return { ...actual, renameSync: (...args: Parameters<typeof actual.renameSync>) => renameMock(...args) };
});
const realRename = (await vi.importActual<typeof import('fs')>('fs')).renameSync;
const fsError = (code: string) => Object.assign(new Error(`${code}: busy`), { code });

const { saveTokens, loadTokens, clearTokens } = await import('../token-store.js');

const TOKENS = {
  access_token: 'a', refresh_token: 'r', expires_at: '2030-01-01T00:00:00.000Z',
  user_id: 'u', org_id: 'o', issued_at: '2029-01-01T00:00:00.000Z',
};

beforeEach(() => {
  dir.path = mkdtempSync(join(tmpdir(), 'achilles-store-test-'));
  renameMock.mockReset();
  renameMock.mockImplementation(realRename);
});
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

  describe('a rename refused while another program holds the new file (Windows)', () => {
    const NEW = { ...TOKENS, access_token: 'a2', refresh_token: 'r2' };

    it('retries and succeeds when the rename fails twice', () => {
      saveTokens(TOKENS);
      renameMock.mockReset();
      renameMock
        .mockImplementationOnce(() => { throw fsError('EBUSY'); })
        .mockImplementationOnce(() => { throw fsError('EPERM'); })
        .mockImplementation(realRename);
      saveTokens(NEW);
      expect(renameMock).toHaveBeenCalledTimes(3);
      expect(loadTokens()).toEqual(NEW);
      expect(readdirSync(dir.path)).toEqual(['auth.json']);
    });

    it('writes the file in place when the rename keeps failing', () => {
      writeFileSync(join(dir.path, 'auth.json'), JSON.stringify(TOKENS), { mode: 0o644 });
      renameMock.mockReset();
      renameMock.mockImplementation(() => { throw fsError('EACCES'); });
      saveTokens(NEW);
      expect(renameMock).toHaveBeenCalledTimes(6); // the first try and 5 retries
      expect(JSON.parse(readFileSync(join(dir.path, 'auth.json'), 'utf-8'))).toEqual(NEW);
      expect(statSync(join(dir.path, 'auth.json')).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir.path)).toEqual(['auth.json']);
    });

    it('goes straight to the in-place write on another rename error', () => {
      renameMock.mockReset();
      renameMock.mockImplementation(() => { throw fsError('EXDEV'); });
      saveTokens(NEW);
      expect(renameMock).toHaveBeenCalledTimes(1);
      expect(loadTokens()).toEqual(NEW);
      expect(statSync(join(dir.path, 'auth.json')).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir.path)).toEqual(['auth.json']);
    });

    it('throws and leaves no temporary file when the in-place write fails too', () => {
      mkdirSync(join(dir.path, 'auth.json')); // a folder cannot be written as a file
      renameMock.mockReset();
      renameMock.mockImplementation(() => { throw fsError('EPERM'); });
      expect(() => saveTokens(NEW)).toThrow();
      expect(readdirSync(dir.path)).toEqual(['auth.json']);
    });
  });
});

describe('clearTokens', () => {
  // The writer's pid is in the name: a fresh leftover of a process that has
  // ended is a crashed save, holding a live token pair.
  it('removes a fresh temporary file whose writer has ended', () => {
    saveTokens(TOKENS);
    const ended = spawnSync(process.execPath, ['-e', '0']).pid;
    const crashed = join(dir.path, `.auth-${ended}-cccccccccccccccc.tmp`);
    const running = join(dir.path, `.auth-${process.ppid}-dddddddddddddddd.tmp`);
    writeFileSync(crashed, '{}');
    writeFileSync(running, '{}');
    clearTokens();
    expect(readdirSync(dir.path)).toEqual([`.auth-${process.ppid}-dddddddddddddddd.tmp`]);
  });

  it('a save clears the leftover of a crashed save too', () => {
    const ended = spawnSync(process.execPath, ['-e', '0']).pid;
    const crashed = join(dir.path, `.auth-${ended}-eeeeeeeeeeeeeeee.tmp`);
    writeFileSync(crashed, '{}');
    saveTokens(TOKENS);
    expect(readdirSync(dir.path)).toEqual(['auth.json']);
  });

  it('removes the real file, and a leftover older than 60 seconds, but keeps a fresh temporary file', () => {
    saveTokens(TOKENS);
    const stale = join(dir.path, '.auth-1-aaaaaaaaaaaaaaaa.tmp');
    const fresh = join(dir.path, '.auth-2-bbbbbbbbbbbbbbbb.tmp');
    writeFileSync(stale, '{}');
    writeFileSync(fresh, '{}');
    const longAgo = new Date(Date.now() - 61_000);
    utimesSync(stale, longAgo, longAgo);
    clearTokens();
    expect(readdirSync(dir.path)).toEqual(['.auth-2-bbbbbbbbbbbbbbbb.tmp']);
  });
});
