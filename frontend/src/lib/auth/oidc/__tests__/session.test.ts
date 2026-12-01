import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The API base comes from the environment; pin it so a local VITE_API_URL
// cannot change the addresses these tests expect.
vi.mock('@/lib/auth/boot', () => ({ apiBaseUrl: '' }));

import {
  getSnapshot, loadSession, markSignedOut, resetSessionForTests, signOut, subscribe,
} from '@/lib/auth/oidc/session';
import { APP_ROLES } from '@/types/roles';

const fetchMock = vi.fn();
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

// A 200 whose headers arrived and whose body never ends, as from a server or
// proxy that stalls after the headers. Its stream is not tied to the request's
// signal, so the store must stop waiting by itself.
const stalledBody = () =>
  new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200, headers: { 'content-type': 'application/json' } });

const body = { user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'admin', csrfToken: 'tok', expiresAt: '2026-12-02T10:00:00.000Z' };

beforeEach(() => {
  resetSessionForTests();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
});

describe('OIDC session store', () => {
  it('starts loading, then is signed in with what the backend says', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    expect(getSnapshot()).toEqual({ status: 'loading', session: null });
    expect(await loadSession()).toEqual({ status: 'signedIn', session: body });
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/session', expect.objectContaining({ credentials: 'same-origin' }));
  });

  it('asks without the browser cache, for JSON, with a time limit', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    await loadSession();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.cache).toBe('no-store');
    expect(init.headers).toEqual(expect.objectContaining({ Accept: 'application/json' }));
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('is signed out on 401', async () => {
    fetchMock.mockResolvedValue(json(401, { success: false, error: 'Not signed in' }));
    expect((await loadSession()).status).toBe('signedOut');
    expect(getSnapshot().session).toBeNull();
  });

  it('a 401 after a session ends it', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    expect(await loadSession()).toEqual({ status: 'signedOut', session: null });
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('x'))],
    ['a 500', () => Promise.resolve(json(500, {}))],
    ['a body that is not JSON', () => Promise.resolve(new Response('<html></html>', { status: 200 }))],
    ['a body without a csrfToken', () => Promise.resolve(json(200, { ...body, csrfToken: undefined }))],
    ['an empty csrfToken', () => Promise.resolve(json(200, { ...body, csrfToken: '' }))],
    ['an unknown role', () => Promise.resolve(json(200, { ...body, role: 'root' }))],
    ['a user without an id', () => Promise.resolve(json(200, { ...body, user: { id: '', name: 'Ana', email: '' } }))],
    ['a name that is not a string', () => Promise.resolve(json(200, { ...body, user: { ...body.user, name: 7 } }))],
    ['an expiry that is not a date', () => Promise.resolve(json(200, { ...body, expiresAt: 'soon' }))],
    ['an HTML 401 from a proxy', () => Promise.resolve(new Response('<html>401</html>', { status: 401, headers: { 'content-type': 'text/html' } }))],
    ['a 401 with an empty body', () => Promise.resolve(new Response(null, { status: 401 }))],
    ['a JSON 401 that does not parse', () => Promise.resolve(new Response('{', { status: 401, headers: { 'content-type': 'application/json' } }))],
    ['a JSON 401 that is not the backend\'s answer', () => Promise.resolve(json(401, { error: 'Unauthorized' }))],
  ])('keeps a signed-in session through %s, and is signed out when there was none', async (_n, answer) => {
    fetchMock.mockImplementationOnce(answer);
    expect((await loadSession()).status).toBe('signedOut'); // nothing to keep
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockImplementationOnce(answer);
    expect((await loadSession()).status).toBe('signedIn'); // a hiccup does not sign the user out
    expect(getSnapshot().session?.csrfToken).toBe('tok');
  });

  it('accepts a user with an empty name and email, and keeps only the known fields', async () => {
    fetchMock.mockResolvedValue(json(200, { ...body, user: { id: 'ou_2', name: '', email: '', extra: 1 }, extra: true }));
    expect((await loadSession()).session).toEqual({ ...body, user: { id: 'ou_2', name: '', email: '' } });
  });

  it('treats a request that does not answer in 10 seconds as a network error', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const pending = loadSession();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(getSnapshot().status).toBe('loading');
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe('signedOut');
  });

  it('the time limit covers a session body that never ends, and the next load asks again', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(stalledBody());
    const first = loadSession();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(getSnapshot().status).toBe('loading');
    const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await first).status).toBe('signedOut'); // nothing to keep
    expect(signal?.aborted).toBe(true); // which ends a real fetch's body read

    fetchMock.mockResolvedValueOnce(json(200, body));
    expect((await loadSession()).status).toBe('signedIn');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValueOnce(stalledBody());
    const stalled = loadSession();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await stalled).status).toBe('signedIn'); // a stalled answer does not sign the user out
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    expect((await loadSession()).status).toBe('signedOut');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(APP_ROLES)('accepts the role %s', async (role) => {
    fetchMock.mockResolvedValue(json(200, { ...body, role }));
    expect((await loadSession()).session?.role).toBe(role);
  });

  it('shares one request between callers', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    await Promise.all([loadSession(), loadSession(), loadSession()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await loadSession();
    expect(fetchMock).toHaveBeenCalledTimes(2); // a finished request is not reused
  });

  it('tells subscribers once per change, and gives the same snapshot object until something changes', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);
    const loading = getSnapshot();
    expect(getSnapshot()).toBe(loading);

    fetchMock.mockResolvedValue(json(200, body));
    await loadSession();
    expect(listener).toHaveBeenCalledTimes(1);
    const signedIn = getSnapshot();
    expect(signedIn).not.toBe(loading);

    await loadSession(); // the same answer is no change
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSnapshot()).toBe(signedIn);

    fetchMock.mockResolvedValue(json(200, { ...body, csrfToken: 'tok2' }));
    await loadSession(); // a new token is a change
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getSnapshot()).not.toBe(signedIn);

    markSignedOut();
    expect(listener).toHaveBeenCalledTimes(3);
    const signedOut = getSnapshot();
    markSignedOut();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(getSnapshot()).toBe(signedOut);

    unsubscribe();
    fetchMock.mockResolvedValue(json(200, body));
    await loadSession();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('markSignedOut drops the session and its token', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    await loadSession();
    markSignedOut();
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });
  });

  it('a load still in flight when the session ends does not sign the user back in', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = loadSession();
    markSignedOut();
    answer(json(200, body));
    expect((await pending).status).toBe('signedOut');
    expect(getSnapshot().status).toBe('signedOut');
  });

  it('resetSessionForTests returns to loading and forgets the request in flight', async () => {
    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    void loadSession();
    resetSessionForTests();
    expect(getSnapshot()).toEqual({ status: 'loading', session: null });
    fetchMock.mockResolvedValueOnce(json(200, body));
    expect((await loadSession()).status).toBe('signedIn');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sign-out posts with the CSRF token, returns the provider URL, and ends signed out even when the request fails', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: 'https://idp.example/logout' }));
    expect(await signOut()).toBe('https://idp.example/logout');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/auth/logout', expect.objectContaining({
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: expect.objectContaining({ 'X-CSRF-Token': 'tok', Accept: 'application/json' }),
    }));
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });

    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await signOut()).toBeNull();
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });

    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(403, { success: false, error: 'Invalid CSRF token', code: 'csrf_token' }));
    expect(await signOut()).toBeNull();
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });
  });

  it.each([
    ['null', null, null],
    ['a local development address', 'http://localhost:8080/logout', 'http://localhost:8080/logout'],
    ['a loopback address', 'http://127.0.0.1/logout', 'http://127.0.0.1/logout'],
    ['plain http elsewhere', 'http://idp.example/logout', null],
    ['a host that only starts with localhost', 'http://localhost.evil.example/logout', null],
    ['a script address', 'javascript:alert(1)', null],
    ['localhost as a user name before another host', 'http://localhost@evil.example/x', null],
    ['a host that only starts with the loopback address', 'http://127.0.0.1.evil.example/x', null],
    ['a data address', 'data:text/html,<p>x</p>', null],
    ['a relative address', '/elsewhere', null],
    ['a value that is not a string', 42, null],
  ])('sign-out returns the provider URL only when it is safe to go to: %s', async (_n, logoutUrl, expected) => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl }));
    expect(await signOut()).toBe(expected);
    expect(getSnapshot().status).toBe('signedOut');
  });

  it('sign-out ends signed out and resolves null when the answer\'s body never ends', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(stalledBody());
    const pending = signOut();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(getSnapshot().status).toBe('signedIn');
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });
  });

  it('a load in flight when sign-out starts does not sign the user back in', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = loadSession();
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: null }));
    await signOut();
    answer(json(200, body));
    await pending;
    expect(getSnapshot().status).toBe('signedOut');
  });

  it('keeps nothing in localStorage or sessionStorage', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    await loadSession();
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain('tok');
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain('tok');
  });
});
