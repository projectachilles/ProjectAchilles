import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { hasAuthImplementation, setAuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import { loadAuthImplementation, resetAuthBootForTests } from '@/lib/auth/boot';
import { isChunkReloadPending } from '@/lib/chunkReload';

vi.mock('@/lib/chunkReload', () => ({ isChunkReloadPending: vi.fn(() => false) }));

const answer = (status: number, body?: unknown) =>
  vi.fn().mockResolvedValue(new Response(body === undefined ? null : JSON.stringify(body),
    { status, headers: { 'content-type': 'application/json' } }));

// Each test starts with no mode loaded and no remembered load; the Clerk
// registration that setup.ts made is put back afterwards for the next file.
beforeEach(() => {
  resetAuthBootForTests();
  setAuthImplementation(null);
});
afterEach(() => {
  resetAuthBootForTests();
  setAuthImplementation(clerkAuth);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.mocked(isChunkReloadPending).mockReturnValue(false);
  vi.doUnmock('@/lib/auth/clerk');
});

// The Clerk chunk fails to load, as a chunk a newer deploy replaced does.
function clerkChunkFails() {
  vi.doMock('@/lib/auth/clerk', () => {
    throw new Error('Failed to fetch dynamically imported module: http://localhost:3000/assets/clerk-old.js');
  });
}

/** 'pending' when the promise has not settled after a short wait. */
async function settles(p: Promise<unknown>): Promise<'settled' | 'pending'> {
  return Promise.race([
    p.then(() => 'settled' as const, () => 'settled' as const),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 20)),
  ]);
}

