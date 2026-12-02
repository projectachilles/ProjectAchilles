// The life of an OIDC session, end to end in the frontend: the real OIDC
// implementation behind the seam, the real API client, the gate and the
// sign-in screen in a router. Only fetch, the API client's adapter and the
// browser's own navigation are stubbed. Each case counts every navigation the
// page asks the browser for, because in a browser the last one wins.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode, useEffect } from 'react';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AxiosError } from 'axios';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';

// The API base comes from the environment; pin it so a local VITE_API_URL
// cannot change the addresses these tests expect.
vi.mock('@/lib/apiBaseUrl', () => ({ apiBaseUrl: '' }));

import { AuthProvider, SignedInOnly, SignInScreen, setAuthImplementation, useCurrentUser, useSignOut } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import { oidcAuth } from '@/lib/auth/oidc';
import { getSnapshot, resetSessionForTests } from '@/lib/auth/oidc/session';
import { resetSignInClickForTests } from '@/lib/auth/oidc/signInStart';
import { apiClient, useAuthenticatedApi } from '@/hooks/useAuthenticatedApi';

const SIGNED_OUT_KEY = 'achilles-signed-out';
const NOT_CONFIRMED = 'Sign-out could not be confirmed. Your session may still be open. Try again.';
const CANNOT_CHECK = 'The console could not check your sign-in. It keeps trying.';
const LOGIN_TASKS = '/api/auth/oidc/login?returnTo=%2Ftasks';

type Handler = (init?: RequestInit) => Promise<Response>;

const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
const sessionBody = (csrfToken = 'tok') => ({
  user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'admin', csrfToken, expiresAt: '2026-12-02T10:00:00.000Z',
});
const hasSession = (csrfToken = 'tok'): Handler => async () => json(200, sessionBody(csrfToken));
const noSession: Handler = async () => json(401, { success: false, error: 'Not signed in' });
const loggedOut = (logoutUrl: string | null = null): Handler => async () => json(200, { success: true, logoutUrl });
// A request that never answers until the store's 10-second limit aborts it.
const hang: Handler = (init) => new Promise<Response>((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
});

// The scripted backend: each route answers from its queue, then its default.
let sessionQueue: Handler[];
let sessionDefault: Handler;
let logoutQueue: Handler[];
const fetchMock = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
  if (url === '/api/auth/session') return (sessionQueue.shift() ?? sessionDefault)(init);
  if (url === '/api/auth/logout') return (logoutQueue.shift() ?? loggedOut())(init);
  return Promise.reject(new Error(`unexpected request to ${url}`));
});
const callsTo = (url: string) => fetchMock.mock.calls.filter(([u]) => u === url);

// Any other API route answers 401 unless a case says otherwise, as the
// backend does when it forwards an upstream service's refusal.
type Adapter = (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>;
const originalAdapter = apiClient.defaults.adapter;
const refusedWith = (status: number, data: unknown): Adapter => async (config) => {
  const response: AxiosResponse = {
    data, status, statusText: String(status), headers: { 'content-type': 'application/json' }, config,
  };
  throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, null, response);
};
const upstream401 = refusedWith(401, { success: false, error: 'The analytics service refused its key' });
const adapter = vi.fn<Adapter>(upstream401);

// The backend's answer while the identity provider cannot be reached past the grace period.
const UNREACHABLE = {
  success: false,
  error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
  code: 'provider_unreachable',
};
const unreachable: Handler = async () => json(503, UNREACHABLE);

const assign = vi.fn();
const replace = vi.fn();
const realLocation = window.location;
const navigations = () => [...assign.mock.calls, ...replace.mock.calls].map(([to]) => to as string);

// Every address the router showed, in order.
let visited: string[];
function Where() {
  const { pathname, search } = useLocation();
  useEffect(() => { visited.push(pathname + search); }, [pathname, search]);
  return <p data-testid="location">{pathname + search}</p>;
}

function ApiClient() {
  useAuthenticatedApi();
  return null;
}

// The promise of the last click on the page's sign-out button.
let lastSignOut: Promise<void> | null;
function Page() {
  const signOut = useSignOut();
  const { role } = useCurrentUser();
  const click = () => {
    lastSignOut = signOut();
    lastSignOut.catch(() => {});
  };
  return (
    <div>
      <p>page</p>
      <p data-testid="role">{role}</p>
      <button type="button" onClick={click}>Sign out</button>
    </div>
  );
}

