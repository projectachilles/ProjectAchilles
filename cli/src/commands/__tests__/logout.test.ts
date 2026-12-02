import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { dir } = vi.hoisted(() => ({ dir: { path: '' } }));

vi.mock('../../config/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/constants.js')>();
  return { ...actual, get CONFIG_DIR() { return dir.path; } };
});
vi.mock('../../config/store.js', () => ({
  getServerUrl: () => 'https://console.example.test',
  getActiveProfile: () => ({ name: 'default' }),
  getAuthFilePath: () => join(dir.path, 'auth.json'),
}));

const { getCommand } = await import('../registry.js');
await import('../login.js');
const { saveTokens } = await import('../../auth/token-store.js');

const AUTH_FILE = () => join(dir.path, 'auth.json');
const NOT_TOLD = 'Signed out here. The server could not be told, so this sign-in stays valid there until it expires (up to 7 days). An administrator can end it sooner.';

const TOKENS = {
  access_token: 'access-0',
  refresh_token: 'refresh-0',
  expires_at: '2030-01-01T00:00:00.000Z',
  user_id: 'user_1',
  org_id: 'org_1',
  issued_at: '2029-01-01T00:00:00.000Z',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let fetchMock: ReturnType<typeof vi.fn>;
const lines: { kind: string; text: string }[] = [];
const output = {
  raw: (s: string) => { lines.push({ kind: 'raw', text: s }); },
  warn: (s: string) => { lines.push({ kind: 'warn', text: s }); },
  error: (s: string) => { lines.push({ kind: 'error', text: s }); },
  success: (s: string) => { lines.push({ kind: 'success', text: s }); },
};
const logout = () =>
  (getCommand('logout')!.handler as (ctx: unknown) => Promise<void>)({ output, flags: {}, args: {} });

beforeEach(() => {
  dir.path = mkdtempSync(join(tmpdir(), 'achilles-logout-test-'));
  lines.length = 0;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir.path, { recursive: true, force: true });
});

describe('achilles logout', () => {
  it('tells the server with the stored refresh token before the file is removed', async () => {
    saveTokens(TOKENS);
    let fileThere: boolean | undefined;
    fetchMock.mockImplementation(async () => {
      fileThere = existsSync(AUTH_FILE());
      return json(200, { success: true });
    });

    await logout();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://console.example.test/api/cli/auth/logout');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ refresh_token: 'refresh-0' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(fileThere).toBe(true);
    expect(existsSync(AUTH_FILE())).toBe(false);
    expect(lines).toEqual([{ kind: 'success', text: 'Logged out. Tokens cleared.' }]);
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a 404 from an older server', () => Promise.resolve(json(404, { success: false, error: 'Not found' }))],
    ['a 500', () => Promise.resolve(json(500, { success: false, error: 'boom' }))],
  ])('%s still clears the file and says the server was not told', async (_name, answer) => {
    saveTokens(TOKENS);
    fetchMock.mockImplementation(answer);
    await logout();
    expect(existsSync(AUTH_FILE())).toBe(false);
    expect(lines).toEqual([{ kind: 'warn', text: NOT_TOLD }]);
  });

  it.each([
    ['a 200 with an HTML body (a captive portal)', () => Promise.resolve(new Response('<html>Welcome</html>', { status: 200, headers: { 'content-type': 'text/html' } }))],
    ['a 200 with success false', () => Promise.resolve(json(200, { success: false }))],
  ])('%s is not the server answering', async (_name, answer) => {
    saveTokens(TOKENS);
    fetchMock.mockImplementation(answer);
    await logout();
    expect(existsSync(AUTH_FILE())).toBe(false);
    expect(lines).toEqual([{ kind: 'warn', text: NOT_TOLD }]);
  });

  it('gives up on a server that does not answer within 3 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    saveTokens(TOKENS);
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const done = logout();
    await vi.advanceTimersByTimeAsync(2999);
    expect(existsSync(AUTH_FILE())).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(existsSync(AUTH_FILE())).toBe(false);
    expect(lines).toEqual([{ kind: 'warn', text: NOT_TOLD }]);
  });

  it('sends nothing when no refresh token is stored', async () => {
    const { refresh_token: _unused, ...withoutRefresh } = TOKENS;
    saveTokens(withoutRefresh);
    await logout();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(AUTH_FILE())).toBe(false);
    expect(lines).toEqual([{ kind: 'success', text: 'Logged out. Tokens cleared.' }]);
  });

  it('sends nothing when there is no token file', async () => {
    await logout();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lines).toEqual([{ kind: 'success', text: 'Logged out. Tokens cleared.' }]);
  });

  it('removes leftover temporary token files', async () => {
    saveTokens(TOKENS);
    const old = join(dir.path, '.auth-123-abcdef0123456789.tmp');
    writeFileSync(old, JSON.stringify(TOKENS), { mode: 0o600 });
    const longAgo = new Date(Date.now() - 10 * 60_000);
    utimesSync(old, longAgo, longAgo);
    writeFileSync(join(dir.path, 'config.json'), '{}');
    fetchMock.mockResolvedValue(json(200, { success: true }));
    await logout();
    expect(readdirSync(dir.path)).toEqual(['config.json']);
  });
});
