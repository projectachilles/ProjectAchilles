import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

// The API base comes from the environment; pin it so a local VITE_API_URL
// cannot change the addresses these tests expect.
vi.mock('@/lib/apiBaseUrl', () => ({ apiBaseUrl: '' }));

import { loadSession, markSignedOut, resetSessionForTests, signOut } from '@/lib/auth/oidc/session';
import { useAuthHeaders, useAuthState, useCurrentUser, useSignOut } from '@/lib/auth/oidc/hooks';

const fetchMock = vi.fn();
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

const body = { user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'operator', csrfToken: 'tok', expiresAt: '2026-12-02T10:00:00.000Z' };

async function signIn(payload: unknown = body) {
  fetchMock.mockResolvedValueOnce(json(200, payload));
  await act(async () => { await loadSession(); });
}

const assign = vi.fn();
const realLocation = window.location;

beforeEach(() => {
  resetSessionForTests();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
});

describe('OIDC seam hooks', () => {
  it('maps the store to the seam types', async () => {
    const hook = renderHook(() => ({ state: useAuthState(), cur: useCurrentUser() }));
    expect(hook.result.current.state).toEqual({ isLoaded: false, isSignedIn: false, userId: null });
    expect(hook.result.current.cur).toEqual(expect.objectContaining({ isLoaded: false, user: null, role: undefined }));

    await signIn();
    expect(hook.result.current.state).toEqual({ isLoaded: true, isSignedIn: true, userId: 'ou_1' });
    expect(hook.result.current.cur).toEqual(expect.objectContaining({
      isLoaded: true, user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'operator',
    }));

    act(() => markSignedOut());
    expect(hook.result.current.state).toEqual({ isLoaded: true, isSignedIn: false, userId: null });
    expect(hook.result.current.cur).toEqual(expect.objectContaining({ isLoaded: true, user: null, role: undefined }));
  });

  it('a first read that proves nothing is loaded, not signed in, with no user', async () => {
    const hook = renderHook(() => ({ state: useAuthState(), cur: useCurrentUser() }));
    fetchMock.mockResolvedValueOnce(json(500, {}));
    await act(async () => { await loadSession(); });
    expect(hook.result.current.state).toEqual({ isLoaded: true, isSignedIn: false, userId: null });
    expect(hook.result.current.cur).toEqual(expect.objectContaining({ isLoaded: true, user: null, role: undefined }));
  });

  it('while a sign-out runs, shows the session held when it began, and sends its CSRF header', async () => {
    await signIn();
    const hook = renderHook(() => ({ state: useAuthState(), cur: useCurrentUser(), headers: useAuthHeaders() }));
    const before = hook.result.current;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    act(() => { void signOut(); });
    expect(hook.result.current.state).toBe(before.state);
    expect(hook.result.current.cur).toBe(before.cur);
    // The session is still live until the backend confirms: a write sent now
    // must not be refused for a missing token.
    expect(await hook.result.current.headers()).toEqual({ 'X-CSRF-Token': 'tok' });
  });

  it('gives the CSRF header only while signed in', async () => {
    const { result } = renderHook(() => useAuthHeaders());
    expect(await result.current()).toEqual({});
    await signIn();
    expect(await result.current()).toEqual({ 'X-CSRF-Token': 'tok' });
    act(() => markSignedOut());
    expect(await result.current()).toEqual({});
  });

  it('a header function handed out earlier sends the token the store holds now', async () => {
    await signIn();
    const early = renderHook(() => useAuthHeaders()).result.current;
    await signIn({ ...body, csrfToken: 'tok2' });
    expect(await early()).toEqual({ 'X-CSRF-Token': 'tok2' });
  });

  it('returns the same header function and the same user object across renders', async () => {
    const hook = renderHook(() => ({
      headers: useAuthHeaders(), state: useAuthState(), cur: useCurrentUser(), signOut: useSignOut(),
    }));
    const loading = hook.result.current;
    await signIn();
    const first = hook.result.current;
    expect(first.headers).toBe(loading.headers);
    expect(first.signOut).toBe(loading.signOut);
    expect(first.cur.reload).toBe(loading.cur.reload);

    hook.rerender();
    expect(hook.result.current.cur.user).toBe(first.cur.user);
    expect(hook.result.current.cur).toBe(first.cur);
    expect(hook.result.current.state).toBe(first.state);

    // A new CSRF token changes nothing the hooks show.
    await signIn({ ...body, csrfToken: 'tok2' });
    expect(hook.result.current.cur).toBe(first.cur);
    expect(hook.result.current.state).toBe(first.state);
    expect(hook.result.current.headers).toBe(first.headers);

    await signIn({ ...body, user: { ...body.user, name: 'Ana B' } });
    expect(hook.result.current.cur.user).toEqual({ id: 'ou_1', name: 'Ana B', email: 'a@example.org' });
    expect(hook.result.current.cur.user).not.toBe(first.cur.user);
    expect(hook.result.current.state).toBe(first.state);
  });

  it('gives the session kind and its end: break_glass for a break-glass session, user otherwise', async () => {
    const hook = renderHook(() => useCurrentUser());
    expect(hook.result.current.sessionKind).toBe('user');
    expect(hook.result.current.sessionExpiresAt).toBeUndefined();

    await signIn({ ...body, kind: 'break_glass' });
    expect(hook.result.current.sessionKind).toBe('break_glass');
    expect(hook.result.current.sessionExpiresAt).toBe(body.expiresAt);

    await signIn({ ...body, kind: 'oidc' });
    expect(hook.result.current.sessionKind).toBe('user');

    await signIn(body);
    expect(hook.result.current.sessionKind).toBe('user');

    act(() => markSignedOut());
    expect(hook.result.current.sessionKind).toBe('user');
    expect(hook.result.current.sessionExpiresAt).toBeUndefined();
  });

  it('reload reads the session again', async () => {
    const { result } = renderHook(() => useCurrentUser());
    fetchMock.mockResolvedValueOnce(json(200, body));
    await act(async () => { expect(await result.current.reload()).toBeUndefined(); });
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/session', expect.anything());
    expect(result.current.user?.id).toBe('ou_1');
  });

  it('signs out and goes to /signed-out, or to the provider when the backend names one', async () => {
    await signIn();
    const { result } = renderHook(() => useSignOut());
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: null }));
    await act(async () => { await result.current(); });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/auth/logout', expect.objectContaining({ method: 'POST' }));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenLastCalledWith('/signed-out');

    // A new document: the store starts again.
    resetSessionForTests();
    await signIn();
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: 'https://idp.example/logout' }));
    await act(async () => { await result.current(); });
    expect(assign).toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenLastCalledWith('https://idp.example/logout');
  });

  it('a sign-out the backend does not confirm rejects with a fixed sentence and navigates nowhere', async () => {
    await signIn();
    const { result } = renderHook(() => useSignOut());
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    let error: unknown;
    await act(async () => { await result.current().catch((e: unknown) => { error = e; }); });
    expect(error).toEqual(new Error('Sign-out could not be confirmed. Your session may still be open. Try again.'));
    expect(assign).not.toHaveBeenCalled();
  });

  it('after a confirmed sign-out, a later call goes to /signed-out again and sends nothing', async () => {
    await signIn();
    const { result } = renderHook(() => useSignOut());
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: 'https://idp.example/logout' }));
    await act(async () => { await result.current(); });
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenLastCalledWith('https://idp.example/logout');
    const requests = fetchMock.mock.calls.length;

    // The browser did not leave (the provider's page could not be reached),
    // and the person clicks again.
    await act(async () => { await result.current(); });
    expect(assign).toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenLastCalledWith('/signed-out');
    expect(fetchMock).toHaveBeenCalledTimes(requests);
  });

  it('two calls during one sign-out navigate once', async () => {
    await signIn();
    const { result } = renderHook(() => useSignOut());
    fetchMock.mockResolvedValueOnce(json(200, { success: true, logoutUrl: null }));
    await act(async () => { await Promise.all([result.current(), result.current()]); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenCalledTimes(1);
  });
});
