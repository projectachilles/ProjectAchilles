import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { dir } = vi.hoisted(() => ({ dir: { path: '' } }));

vi.mock('../../config/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/constants.js')>();
  return { ...actual, get CONFIG_DIR() { return dir.path; } };
});
vi.mock('../../config/store.js', () => ({
  getServerUrl: () => 'https://console.example.test',
  getAuthFilePath: () => join(dir.path, 'auth.json'),
}));

const { client, AuthError, ApiError } = await import('../client.js');
const { SignInUnconfirmedError } = await import('../client.js');
const { loadTokens, saveTokens } = await import('../../auth/token-store.js');

const HOUR = 3600_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

function stored(over: Record<string, unknown> = {}) {
  return {
    access_token: 'access-0',
    refresh_token: 'refresh-0',
    expires_at: iso(-HOUR), // expired: forces a refresh
    user_id: 'user_1',
    org_id: 'org_1',
    issued_at: iso(-2 * HOUR),
    ...over,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function refreshAnswer(n: number) {
  return json(200, {
    success: true,
    data: {
      access_token: `access-${n}`,
      refresh_token: `refresh-${n}`,
      expires_at: iso(HOUR),
      session_expires_at: iso(7 * 24 * HOUR),
    },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;
const refreshBodies: string[] = [];
const apiAuth: string[] = [];

beforeEach(() => {
  dir.path = mkdtempSync(join(tmpdir(), 'achilles-cli-test-'));
  refreshBodies.length = 0;
  apiAuth.length = 0;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir.path, { recursive: true, force: true });
});

function route(handlers: { refresh: () => Response | Promise<Response> }) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/api/cli/auth/refresh')) {
      refreshBodies.push(String(init?.body));
      return handlers.refresh();
    }
    apiAuth.push(String((init?.headers as Record<string, string>).Authorization));
    return json(200, { success: true, data: { ok: true } });
  });
}

describe('token refresh', () => {
  it('two refreshes in a row both succeed, the second sending the token the first returned', async () => {
    saveTokens(stored());
    let n = 0;
    route({ refresh: () => refreshAnswer(++n) });

    await client.get('/api/x');
    expect(loadTokens()).toMatchObject({ access_token: 'access-1', refresh_token: 'refresh-1' });

    // The access token runs out again.
    saveTokens({ ...loadTokens()!, expires_at: iso(-HOUR) });
    await client.get('/api/x');

    expect(JSON.parse(refreshBodies[0])).toEqual({ refresh_token: 'refresh-0' });
    expect(JSON.parse(refreshBodies[1])).toEqual({ refresh_token: 'refresh-1' });
    expect(apiAuth).toEqual(['Bearer access-1', 'Bearer access-2']);
    expect(loadTokens()).toMatchObject({ refresh_token: 'refresh-2', user_id: 'user_1' });
  });

  it('stores session_expires_at when the server sends it, and the file stays 0600', async () => {
    saveTokens(stored());
    route({ refresh: () => refreshAnswer(1) });
    await client.get('/api/x');
    expect(loadTokens()?.session_expires_at).toBeTruthy();
    expect(statSync(join(dir.path, 'auth.json')).mode & 0o777).toBe(0o600);
  });

  it('keeps the stored refresh token when an older server sends no new one', async () => {
    saveTokens(stored());
    route({
      refresh: () => json(200, { success: true, data: { access_token: 'access-9', expires_at: iso(HOUR) } }),
    });
    await client.get('/api/x');
    expect(loadTokens()).toMatchObject({ access_token: 'access-9', refresh_token: 'refresh-0' });
    expect(loadTokens()?.session_expires_at).toBeUndefined();
  });

  it('saves the new tokens before the request that triggered the refresh', async () => {
    saveTokens(stored());
    let onDisk: string | undefined;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/refresh')) return refreshAnswer(1);
      onDisk = loadTokens()?.refresh_token;
      return json(200, { success: true, data: {} });
    });
    await client.get('/api/x');
    expect(onDisk).toBe('refresh-1');
  });

  it('a 401 with an unchanged token file raises AuthError', async () => {
    saveTokens(stored());
    route({ refresh: () => json(401, { success: false, error: 'Invalid refresh token' }) });
    await expect(client.get('/api/x')).rejects.toBeInstanceOf(AuthError);
  });

  it('a 401 while another process already refreshed uses the stored access token', async () => {
    saveTokens(stored());
    route({
      refresh: () => {
        // The other terminal wins the race and writes its tokens meanwhile.
        writeFileSync(
          join(dir.path, 'auth.json'),
          JSON.stringify(stored({ access_token: 'access-other', refresh_token: 'refresh-other', expires_at: iso(HOUR) })),
        );
        return json(401, { success: false, error: 'Invalid refresh token' });
      },
    });
    await client.get('/api/x');
    expect(apiAuth).toEqual(['Bearer access-other']);
    expect(loadTokens()?.refresh_token).toBe('refresh-other');
  });

  it.each([500, 502, 503])('a %i keeps the stored tokens and is not an AuthError', async (status) => {
    const before = stored();
    saveTokens(before);
    route({ refresh: () => json(status, { success: false, error: 'upstream' }) });
    const err = await client.get('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignInUnconfirmedError);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(err).not.toBeInstanceOf(ApiError);
    expect((err as Error).message).toBe('The server could not confirm your sign-in. Try again.');
    expect(loadTokens()).toEqual(before);
  });

  it('a network error on refresh keeps the stored tokens and is not an AuthError', async () => {
    const before = stored();
    saveTokens(before);
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const err = await client.get('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignInUnconfirmedError);
    expect(loadTokens()).toEqual(before);
    expect(readFileSync(join(dir.path, 'auth.json'), 'utf-8')).not.toContain('undefined');
  });
});