describe('loadAuthImplementation', () => {
  it('loads Clerk when the backend says clerk', async () => {
    const impl = await loadAuthImplementation(answer(200, { mode: 'clerk' }));
    expect(impl.config).toEqual({ mode: 'clerk' });
    expect(hasAuthImplementation()).toBe(true);
  });

  it('loads Clerk when the backend has no such endpoint', async () => {
    // What both backends' not-found handler answers.
    const notFound = { success: false, error: 'Not Found', message: 'Cannot GET /api/auth/config' };
    expect((await loadAuthImplementation(answer(404, notFound))).config.mode).toBe('clerk');
    expect(hasAuthImplementation()).toBe(true);
  });

  it.each([
    ['an HTML 404', () => new Response('<html>Not Found</html>', { status: 404, headers: { 'content-type': 'text/html' } })],
    ['a JSON 404 with another body', () => new Response(JSON.stringify({ error: 'nope' }), { status: 404, headers: { 'content-type': 'application/json' } })],
    ['a JSON 404 that does not parse', () => new Response('{', { status: 404, headers: { 'content-type': 'application/json' } })],
    ['a 404 reached through a redirect', () => {
      const res = new Response(JSON.stringify({ success: false, error: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      Object.defineProperty(res, 'redirected', { value: true });
      return res;
    }],
  ])('does not read %s as a backend without the endpoint', async (_n, make) => {
    await expect(loadAuthImplementation(vi.fn().mockResolvedValue(make()))).rejects.toMatchObject({ kind: 'unreachable' });
    expect(hasAuthImplementation()).toBe(false);
  });

  it('asks the configured API address, without credentials in the URL', async () => {
    const f = answer(200, { mode: 'clerk' });
    await loadAuthImplementation(f, '');
    expect(f).toHaveBeenCalledWith('/api/auth/config', expect.objectContaining({ method: 'GET' }));
  });

  it('asks past the browser cache, so a switched mode is seen at once', async () => {
    const f = answer(200, { mode: 'clerk' });
    await loadAuthImplementation(f, '');
    expect(f).toHaveBeenCalledWith('/api/auth/config', expect.objectContaining({ cache: 'no-store' }));
  });

  it('asks the API base it is given', async () => {
    const f = answer(200, { mode: 'clerk' });
    await loadAuthImplementation(f, 'https://api.example.org');
    expect(f).toHaveBeenCalledWith('https://api.example.org/api/auth/config', expect.objectContaining({ method: 'GET' }));
  });

  it.each([
    ['a network error', vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))],
    ['a 500', answer(500, { error: 'x' })],
    ['a 502 with HTML', vi.fn().mockResolvedValue(new Response('<html>', { status: 502 }))],
    ['a 200 that is not JSON', vi.fn().mockResolvedValue(new Response('<html>', { status: 200 }))],
    ['an unknown mode', answer(200, { mode: 'saml' })],
    ['a 200 with no mode', answer(200, {})],
    ['a 200 with a list', answer(200, ['clerk'])],
    ['a 200 with null', answer(200, null)],
  ])('refuses to guess on %s', async (_n, f) => {
    await expect(loadAuthImplementation(f)).rejects.toMatchObject({ kind: 'unreachable' });
    expect(hasAuthImplementation()).toBe(false);
  });

  it('gives up after 10 seconds without an answer', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const f = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    });
    const result = expect(loadAuthImplementation(f as unknown as typeof fetch)).rejects.toMatchObject({ kind: 'unreachable' });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await result;
    expect(hasAuthImplementation()).toBe(false);
  });

  it('fetches once when called twice while loading, and not again after success', async () => {
    const f = answer(200, { mode: 'clerk' });
    await Promise.all([loadAuthImplementation(f), loadAuthImplementation(f)]);
    await loadAuthImplementation(f);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('tries again after a failure', async () => {
    await expect(loadAuthImplementation(answer(500))).rejects.toBeDefined();
    await expect(loadAuthImplementation(answer(200, { mode: 'clerk' }))).resolves.toBeDefined();
    expect(hasAuthImplementation()).toBe(true);
  });

  it('refuses OIDC mode when the API is on another origin', async () => {
    // jsdom serves the page from http://localhost:3000, so the other origin is another host.
    expect(window.location.origin).not.toBe('https://api.example.org');
    await expect(loadAuthImplementation(answer(200, { mode: 'oidc', providerName: 'Contoso' }), 'https://api.example.org'))
      .rejects.toMatchObject({ kind: 'split_origin' });
    expect(hasAuthImplementation()).toBe(false);
  });

  it('loads OIDC mode when the API shares the origin', async () => {
    const impl = await loadAuthImplementation(answer(200, { mode: 'oidc', providerName: 'Contoso' }), '');
    expect(impl.config).toEqual({ mode: 'oidc', providerName: 'Contoso' });
    expect(impl).not.toBe(clerkAuth);
    expect(typeof impl.onUnauthorized).toBe('function');
    expect(typeof impl.refreshCsrf).toBe('function');
    expect(hasAuthImplementation()).toBe(true);

    resetAuthBootForTests();
    setAuthImplementation(null);
    const named = await loadAuthImplementation(answer(200, { mode: 'oidc' }), window.location.origin);
    expect(named.config).toEqual({ mode: 'oidc' });
    expect(hasAuthImplementation()).toBe(true);
  });

  it('reports an OIDC chunk that fails to load as a chunk failure', async () => {
    vi.doMock('@/lib/auth/oidc', () => {
      throw new Error('Failed to fetch dynamically imported module: http://localhost:3000/assets/oidc-old.js');
    });
    try {
      await expect(loadAuthImplementation(answer(200, { mode: 'oidc' }), '')).rejects.toMatchObject({ kind: 'chunk' });
      expect(hasAuthImplementation()).toBe(false);
    } finally {
      vi.doUnmock('@/lib/auth/oidc');
    }
  });

  it('gives up on the OIDC chunk after 15 seconds', async () => {
    vi.doMock('@/lib/auth/oidc', () => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const p = loadAuthImplementation(answer(200, { mode: 'oidc' }), '');
      const outcome = p.then(() => 'loaded', (e: { kind?: string }) => e.kind);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBe('chunk');
      expect(hasAuthImplementation()).toBe(false);
    } finally {
      vi.doUnmock('@/lib/auth/oidc');
    }
  });

  it('keeps loading, with no retry screen, while the page reloads for a stale OIDC chunk', async () => {
    vi.doMock('@/lib/auth/oidc', () => {
      throw new Error('Failed to fetch dynamically imported module: http://localhost:3000/assets/oidc-old.js');
    });
    vi.mocked(isChunkReloadPending).mockReturnValue(true);
    try {
      expect(await settles(loadAuthImplementation(answer(200, { mode: 'oidc' }), ''))).toBe('pending');
      expect(hasAuthImplementation()).toBe(false);
    } finally {
      vi.doUnmock('@/lib/auth/oidc');
    }
  });

  it('does not load the OIDC code when the API is on another origin', async () => {
    const factory = vi.fn(() => ({ oidcAuth: () => clerkAuth }));
    vi.doMock('@/lib/auth/oidc', factory);
    try {
      await expect(loadAuthImplementation(answer(200, { mode: 'oidc' }), 'https://api.example.org'))
        .rejects.toMatchObject({ kind: 'split_origin' });
      expect(factory).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('@/lib/auth/oidc');
    }
  });

  it('reports a Clerk chunk that fails to load as a chunk failure', async () => {
    clerkChunkFails();
    await expect(loadAuthImplementation(answer(200, { mode: 'clerk' }))).rejects.toMatchObject({ kind: 'chunk' });
    expect(hasAuthImplementation()).toBe(false);
  });

  it('gives up on the Clerk chunk after 15 seconds', async () => {
    vi.doMock('@/lib/auth/clerk', () => new Promise(() => {}));
    vi.useFakeTimers();
    const p = loadAuthImplementation(answer(200, { mode: 'clerk' }));
    const outcome = p.then(() => 'loaded', (e: { kind?: string }) => e.kind);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe('chunk');
    expect(hasAuthImplementation()).toBe(false);
  });

  it('keeps loading, with no retry screen, while the page reloads for a stale Clerk chunk', async () => {
    clerkChunkFails();
    vi.mocked(isChunkReloadPending).mockReturnValue(true);
    expect(await settles(loadAuthImplementation(answer(200, { mode: 'clerk' })))).toBe('pending');
    expect(hasAuthImplementation()).toBe(false);
  });
});
