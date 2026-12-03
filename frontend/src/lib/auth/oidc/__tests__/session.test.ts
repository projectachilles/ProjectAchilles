import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The API base comes from the environment; pin it so a local VITE_API_URL
// cannot change the addresses these tests expect.
vi.mock('@/lib/apiBaseUrl', () => ({ apiBaseUrl: '' }));

import {
  getSnapshot, loadSession, markSignedOut, resetSessionForTests, signOut, signOutConfirmed, subscribe,
} from '@/lib/auth/oidc/session';
import { SIGNED_OUT_KEY } from '@/lib/auth/oidc/signInStart';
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
// What the store holds for that answer: an answer without a kind is a user's session.
const held = { ...body, kind: 'oidc' };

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
    expect(await loadSession()).toBe('signedIn');
    expect(getSnapshot()).toEqual({ status: 'signedIn', session: held });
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

  it('a break-glass session that is gone is signed out and marked as ended; it stays marked until a session is back', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ...body, kind: 'break_glass' }));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    expect(await loadSession()).toBe('signedOut');
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null, ended: 'break_glass' });
    // Another read (focus, the signed-out page): still the end of a break-glass session.
    const seen = vi.fn();
    const stop = subscribe(seen);
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    await loadSession();
    expect(getSnapshot().ended).toBe('break_glass');
    expect(seen).not.toHaveBeenCalled();
    stop();
    // A read that proves nothing keeps it too.
    fetchMock.mockResolvedValueOnce(json(502, {}));
    await loadSession();
    expect(getSnapshot().ended).toBe('break_glass');
    // A session again (the person signed in): no longer marked.
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    expect(getSnapshot()).toEqual({ status: 'signedIn', session: held });
  });

  it('a user\'s session that is gone is signed out, not marked', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    await loadSession();
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });
    expect('ended' in getSnapshot()).toBe(false);
  });

  it('is signed out on 401', async () => {
    fetchMock.mockResolvedValue(json(401, { success: false, error: 'Not signed in' }));
    expect(await loadSession()).toBe('signedOut');
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });
  });

  it('a 401 after a session ends it', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    expect(await loadSession()).toBe('signedOut');
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null });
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
  ])('keeps a signed-in session through %s, and is unknown when there was none', async (_n, answer) => {
    fetchMock.mockImplementationOnce(answer);
    expect(await loadSession()).toBe('unknown'); // nothing to keep, and nothing proved
    expect(getSnapshot()).toEqual({ status: 'unknown', session: null });
    fetchMock.mockResolvedValueOnce(json(200, body));
    expect(await loadSession()).toBe('signedIn');
    fetchMock.mockImplementationOnce(answer);
    expect(await loadSession()).toBe('unknown'); // what this read proved
    expect(getSnapshot().status).toBe('signedIn'); // a hiccup does not sign the user out
    expect(getSnapshot().session?.csrfToken).toBe('tok');
  });

  it('accepts a user with an empty name and email, and keeps only the known fields', async () => {
    fetchMock.mockResolvedValue(json(200, { ...body, user: { id: 'ou_2', name: '', email: '', extra: 1 }, extra: true }));
    await loadSession();
    expect(getSnapshot().session).toEqual({ ...held, user: { id: 'ou_2', name: '', email: '' } });
  });

  it('parseSession keeps the kind and defaults it', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ...body, kind: 'break_glass' }));
    expect(await loadSession()).toBe('signedIn');
    expect(getSnapshot().session?.kind).toBe('break_glass');

    fetchMock.mockResolvedValueOnce(json(200, { ...body, kind: 'oidc' }));
    await loadSession();
    expect(getSnapshot().session?.kind).toBe('oidc');

    // An answer without a kind is a user's session, as before the field existed.
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    expect(getSnapshot().session?.kind).toBe('oidc');
  });

  it.each([
    ['an unknown kind', 'root'],
    ['an empty kind', ''],
    ['a kind that is not a string', 1],
    ['a null kind', null],
  ])('an answer with %s is not a session', async (_n, kind) => {
    fetchMock.mockResolvedValueOnce(json(200, { ...body, kind }));
    expect(await loadSession()).toBe('unknown');
    expect(getSnapshot()).toEqual({ status: 'unknown', session: null });
  });

  it('a change of kind alone is a change: subscribers are told', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ...body, kind: 'oidc' }));
    await loadSession();
    const listener = vi.fn();
    const stop = subscribe(listener);
    fetchMock.mockResolvedValueOnce(json(200, { ...body, kind: 'break_glass' }));
    await loadSession();
    stop();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSnapshot().session?.kind).toBe('break_glass');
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
    expect(await pending).toBe('unknown');
    expect(getSnapshot().status).toBe('unknown');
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
    expect(await first).toBe('unknown'); // nothing to keep, and nothing proved
    expect(getSnapshot().status).toBe('unknown');
    expect(signal?.aborted).toBe(true); // which ends a real fetch's body read

    fetchMock.mockResolvedValueOnce(json(200, body));
    expect(await loadSession()).toBe('signedIn');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValueOnce(stalledBody());
    const stalled = loadSession();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stalled).toBe('unknown');
    expect(getSnapshot().status).toBe('signedIn'); // a stalled answer does not sign the user out
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    expect(await loadSession()).toBe('signedOut');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(APP_ROLES)('accepts the role %s', async (role) => {
    fetchMock.mockResolvedValue(json(200, { ...body, role }));
    await loadSession();
    expect(getSnapshot().session?.role).toBe(role);
  });

  it('shares one request between callers', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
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

    fetchMock.mockImplementation(async () => json(200, body));
    await loadSession();
    expect(listener).toHaveBeenCalledTimes(1);
    const signedIn = getSnapshot();
    expect(signedIn).not.toBe(loading);

    await loadSession(); // the same answer is no change
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSnapshot()).toBe(signedIn);

    fetchMock.mockImplementation(async () => json(200, { ...body, csrfToken: 'tok2' }));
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
    fetchMock.mockImplementation(async () => json(200, body));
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
    expect(await pending).toBe('unknown'); // the read was dropped
    expect(getSnapshot().status).toBe('signedOut');
  });

  it('resetSessionForTests returns to loading and forgets the request in flight', async () => {
    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    void loadSession();
    resetSessionForTests();
    expect(getSnapshot()).toEqual({ status: 'loading', session: null });
    fetchMock.mockResolvedValueOnce(json(200, body));
    expect(await loadSession()).toBe('signedIn');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sign-out posts with the CSRF token, and once confirmed resolves the provider URL, stays leaving and leaves the marker', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: 'https://idp.example/logout' }));
    expect(await signOut()).toEqual({ ok: true, logoutUrl: 'https://idp.example/logout' });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/auth/logout', expect.objectContaining({
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: expect.objectContaining({ 'X-CSRF-Token': 'tok', Accept: 'application/json' }),
    }));
    expect(getSnapshot()).toEqual({ status: 'leaving', session: held });
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toMatch(/^\d+$/);
  });

  it('the backend\'s own 401 on sign-out confirms it: there was no session to end', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    expect(await signOut()).toEqual({ ok: true, logoutUrl: null });
    expect(getSnapshot().status).toBe('leaving');
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('offline'))],
    ['a 502', () => Promise.resolve(json(502, { success: false, error: 'Bad gateway' }))],
    ['a 429', () => Promise.resolve(json(429, { success: false, error: 'Too many requests' }))],
    ['a 403 that is not a CSRF refusal', () => Promise.resolve(json(403, { success: false, error: 'Cross-site request refused', code: 'cross_site' }))],
    ['an HTML 401 from a proxy', () => Promise.resolve(new Response('<html>401</html>', { status: 401, headers: { 'content-type': 'text/html' } }))],
    ['a 200 that is not JSON', () => Promise.resolve(new Response('<html></html>', { status: 200 }))],
    ['a 200 without success', () => Promise.resolve(json(200, { logoutUrl: null }))],
  ])('a sign-out not confirmed (%s) resolves not ok, restores the session and leaves no marker', async (_n, answer) => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    const signedIn = getSnapshot();
    fetchMock.mockImplementationOnce(answer);
    expect(await signOut()).toEqual({ ok: false });
    expect(getSnapshot()).toBe(signedIn);
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();
    // The store reads again as before.
    fetchMock.mockResolvedValueOnce(json(200, body));
    expect(await loadSession()).toBe('signedIn');
  });

  it('after a csrf_token refusal, reads the session once and repeats once with its token', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock
      .mockResolvedValueOnce(json(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' }))
      .mockResolvedValueOnce(json(200, { ...body, csrfToken: 'tok2' }))
      .mockResolvedValueOnce(json(200, { success: true, logoutUrl: null }));
    expect(await signOut()).toEqual({ ok: true, logoutUrl: null });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/auth/session', '/api/auth/logout', '/api/auth/session', '/api/auth/logout',
    ]);
    expect((fetchMock.mock.calls[3][1] as RequestInit).headers).toEqual(expect.objectContaining({ 'X-CSRF-Token': 'tok2' }));
  });

  it('a second csrf_token refusal is not a confirmation', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    const refusal = () => json(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });
    fetchMock
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(json(200, { ...body, csrfToken: 'tok2' }))
      .mockResolvedValueOnce(refusal());
    expect(await signOut()).toEqual({ ok: false });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(getSnapshot().status).toBe('signedIn');
  });

  it('after a csrf_token refusal, a session read that proves nothing is not a confirmation, and nothing is repeated', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock
      .mockResolvedValueOnce(json(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' }))
      .mockResolvedValueOnce(json(500, {}));
    expect(await signOut()).toEqual({ ok: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getSnapshot().status).toBe('signedIn');
  });

  it('while leaving, the store does not change: no read is sent and markSignedOut does nothing', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = signOut();
    expect(getSnapshot().status).toBe('leaving');
    expect(await loadSession()).toBe('unknown');
    markSignedOut();
    expect(getSnapshot().status).toBe('leaving');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    answer(json(200, { success: true, logoutUrl: null }));
    await pending;
    expect(await loadSession()).toBe('unknown');
    markSignedOut();
    expect(getSnapshot().status).toBe('leaving');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('callers during a sign-out share it: one request', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: null }));
    const [a, b] = await Promise.all([signOut(), signOut()]);
    expect(a).toBe(b);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a session read clears the deliberate sign-out marker', async () => {
    localStorage.setItem(SIGNED_OUT_KEY, '1000');
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    await loadSession();
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBe('1000');
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();
  });

  it('a read that proves nothing leaves the backend\'s last "no session" as it is', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Not signed in' }));
    await loadSession();
    fetchMock.mockResolvedValueOnce(json(500, {}));
    expect(await loadSession()).toBe('unknown');
    expect(getSnapshot().status).toBe('signedOut');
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
    expect(await signOut()).toEqual({ ok: true, logoutUrl: expected });
    expect(getSnapshot().status).toBe('leaving');
  });

  it('a sign-out whose answer\'s body never ends is not confirmed after 10 seconds, and the session is back', async () => {
    fetchMock.mockResolvedValueOnce(json(200, body));
    await loadSession();
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(stalledBody());
    const pending = signOut();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(getSnapshot().status).toBe('leaving');
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false });
    expect(getSnapshot()).toEqual({ status: 'signedIn', session: held });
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
    expect(await pending).toBe('unknown');
    expect(getSnapshot().status).toBe('leaving');
  });

  it('a read that started before the marker was written leaves it, even when it answers with a session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = loadSession();
    // Another tab's sign-out is confirmed while this read runs; the backend
    // made this read's answer before that.
    vi.setSystemTime(1_000_500);
    localStorage.setItem(SIGNED_OUT_KEY, '1000500');
    answer(json(200, body));
    expect(await pending).toBe('signedIn');
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBe('1000500');
  });

  it('a read that started after the marker was written clears it when it answers with a session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(2_000_000);
    localStorage.setItem(SIGNED_OUT_KEY, '1999999');
    fetchMock.mockImplementationOnce(async () => json(200, body));
    expect(await loadSession()).toBe('signedIn');
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();
  });

  it('a fresh read waits for the read in flight, then asks again; fresh callers share that read', async () => {
    let first!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { first = resolve; }));
    const shared = loadSession();
    const freshA = loadSession({ fresh: true });
    const freshB = loadSession({ fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementationOnce(async () => json(401, { success: false, error: 'Not signed in' }));
    first(json(200, body));
    expect(await shared).toBe('signedIn');
    expect(await freshA).toBe('signedOut');
    expect(await freshB).toBe('signedOut');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getSnapshot().status).toBe('signedOut');
  });

  it('a fresh read with none in flight is one ordinary read, shared with the others', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
    const results = await Promise.all([loadSession({ fresh: true }), loadSession()]);
    expect(results).toEqual(['signedIn', 'signedIn']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a fresh read still waiting when the store is reset sends nothing', async () => {
    let first!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { first = resolve; }));
    void loadSession();
    const fresh = loadSession({ fresh: true });
    resetSessionForTests();
    fetchMock.mockImplementation(async () => json(200, body));
    first(json(200, body));
    expect(await fresh).toBe('unknown');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getSnapshot().status).toBe('loading');
  });

  it('signOutConfirmed is true only once the backend confirmed a sign-out, and a reset forgets it', async () => {
    fetchMock.mockImplementationOnce(async () => json(200, body));
    await loadSession();
    expect(signOutConfirmed()).toBe(false);
    fetchMock.mockImplementationOnce(async () => json(502, { success: false, error: 'Bad gateway' }));
    expect(await signOut()).toEqual({ ok: false });
    expect(signOutConfirmed()).toBe(false);
    fetchMock.mockImplementationOnce(async () => json(200, { success: true, logoutUrl: null }));
    expect(await signOut()).toEqual({ ok: true, logoutUrl: null });
    expect(signOutConfirmed()).toBe(true);
    resetSessionForTests();
    expect(signOutConfirmed()).toBe(false);
  });

  it('a confirmed sign-out still resolves ok when the marker cannot be written', async () => {
    fetchMock.mockImplementationOnce(async () => json(200, body));
    await loadSession();
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    try {
      fetchMock.mockImplementationOnce(async () => json(200, { success: true, logoutUrl: null }));
      expect(await signOut()).toEqual({ ok: true, logoutUrl: null });
      expect(setItem).toHaveBeenCalledWith(SIGNED_OUT_KEY, expect.any(String));
      expect(signOutConfirmed()).toBe(true);
      expect(getSnapshot().status).toBe('leaving');
    } finally {
      setItem.mockRestore();
    }
  });

  it('keeps nothing in localStorage or sessionStorage', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    await loadSession();
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain('tok');
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain('tok');
  });
});