function app(entry: string, strict = false) {
  setAuthImplementation(oidcAuth({ mode: 'oidc', providerName: 'Contoso' }));
  const tree = (
    <AuthProvider>
      <ApiClient />
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/sign-in/*" element={<SignInScreen />} />
          <Route path="*" element={<SignedInOnly><Page /></SignedInOnly>} />
        </Routes>
        <Where />
      </MemoryRouter>
    </AuthProvider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

/** Lets every pending promise and the renders they cause settle. */
async function settle(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function clickSignOut() {
  await act(async () => { screen.getByRole('button', { name: 'Sign out' }).click(); });
  await settle();
}

/** Three API calls refused at once, settled before the session read answers. */
async function threeRefusedCalls() {
  await act(async () => {
    await Promise.allSettled([apiClient.get('/a'), apiClient.get('/b'), apiClient.post('/c', {})]);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  resetSessionForTests();
  resetSignInClickForTests();
  localStorage.clear();
  sessionQueue = [];
  sessionDefault = hasSession();
  logoutQueue = [];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  apiClient.defaults.adapter = adapter;
  adapter.mockReset();
  adapter.mockImplementation(upstream401);
  assign.mockReset();
  replace.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign, replace } });
  visited = [];
  lastSignOut = null;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  apiClient.defaults.adapter = originalAdapter;
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  delete (document as { visibilityState?: unknown }).visibilityState;
  localStorage.clear();
  setAuthImplementation(clerkAuth);
});

describe('signing out', () => {
  it('a confirmed sign-out navigates once, to /signed-out, and leaves the marker', async () => {
    app('/tasks');
    await settle();
    expect(screen.getByText('page')).toBeInTheDocument();

    await clickSignOut();
    // Later events must not start anything either.
    window.dispatchEvent(new Event('focus'));
    await settle(60_000);

    expect(navigations()).toEqual(['/signed-out']);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(visited.some((v) => v.startsWith('/sign-in'))).toBe(false);
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toMatch(/^\d+$/);
    await expect(lastSignOut).resolves.toBeUndefined();
  });

  it('with a provider sign-out address, navigates once, to that address', async () => {
    logoutQueue = [loggedOut('https://idp.example/logout')];
    app('/tasks');
    await settle();
    await clickSignOut();
    await settle(60_000);
    expect(navigations()).toEqual(['https://idp.example/logout']);
  });

  it.each([
    ['a 502', (async () => json(502, { success: false, error: 'Bad gateway' })) as Handler],
    ['a timeout', hang],
  ])('a sign-out that is not confirmed (%s) navigates nowhere and keeps the session', async (_name, answer) => {
    logoutQueue = [answer];
    app('/tasks');
    await settle();
    await clickSignOut();
    await settle(10_000);

    expect(navigations()).toEqual([]);
    expect(screen.getByText('page')).toBeInTheDocument();
    await expect(lastSignOut).rejects.toThrow(NOT_CONFIRMED);
    expect(getSnapshot().status).toBe('signedIn');
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();
    expect(visited.some((v) => v.startsWith('/sign-in'))).toBe(false);
  });

  it('after a csrf_token refusal, reads the session once and repeats the sign-out once with the new token', async () => {
    sessionQueue = [hasSession('tok'), hasSession('tok2')];
    logoutQueue = [async () => json(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' })];
    app('/tasks');
    await settle();
    await clickSignOut();
    await settle();

    expect(callsTo('/api/auth/session')).toHaveLength(2);
    const posts = callsTo('/api/auth/logout');
    expect(posts).toHaveLength(2);
    expect((posts[0][1]?.headers as Record<string, string>)['X-CSRF-Token']).toBe('tok');
    expect((posts[1][1]?.headers as Record<string, string>)['X-CSRF-Token']).toBe('tok2');
    expect(navigations()).toEqual(['/signed-out']);
  });
});

describe('signing out, the less common paths', () => {
  const csrfRefusal: Handler = async () => json(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });

  it('a second sign-out after one that was not confirmed navigates once, after the second', async () => {
    logoutQueue = [async () => json(502, { success: false, error: 'Bad gateway' })];
    app('/tasks');
    await settle();
    await clickSignOut();
    await expect(lastSignOut).rejects.toThrow(NOT_CONFIRMED);
    expect(navigations()).toEqual([]);
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();

    await clickSignOut();
    await settle(60_000);
    expect(callsTo('/api/auth/logout')).toHaveLength(2);
    expect(navigations()).toEqual(['/signed-out']);
    await expect(lastSignOut).resolves.toBeUndefined();
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toMatch(/^\d+$/);
  });

  it('after a csrf_token refusal, a session read that finds no session ends in a confirmed sign-out', async () => {
    sessionQueue = [hasSession('tok'), noSession];
    logoutQueue = [csrfRefusal, noSession];
    app('/tasks');
    await settle();
    await clickSignOut();
    await settle(60_000);

    const posts = callsTo('/api/auth/logout');
    expect(posts).toHaveLength(2);
    expect((posts[1][1]?.headers as Record<string, string>)['X-CSRF-Token']).toBeUndefined();
    expect(navigations()).toEqual(['/signed-out']);
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toMatch(/^\d+$/);
    expect(visited.some((v) => v.startsWith('/sign-in'))).toBe(false);
  });

  it('a confirmed sign-out navigates even when the marker cannot be written', async () => {
    app('/tasks');
    await settle();
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    try {
      await clickSignOut();
      await settle(60_000);
      expect(setItem).toHaveBeenCalledWith(SIGNED_OUT_KEY, expect.any(String));
    } finally {
      setItem.mockRestore();
    }
    await expect(lastSignOut).resolves.toBeUndefined();
    expect(navigations()).toEqual(['/signed-out']);
  });
});

describe('a 401 from an API route', () => {
  it('only asks the session route again: with a session, the page stays and nothing navigates', async () => {
    app('/tasks');
    await settle();
    expect(callsTo('/api/auth/session')).toHaveLength(1);

    let answer: (() => void) | undefined;
    sessionQueue = [() => new Promise<Response>((resolve) => { answer = () => resolve(json(200, sessionBody())); })];
    await threeRefusedCalls();
    expect(adapter).toHaveBeenCalledTimes(3);
    await act(async () => { answer?.(); });
    await settle();

    expect(callsTo('/api/auth/session')).toHaveLength(2);
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(navigations()).toEqual([]);
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/tasks$/);
    expect(getSnapshot().status).toBe('signedIn');
  });

  it('when the session route says there is no session, goes to sign-in and starts it once, replacing the entry', async () => {
    app('/tasks');
    await settle();
    sessionDefault = noSession;
    await threeRefusedCalls();
    await settle();

    expect(screen.getByTestId('location')).toHaveTextContent(`/sign-in?returnTo=${encodeURIComponent('/tasks')}`);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(LOGIN_TASKS);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('a role lowered by the backend\'s re-check', () => {
  it('a 403 without a code reads the session again: the new role shows, the page stays and nothing navigates', async () => {
    app('/tasks');
    await settle();
    expect(screen.getByTestId('role')).toHaveTextContent(/^admin$/);
    expect(callsTo('/api/auth/session')).toHaveLength(1);

    adapter.mockImplementation(refusedWith(403, { success: false, error: 'Insufficient permissions' }));
    sessionDefault = async () => json(200, { ...sessionBody(), role: 'analyst' });
    await act(async () => { await apiClient.post('/agents/admin/tasks', {}).catch(() => {}); });
    await settle();

    expect(callsTo('/api/auth/session')).toHaveLength(2);
    expect(screen.getByTestId('role')).toHaveTextContent(/^analyst$/);
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/tasks$/);
    expect(navigations()).toEqual([]);
    expect(adapter).toHaveBeenCalledTimes(1);
  });
});

describe('the identity provider cannot be reached', () => {
  it('every API call and the session route answer 503: the page stays, nothing navigates, the session is held', async () => {
    app('/tasks');
    await settle();
    adapter.mockImplementation(refusedWith(503, UNREACHABLE));
    sessionDefault = unreachable;

    await threeRefusedCalls();
    // A focus reads the session route, which answers the same 503.
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await settle(60_000);

    expect(callsTo('/api/auth/session').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(screen.queryByText(CANNOT_CHECK)).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/tasks$/);
    expect(visited.some((v) => v.startsWith('/sign-in'))).toBe(false);
    expect(navigations()).toEqual([]);
    expect(getSnapshot().status).toBe('signedIn');
    expect(getSnapshot().session?.role).toBe('admin');
  });

  it('on a fresh load the check card shows in place, and a later 200 renders the page', async () => {
    sessionQueue = [unreachable];
    app('/tasks');
    await settle();
    expect(screen.getByText(CANNOT_CHECK)).toBeInTheDocument();
    expect(screen.queryByText('page')).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/tasks$/);
    expect(navigations()).toEqual([]);

    // The card's own re-check reads the session again; the provider is back.
    await settle(5_000);
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(navigations()).toEqual([]);
  });

  it('a csrf_token refusal reads the session, gets the 503 and rejects the original refusal without repeating it', async () => {
    app('/tasks');
    await settle();
    adapter.mockImplementation(refusedWith(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' }));
    sessionDefault = unreachable;

    let err: unknown;
    await act(async () => { err = await apiClient.post('/c', {}).catch((e: unknown) => e); });
    await settle();

    expect(err).toBeInstanceOf(AxiosError);
    expect(err).toMatchObject({ message: 'Your session changed. Reload the page and try again.', response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(callsTo('/api/auth/session')).toHaveLength(2);
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(navigations()).toEqual([]);
    expect(getSnapshot().status).toBe('signedIn');
  });
});

describe('a first read that proves nothing', () => {
  const tooMany: Handler = async () => json(429, { success: false, error: 'Too many requests' });

  it('a 429 shows the check card in place, and a later 200 renders the page', async () => {
    sessionQueue = [tooMany];
    app('/tasks');
    await settle();
    expect(screen.getByText(CANNOT_CHECK)).toBeInTheDocument();
    expect(screen.queryByText('page')).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/tasks$/);
    expect(navigations()).toEqual([]);

    await act(async () => { screen.getByRole('button', { name: 'Try again' }).click(); });
    await settle();
    expect(screen.getByText('page')).toBeInTheDocument();
    expect(navigations()).toEqual([]);
  });

  it('a 429 shows the check card, and a later backend 401 (read by the 5-second re-check) goes to sign-in', async () => {
    sessionQueue = [tooMany];
    sessionDefault = noSession;
    app('/tasks');
    await settle();
    expect(screen.getByText(CANNOT_CHECK)).toBeInTheDocument();
    expect(navigations()).toEqual([]);

    await settle(5_000);
    expect(screen.getByTestId('location')).toHaveTextContent(`/sign-in?returnTo=${encodeURIComponent('/tasks')}`);
  });

  it('a timeout shows the check card in place, with no navigation', async () => {
    sessionQueue = [hang];
    app('/tasks');
    await settle(10_000);
    expect(screen.getByText(CANNOT_CHECK)).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/tasks$/);
    expect(navigations()).toEqual([]);
  });
});

describe('after a deliberate sign-out', () => {
  it('/sign-in waits for a click, then starts once and clears the marker', async () => {
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
    sessionDefault = noSession;
    app('/sign-in?returnTo=%2Ftasks');
    await settle();
    expect(screen.getByText('You are signed out.')).toBeInTheDocument();
    await settle(31_000);
    expect(navigations()).toEqual([]);

    await act(async () => { screen.getByRole('button', { name: 'Sign in with Contoso' }).click(); });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(LOGIN_TASKS);
    expect(assign).not.toHaveBeenCalled();
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();
  });

  it('another tab\'s sign-out reaches a signed-in tab through the marker, and that tab waits for a click', async () => {
    app('/tasks');
    await settle();
    expect(callsTo('/api/auth/session')).toHaveLength(1);

    // The other tab signed out: the session is gone and the marker is written.
    sessionDefault = noSession;
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_KEY })); });
    await settle();

    expect(callsTo('/api/auth/session')).toHaveLength(2);
    expect(screen.getByTestId('location')).toHaveTextContent(`/sign-in?returnTo=${encodeURIComponent('/tasks')}`);
    expect(screen.getByText('You are signed out.')).toBeInTheDocument();
    await settle(31_000);
    expect(navigations()).toEqual([]);
  });
});

