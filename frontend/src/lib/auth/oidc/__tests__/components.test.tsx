import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, type InitialEntry } from 'react-router-dom';

// The API base comes from the environment; pin it so a local VITE_API_URL
// cannot change the addresses these tests expect.
vi.mock('@/lib/auth/boot', () => ({ apiBaseUrl: '' }));

import {
  AuthProvider,
  ProfileScreen,
  noteSignInClick,
  SignedInOnly,
  SignInScreen,
  SignUpScreen,
  notifyUnauthorized,
  refreshCsrf,
  setAuthImplementation,
} from '@/lib/auth';
import type { AuthConfigInfo } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import { oidcAuth } from '@/lib/auth/oidc';
import { getSnapshot, markSignedOut, resetSessionForTests } from '@/lib/auth/oidc/session';
import { SIGN_IN_START_KEY, resetSignInClickForTests } from '@/lib/auth/oidc/signInStart';

const fetchMock = vi.fn();
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
const noSession = () => json(401, { success: false, error: 'Not signed in' });

const body = { user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'operator', csrfToken: 'tok', expiresAt: '2026-12-02T10:00:00.000Z' };
const contoso: AuthConfigInfo = { mode: 'oidc', providerName: 'Contoso' };

const assign = vi.fn();
const realLocation = window.location;

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="location">{pathname + search}</p>;
}

