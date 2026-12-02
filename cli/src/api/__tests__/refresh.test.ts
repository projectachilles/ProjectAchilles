import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, chmodSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { dir } = vi.hoisted(() => ({ dir: { path: '', authName: 'auth.json' } }));

vi.mock('../../config/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/constants.js')>();
  return { ...actual, get CONFIG_DIR() { return dir.path; } };
});
vi.mock('../../config/store.js', () => ({
  getServerUrl: () => 'https://console.example.test',
  getAuthFilePath: () => join(dir.path, dir.authName),
}));

const { client, AuthError, ApiError } = await import('../client.js');
const { SignInUnconfirmedError, SignInEndedError, RenewedUnusableError } = await import('../client.js');
const AUTH_FILE = () => join(dir.path, 'auth.json');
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
  dir.authName = 'auth.json';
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

  it('a login as another user during the refresh leaves that file byte-equal and still serves this request', async () => {
    saveTokens(stored());
    const other = JSON.stringify(stored({
      user_id: 'user_2', org_id: 'org_2', access_token: 'access-y', refresh_token: 'refresh-y', expires_at: iso(HOUR),
    }));
    route({ refresh: () => { writeFileSync(AUTH_FILE(), other); return refreshAnswer(1); } });
    await client.get('/api/x');
    expect(readFileSync(AUTH_FILE(), 'utf-8')).toBe(other);
    expect(apiAuth).toEqual(['Bearer access-1']);
  });

  it('a logout during the refresh does not bring the file back', async () => {
    saveTokens(stored());
    route({ refresh: () => { rmSync(AUTH_FILE()); return refreshAnswer(1); } });
    await client.get('/api/x');
    expect(existsSync(AUTH_FILE())).toBe(false);
  });

  it('writes all four fields when the file is unchanged', async () => {
    saveTokens(stored());
    route({ refresh: () => refreshAnswer(1) });
    await client.get('/api/x');
    const t = loadTokens()!;
    expect([t.access_token, t.refresh_token, !!t.expires_at, !!t.session_expires_at]).toEqual(['access-1', 'refresh-1', true, true]);
  });

  it('a 401 does not adopt another user\'s unexpired tokens', async () => {
    saveTokens(stored());
    route({
      refresh: () => {
        writeFileSync(AUTH_FILE(), JSON.stringify(stored({
          user_id: 'user_2', access_token: 'access-y', refresh_token: 'refresh-y', expires_at: iso(HOUR),
        })));
        return json(401, {});
      },
    });
    await expect(client.get('/api/x')).rejects.toBeInstanceOf(AuthError);
    expect(apiAuth).toEqual([]);
  });

  it('a 401 does not adopt tokens of another organization', async () => {
    saveTokens(stored());
    route({
      refresh: () => {
        writeFileSync(AUTH_FILE(), JSON.stringify(stored({
          org_id: 'org_2', access_token: 'access-y', refresh_token: 'refresh-y', expires_at: iso(HOUR),
        })));
        return json(401, {});
      },
    });
    await expect(client.get('/api/x')).rejects.toBeInstanceOf(AuthError);
  });

  describe('the winner has not written yet', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('a write that lands during the 300 ms wait lets the loser continue', async () => {
      saveTokens(stored());
      route({ refresh: () => json(401, {}) });
      const p = client.get('/api/x');
      await vi.advanceTimersByTimeAsync(100);
      writeFileSync(AUTH_FILE(), JSON.stringify(stored({ access_token: 'access-w', refresh_token: 'refresh-w', expires_at: iso(HOUR) })));
      await vi.advanceTimersByTimeAsync(200);
      await p;
      expect(apiAuth).toEqual(['Bearer access-w']);
    });

    it('with no write the loser raises AuthError after one wait only', async () => {
      saveTokens(stored());
      route({ refresh: () => json(401, {}) });
      const p = client.get('/api/x').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(299);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await p).toBeInstanceOf(AuthError);
      expect(vi.getTimerCount()).toBe(0);
      expect(refreshBodies.length).toBe(1);
    });
  });

  const UNUSABLE = 'The server renewed your sign-in, but the answer could not be used.';

  it('a 200 that is not JSON (a captive portal, a proxy page) proves nothing: unconfirmed, tokens kept', async () => {
    const before = stored();
    saveTokens(before);
    route({ refresh: () => new Response('<html>', { status: 200 }) });
    const err = await client.get('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignInUnconfirmedError);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(loadTokens()).toEqual(before);
    expect(apiAuth).toEqual([]);
  });

  it('a JSON 200 whose expires_at does not parse raises the lost-sign-in message', async () => {
    saveTokens(stored());
    route({
      refresh: () => json(200, { success: true, data: { access_token: 'access-1', refresh_token: 'refresh-1', expires_at: 'soon' } }),
    });
    const err = await client.get('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RenewedUnusableError);
    expect((err as Error).message).toBe(UNUSABLE);
    expect(apiAuth).toEqual([]);
  });

  it('a 200 without an access token raises the same', async () => {
    saveTokens(stored());
    route({ refresh: () => json(200, { success: true, data: {} }) });
    const err = await client.get('/api/x').catch((e: unknown) => e);
    expect((err as Error).message).toBe(UNUSABLE);
  });

  // chmod 0o500 on the folder does not stop root, so as root the save succeeds.
  it.skipIf(process.getuid?.() === 0)('a save that fails raises it and sends no request with the unsaved token', async () => {
    saveTokens(stored());
    // A read-only folder makes the new file impossible to write.
    route({ refresh: () => { chmodSync(dir.path, 0o500); return refreshAnswer(1); } });
    try {
      const err = await client.get('/api/x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AuthError);
      expect((err as Error).message).toBe(UNUSABLE);
      expect(apiAuth).toEqual([]);
    } finally {
      chmodSync(dir.path, 0o700);
    }
  });

  it('429 reads as unconfirmed with the tokens kept', async () => {
    const before = stored();
    saveTokens(before);
    route({ refresh: () => json(429, {}) });
    expect(await client.get('/api/x').catch((e: unknown) => e)).toBeInstanceOf(SignInUnconfirmedError);
    expect(loadTokens()).toEqual(before);
  });

  it.each([400, 403])('a %i stays an AuthError', async (status) => {
    saveTokens(stored());
    route({ refresh: () => json(status, {}) });
    const err = await client.get('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err).not.toBeInstanceOf(SignInUnconfirmedError);
  });

  it('does not call /refresh when the sign-in has ended', async () => {
    saveTokens(stored({ session_expires_at: iso(-1000) }));
    route({ refresh: () => refreshAnswer(1) });
    const err = await client.get('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignInEndedError);
    expect(err).toBeInstanceOf(AuthError);
    expect((err as Error).message).toBe('Your CLI sign-in has ended (it lasts 7 days).');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a file without session_expires_at refreshes as before', async () => {
    saveTokens(stored());
    route({ refresh: () => refreshAnswer(1) });
    await client.get('/api/x');
    expect(refreshBodies.length).toBe(1);
  });

  it('leaves no temporary file behind', async () => {
    saveTokens(stored());
    route({ refresh: () => refreshAnswer(1) });
    await client.get('/api/x');
    expect(readdirSync(dir.path)).toEqual(['auth.json']);
  });

  describe('the last token of a sign-in', () => {
    it('with 3 minutes left it is used as it is, with no refresh', async () => {
      const end = iso(3 * 60_000);
      saveTokens(stored({ expires_at: end, session_expires_at: end }));
      route({ refresh: () => refreshAnswer(1) });
      await client.get('/api/x');
      expect(refreshBodies).toEqual([]);
      expect(apiAuth).toEqual(['Bearer access-0']);
    });

    it('with 3 seconds left the sign-in has ended, and no request is sent', async () => {
      const end = iso(3000);
      saveTokens(stored({ expires_at: end, session_expires_at: end }));
      route({ refresh: () => refreshAnswer(1) });
      const err = await client.get('/api/x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SignInEndedError);
      expect((err as Error).message).toBe('Your CLI sign-in has ended (it lasts 7 days).');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('an ordinary token 3 minutes before it expires is refreshed as before', async () => {
      saveTokens(stored({ expires_at: iso(3 * 60_000), session_expires_at: iso(5 * 24 * HOUR) }));
      route({ refresh: () => refreshAnswer(1) });
      await client.get('/api/x');
      expect(refreshBodies.length).toBe(1);
      expect(apiAuth).toEqual(['Bearer access-1']);
    });
  });

  describe('a 401 from /refresh says why', () => {
    it("carries the server's own text", async () => {
      saveTokens(stored());
      route({ refresh: () => json(401, { success: false, error: 'This account is locked. Try again later.' }) });
      const err = await client.get('/api/x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AuthError);
      expect((err as Error).message).toBe('This account is locked. Try again later.');
      expect((err as InstanceType<typeof AuthError>).suggestLogin).toBe(false);
    });

    it('a spent token keeps the advice to sign in again', async () => {
      saveTokens(stored());
      route({ refresh: () => json(401, { success: false, error: 'Invalid or expired refresh token' }) });
      const err = await client.get('/api/x').catch((e: unknown) => e);
      expect((err as Error).message).toBe('Invalid or expired refresh token');
      expect((err as InstanceType<typeof AuthError>).suggestLogin).toBe(true);
    });

    it('a 401 without a text reads as it does today', async () => {
      saveTokens(stored());
      route({ refresh: () => new Response('nope', { status: 401 }) });
      const err = await client.get('/api/x').catch((e: unknown) => e);
      expect((err as Error).message).toBe('Not authenticated. Run `achilles login` first.');
      expect((err as InstanceType<typeof AuthError>).suggestLogin).toBe(true);
    });
  });

  describe('a token file that cannot be read after the refresh', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('is read again after 100 ms and, still unreadable, gets the new tokens', async () => {
      saveTokens(stored());
      route({ refresh: () => { writeFileSync(AUTH_FILE(), '{ half a fi'); return refreshAnswer(1); } });
      const p = client.get('/api/x');
      await vi.advanceTimersByTimeAsync(100);
      await p;
      expect(loadTokens()).toMatchObject({ access_token: 'access-1', refresh_token: 'refresh-1', user_id: 'user_1' });
      expect(statSync(AUTH_FILE()).mode & 0o777).toBe(0o600);
      expect(apiAuth).toEqual(['Bearer access-1']);
    });

    it('readable again as another sign-in within the 100 ms, it is left alone', async () => {
      saveTokens(stored());
      const other = JSON.stringify(stored({ user_id: 'user_2', access_token: 'access-y', refresh_token: 'refresh-y', expires_at: iso(HOUR) }));
      route({ refresh: () => { writeFileSync(AUTH_FILE(), '{ half a fi'); return refreshAnswer(1); } });
      const p = client.get('/api/x');
      await vi.advanceTimersByTimeAsync(50);
      writeFileSync(AUTH_FILE(), other);
      await vi.advanceTimersByTimeAsync(50);
      await p;
      expect(readFileSync(AUTH_FILE(), 'utf-8')).toBe(other);
      expect(apiAuth).toEqual(['Bearer access-1']);
    });

    it('gone within the 100 ms (a logout), it is not brought back', async () => {
      saveTokens(stored());
      route({ refresh: () => { writeFileSync(AUTH_FILE(), '{ half a fi'); return refreshAnswer(1); } });
      const p = client.get('/api/x');
      await vi.advanceTimersByTimeAsync(50);
      rmSync(AUTH_FILE());
      await vi.advanceTimersByTimeAsync(50);
      await p;
      expect(existsSync(AUTH_FILE())).toBe(false);
    });
  });

  it("uses the profile's file it started with, even if another terminal switches profile meanwhile", async () => {
    saveTokens(stored());
    const otherProfile = JSON.stringify(stored({ access_token: 'access-p', refresh_token: 'refresh-p', expires_at: iso(HOUR) }));
    writeFileSync(join(dir.path, 'auth-other.json'), otherProfile, { mode: 0o600 });
    route({ refresh: () => { dir.authName = 'auth-other.json'; return refreshAnswer(1); } });
    await client.get('/api/x');
    expect(JSON.parse(readFileSync(join(dir.path, 'auth.json'), 'utf-8'))).toMatchObject({ refresh_token: 'refresh-1' });
    expect(readFileSync(join(dir.path, 'auth-other.json'), 'utf-8')).toBe(otherProfile);
    expect(apiAuth).toEqual(['Bearer access-1']);
  });
});