describe('another tab\'s sign-out while a read runs', () => {
  it('reads again after the read in flight, keeps the marker, and with the backend\'s 401 waits for a click', async () => {
    app('/tasks');
    await settle();
    expect(callsTo('/api/auth/session')).toHaveLength(1);

    // A read is in flight; the backend made its answer before the other tab's sign-out.
    let answer: (() => void) | undefined;
    sessionQueue = [() => new Promise<Response>((resolve) => { answer = () => resolve(json(200, sessionBody())); })];
    sessionDefault = noSession;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(callsTo('/api/auth/session')).toHaveLength(2);
    await settle(50);

    // The other tab's sign-out is confirmed: the marker is written.
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_KEY })); });
    // Not answered by the read in flight: it started before the sign-out.
    expect(callsTo('/api/auth/session')).toHaveLength(2);

    await act(async () => { answer?.(); });
    await settle();
    expect(callsTo('/api/auth/session')).toHaveLength(3);
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toMatch(/^\d+$/);
    expect(screen.getByTestId('location')).toHaveTextContent(`/sign-in?returnTo=${encodeURIComponent('/tasks')}`);
    expect(screen.getByText('You are signed out.')).toBeInTheDocument();
    await settle(31_000);
    expect(navigations()).toEqual([]);
  });
});

describe('under StrictMode', () => {
  it('a confirmed sign-out still navigates exactly once', async () => {
    app('/tasks', true);
    await settle();
    await clickSignOut();
    await settle(60_000);
    expect(navigations()).toEqual(['/signed-out']);
  });

  it('a lost session still starts sign-in exactly once', async () => {
    app('/tasks', true);
    await settle();
    sessionDefault = noSession;
    await threeRefusedCalls();
    await settle(60_000);
    expect(navigations()).toEqual([LOGIN_TASKS]);
    expect(replace).toHaveBeenCalledTimes(1);
  });
});