function at(entry: InitialEntry, config: AuthConfigInfo = contoso) {
  setAuthImplementation(oidcAuth(config));
  return (
    <AuthProvider>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/sign-in/*" element={<SignInScreen />} />
          <Route path="/sign-up/*" element={<SignUpScreen />} />
          <Route path="/user-profile" element={<SignedInOnly><ProfileScreen /></SignedInOnly>} />
          <Route path="*" element={<SignedInOnly><p>page</p></SignedInOnly>} />
        </Routes>
        <Where />
      </MemoryRouter>
    </AuthProvider>
  );
}

const sessionCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/auth/session').length;

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  resetSessionForTests();
  resetSignInClickForTests();
  localStorage.clear();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(noSession());
  vi.stubGlobal('fetch', fetchMock);
  assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  delete (document as { visibilityState?: unknown }).visibilityState;
  localStorage.clear();
  setAuthImplementation(clerkAuth);
});

describe('OIDC screens', () => {
  it('shows a spinner while the session loads, then the page', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((r) => { answer = r; }));
    render(at('/tests'));
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(screen.queryByText('page')).not.toBeInTheDocument();
    await act(async () => { answer(json(200, body)); });
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument();
  });

  it('sends a visitor without a session to sign-in, keeping where they were', async () => {
    render(at('/agents?tag=x'));
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/sign-in?returnTo=%2Fagents%3Ftag%3Dx'));
    expect(screen.queryByText('page')).not.toBeInTheDocument();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Fagents%3Ftag%3Dx'));
  });

  it('a lost session (401 on an API call) leads to sign-in from the page the user was on', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/tasks'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    // The API client reports each refused request; several at once lead to one sign-in.
    act(() => { notifyUnauthorized(); notifyUnauthorized(); notifyUnauthorized(); });
    expect(screen.getByTestId('location')).toHaveTextContent('/sign-in?returnTo=%2Ftasks');
    expect(screen.queryByText('page')).not.toBeInTheDocument();
    expect(getSnapshot().status).toBe('signedOut');
  });

  it('starts sign-in by itself on /sign-in', async () => {
    render(at('/sign-in?returnTo=%2Ftests'));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests'));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toMatch(/^\d+$/);
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('starts sign-in once under StrictMode', async () => {
    render(<StrictMode>{at('/sign-in?returnTo=%2Ftests')}</StrictMode>);
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    await act(async () => {});
    expect(assign).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign-in is in progress in another tab.')).not.toBeInTheDocument();
  });

  it('sends an unsafe return address to the dashboard instead', async () => {
    render(at('/sign-in?returnTo=%2F%2Fevil.example'));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Fdashboard'));
  });

  it('one tab at a time: waits when another tab has just started, and goes on when the session appears', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in?returnTo=%2Ftests'));
    expect(await screen.findByText('Sign-in is in progress in another tab.')).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(json(200, body));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/tests$/));
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  it('while waiting, re-checks every 2 seconds for 30 seconds, then shows the button only', async () => {
    vi.useFakeTimers();
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in?returnTo=%2Ftests'));
    await act(async () => {});
    expect(screen.getByText('Sign-in is in progress in another tab.')).toBeInTheDocument();
    expect(sessionCalls()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(sessionCalls()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(sessionCalls()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(sessionCalls()).toBe(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(26_000); });
    const atLimit = sessionCalls();
    expect(atLimit).toBeGreaterThanOrEqual(15);
    expect(screen.queryByText('Sign-in is in progress in another tab.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with Contoso' })).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(sessionCalls()).toBe(atLimit);
    expect(assign).not.toHaveBeenCalled();
  });

  it('while waiting, re-checks when the other tab records a start, when the tab is shown, and on focus', async () => {
    vi.useFakeTimers();
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in?returnTo=%2Ftests'));
    await act(async () => {});
    expect(sessionCalls()).toBe(1);

    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'another-key' })); });
    expect(sessionCalls()).toBe(1);
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: SIGN_IN_START_KEY })); });
    expect(sessionCalls()).toBe(2);
    await act(async () => { setVisibility('hidden'); });
    expect(sessionCalls()).toBe(2);
    await act(async () => { setVisibility('visible'); });
    expect(sessionCalls()).toBe(3);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(sessionCalls()).toBe(4);
    expect(assign).not.toHaveBeenCalled();
  });

  it('stops every timer and listener when it unmounts', async () => {
    vi.useFakeTimers();
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    const { unmount } = render(at('/sign-in?returnTo=%2Ftests'));
    await act(async () => {});
    expect(screen.getByText('Sign-in is in progress in another tab.')).toBeInTheDocument();
    const before = sessionCalls();
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new StorageEvent('storage', { key: SIGN_IN_START_KEY }));
    setVisibility('visible');
    expect(sessionCalls()).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the button always starts sign-in', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in?returnTo=%2Ftests'));
    await screen.findByText('Sign-in is in progress in another tab.');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Contoso' }));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests');
  });

  // The reason for the click flag: this tab's own start a moment ago (the
  // provider sent it straight back to /signed-out or /no-access) must not make
  // the next click wait for "another tab".
  it('a click within 15 seconds of this tab\'s own earlier start begins sign-in', async () => {
    const earlier = Date.now() - 5_000;
    localStorage.setItem(SIGN_IN_START_KEY, String(earlier));
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    render(at('/sign-in'));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Fdashboard'));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign-in is in progress in another tab.')).not.toBeInTheDocument();
  });

  it('a click inside another tab\'s hold starts at once and records its own start, extending the hold', async () => {
    const earlier = Date.now() - 10_000;
    localStorage.setItem(SIGN_IN_START_KEY, String(earlier));
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    render(at('/sign-in?returnTo=%2Ftests'));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests'));
    expect(Number(localStorage.getItem(SIGN_IN_START_KEY))).toBeGreaterThan(earlier);
  });

  it('a reload or a Back into /sign-in after a click does not start again: the click is not in the history', async () => {
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    const first = render(at('/sign-in?returnTo=%2Ftests'));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    first.unmount();

    // A fresh document: new module memory, the same history entry, the hold
    // from that click still active.
    resetSignInClickForTests();
    resetSessionForTests();
    assign.mockReset();
    render(at('/sign-in?returnTo=%2Ftests'));
    expect(await screen.findByText('Sign-in is in progress in another tab.')).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  it('the click path starts once under StrictMode', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    render(<StrictMode>{at('/sign-in?returnTo=%2Ftests')}</StrictMode>);
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    await act(async () => {});
    expect(assign).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign-in is in progress in another tab.')).not.toBeInTheDocument();
  });

  it('the screen\'s own button records its start even inside another tab\'s hold', async () => {
    const earlier = Date.now() - 10_000;
    localStorage.setItem(SIGN_IN_START_KEY, String(earlier));
    render(at('/sign-in?returnTo=%2Ftests'));
    await screen.findByText('Sign-in is in progress in another tab.');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Contoso' }));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(Number(localStorage.getItem(SIGN_IN_START_KEY))).toBeGreaterThan(earlier);
  });

  it('names the provider on the button, or "your organization"', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    const first = render(at('/sign-in'));
    expect(await screen.findByRole('button', { name: 'Sign in with Contoso' })).toBeInTheDocument();
    first.unmount();

    resetSessionForTests();
    render(at('/sign-in', { mode: 'oidc' }));
    expect(await screen.findByRole('button', { name: 'Sign in with your organization' })).toBeInTheDocument();
  });

  it('shows a provider name with markup as plain text', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in', { mode: 'oidc', providerName: '<img src=x onerror=alert(1)>' }));
    expect(await screen.findByRole('button', { name: 'Sign in with <img src=x onerror=alert(1)>' })).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('goes straight to the return address when already signed in', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/sign-in?returnTo=%2Ftests%3Fx%3D1'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/tests?x=1');
    expect(assign).not.toHaveBeenCalled();
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toBeNull();
  });

  it('reloads the session when the window gains focus or the tab is shown', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/tests'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(sessionCalls()).toBe(1);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(sessionCalls()).toBe(2);
    await act(async () => { setVisibility('hidden'); });
    expect(sessionCalls()).toBe(2);
    await act(async () => { setVisibility('visible'); });
    expect(sessionCalls()).toBe(3);

    // The session ended elsewhere: the next focus finds out and leads to sign-in.
    fetchMock.mockResolvedValue(noSession());
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/sign-in?returnTo=%2Ftests'));
  });

  it('sends /sign-up to /sign-in', async () => {
    render(at('/sign-up'));
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/sign-in$/));
  });

  it('shows name, email, role and the session end on the profile, and signs out', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/user-profile'));
    expect(await screen.findByText('Ana')).toBeInTheDocument();
    expect(screen.getByText('a@example.org')).toBeInTheDocument();
    expect(screen.getByText('Operator')).toBeInTheDocument();
    expect(screen.getByText(`Signed in until ${new Date(body.expiresAt).toLocaleString()}`)).toBeInTheDocument();
    expect(screen.getByText('Your account is managed in Contoso.')).toBeInTheDocument();

    fetchMock.mockResolvedValue(json(200, { success: true, logoutUrl: null }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/signed-out'));
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'X-CSRF-Token': 'tok' }),
    }));
  });

  it('names "your organization" on the profile when the provider has no name', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/user-profile', { mode: 'oidc' }));
    expect(await screen.findByText('Your account is managed in your organization.')).toBeInTheDocument();
  });
});

describe('oidcAuth', () => {
  it('carries the config it is given', () => {
    expect(oidcAuth(contoso).config).toBe(contoso);
  });

  it('on a 401 marks the session ended and nothing else: no request, no navigation', async () => {
    const impl = oidcAuth(contoso);
    fetchMock.mockResolvedValue(json(200, body));
    setAuthImplementation(impl);
    await refreshCsrf();
    fetchMock.mockClear();
    impl.onUnauthorized?.();
    impl.onUnauthorized?.();
    expect(getSnapshot().status).toBe('signedOut');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('refreshes the CSRF token by reading the session again, and says whether the request is worth repeating', async () => {
    const impl = oidcAuth(contoso);
    fetchMock.mockResolvedValue(json(200, body));
    await expect(impl.refreshCsrf?.()).resolves.toBe(true);
    fetchMock.mockResolvedValue(json(200, { ...body, csrfToken: 'tok2' }));
    await expect(impl.refreshCsrf?.()).resolves.toBe(true);
    expect(getSnapshot().session?.csrfToken).toBe('tok2');

    act(() => markSignedOut());
    fetchMock.mockResolvedValue(noSession());
    await expect(impl.refreshCsrf?.()).resolves.toBe(false);
  });

  it('several refused writes share one session request', async () => {
    const impl = oidcAuth(contoso);
    fetchMock.mockResolvedValue(json(200, body));
    const results = await Promise.all([impl.refreshCsrf?.(), impl.refreshCsrf?.(), impl.refreshCsrf?.()]);
    expect(results).toEqual([true, true, true]);
    expect(sessionCalls()).toBe(1);
  });
});
