import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, type InitialEntry } from 'react-router-dom';

// The API base comes from the environment; pin it so a local VITE_API_URL
// cannot change the addresses these tests expect.
vi.mock('@/lib/apiBaseUrl', () => ({ apiBaseUrl: '' }));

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
import { getSnapshot, loadSession, markSignedOut, resetSessionForTests, signOut } from '@/lib/auth/oidc/session';
import { SIGNED_OUT_KEY, SIGN_IN_START_KEY, resetSignInClickForTests } from '@/lib/auth/oidc/signInStart';

const fetchMock = vi.fn();
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
const noSession = () => json(401, { success: false, error: 'Not signed in' });

const body = { user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'operator', csrfToken: 'tok', expiresAt: '2026-12-02T10:00:00.000Z' };
const contoso: AuthConfigInfo = { mode: 'oidc', providerName: 'Contoso' };

// Sign-in starts with replace (so Back never lands on an auto-starting
// /sign-in), sign-out leaves with assign.
const assign = vi.fn();
const replace = vi.fn();
const reload = vi.fn();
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
  // A fresh answer per request: a Response body can be read only once.
  fetchMock.mockImplementation(async () => noSession());
  vi.stubGlobal('fetch', fetchMock);
  assign.mockReset();
  replace.mockReset();
  reload.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign, replace, reload } });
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
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Fagents%3Ftag%3Dx'));
  });

  it('a lost session (401 on an API call, then on the session route) leads to sign-in from the page the user was on', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/tasks'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    // The API client reports each refused request; the session route decides, once for all three.
    fetchMock.mockResolvedValue(noSession());
    await act(async () => { notifyUnauthorized(); notifyUnauthorized(); notifyUnauthorized(); });
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/sign-in?returnTo=%2Ftasks'));
    expect(screen.queryByText('page')).not.toBeInTheDocument();
    expect(getSnapshot().status).toBe('signedOut');
    expect(sessionCalls()).toBe(2);
  });

  it('starts sign-in by itself on /sign-in', async () => {
    render(at('/sign-in?returnTo=%2Ftests'));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests'));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toMatch(/^\d+$/);
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('starts sign-in once under StrictMode', async () => {
    render(<StrictMode>{at('/sign-in?returnTo=%2Ftests')}</StrictMode>);
    await vi.waitFor(() => expect(replace).toHaveBeenCalled());
    await act(async () => {});
    expect(replace).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign-in was started a moment ago. Waiting for it to finish.')).not.toBeInTheDocument();
  });

  it('sends an unsafe return address to the dashboard instead', async () => {
    render(at('/sign-in?returnTo=%2F%2Fevil.example'));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Fdashboard'));
  });

  it('one tab at a time: waits when another tab has just started, and goes on when the session appears', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in?returnTo=%2Ftests'));
    expect(await screen.findByText('Sign-in was started a moment ago. Waiting for it to finish.')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(json(200, body));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/tests$/));
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('while waiting, re-checks every 2 seconds for 30 seconds, then says it did not finish', async () => {
    vi.useFakeTimers();
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in?returnTo=%2Ftests'));
    await act(async () => {});
    expect(screen.getByText('Sign-in was started a moment ago. Waiting for it to finish.')).toBeInTheDocument();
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
    expect(screen.queryByText('Sign-in was started a moment ago. Waiting for it to finish.')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Sign-in did not finish. Use the button to try again.');
    expect(screen.getByRole('button', { name: 'Sign in with Contoso' })).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(sessionCalls()).toBe(atLimit);
    expect(replace).not.toHaveBeenCalled();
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
    expect(replace).not.toHaveBeenCalled();
  });

  it('stops every timer and listener when it unmounts', async () => {
    vi.useFakeTimers();
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    const { unmount } = render(at('/sign-in?returnTo=%2Ftests'));
    await act(async () => {});
    expect(screen.getByText('Sign-in was started a moment ago. Waiting for it to finish.')).toBeInTheDocument();
    const before = sessionCalls();
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new StorageEvent('storage', { key: SIGN_IN_START_KEY }));
    window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_KEY }));
    setVisibility('visible');
    expect(sessionCalls()).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the check card stops its re-reads when it unmounts', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => json(503, {}));
    const { unmount } = render(at('/tasks'));
    await act(async () => {});
    expect(screen.getByText('The console could not check your sign-in. It keeps trying.')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(sessionCalls()).toBe(2);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(sessionCalls()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the check card re-reads only while the page can be seen, and its button reads Trying… while a read runs', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => json(503, {}));
    render(at('/tasks'));
    await act(async () => {});
    await act(async () => { setVisibility('hidden'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(sessionCalls()).toBe(1);

    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await act(async () => { screen.getByRole('button', { name: 'Try again' }).click(); });
    expect(screen.getByRole('button', { name: 'Trying…' })).toBeDisabled();
    await act(async () => { answer(json(503, {})); });
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('on /sign-in, a first read that proves nothing starts nothing: it says so and offers both buttons', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => json(429, { success: false, error: 'Too many requests' }));
    render(at('/sign-in?returnTo=%2Ftests'));
    await act(async () => {});
    expect(screen.getByRole('status')).toHaveTextContent('The console could not check your sign-in. It keeps trying.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(sessionCalls()).toBeGreaterThanOrEqual(7); // every 5 seconds
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toBeNull();

    // Once the backend answers that there is no session, it starts as usual.
    fetchMock.mockImplementation(async () => noSession());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests');
  });

  it('a click noted on another page starts at once after a deliberate sign-out, and clears the marker', async () => {
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    render(at('/sign-in?returnTo=%2Ftests'));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests'));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();
  });

  it('the spinners have a name for screen readers', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    const page = render(at('/tests'));
    expect(screen.getByRole('status', { name: 'Checking your sign-in' })).toBeInTheDocument();
    page.unmount();
    resetSessionForTests();
    render(at('/sign-in'));
    expect(screen.getByRole('status', { name: 'Checking your sign-in' })).toBeInTheDocument();
  });

  it('the sign-in button takes focus', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in'));
    const button = await screen.findByRole('button', { name: 'Sign in with Contoso' });
    expect(button).toHaveFocus();
  });

  it('the button always starts sign-in', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    render(at('/sign-in?returnTo=%2Ftests'));
    await screen.findByText('Sign-in was started a moment ago. Waiting for it to finish.');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Contoso' }));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests');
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
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Fdashboard'));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign-in was started a moment ago. Waiting for it to finish.')).not.toBeInTheDocument();
  });

  it('a click inside another tab\'s hold starts at once and records its own start, extending the hold', async () => {
    const earlier = Date.now() - 10_000;
    localStorage.setItem(SIGN_IN_START_KEY, String(earlier));
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    render(at('/sign-in?returnTo=%2Ftests'));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Ftests'));
    expect(Number(localStorage.getItem(SIGN_IN_START_KEY))).toBeGreaterThan(earlier);
  });

  it('a reload or a Back into /sign-in after a click does not start again: the click is not in the history', async () => {
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    const first = render(at('/sign-in?returnTo=%2Ftests'));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    first.unmount();

    // A fresh document: new module memory, the same history entry, the hold
    // from that click still active.
    resetSignInClickForTests();
    resetSessionForTests();
    replace.mockReset();
    render(at('/sign-in?returnTo=%2Ftests'));
    expect(await screen.findByText('Sign-in was started a moment ago. Waiting for it to finish.')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('the click path starts once under StrictMode', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    setAuthImplementation(oidcAuth(contoso));
    noteSignInClick();
    render(<StrictMode>{at('/sign-in?returnTo=%2Ftests')}</StrictMode>);
    await vi.waitFor(() => expect(replace).toHaveBeenCalled());
    await act(async () => {});
    expect(replace).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign-in was started a moment ago. Waiting for it to finish.')).not.toBeInTheDocument();
  });

  it('the screen\'s own button records its start even inside another tab\'s hold', async () => {
    const earlier = Date.now() - 10_000;
    localStorage.setItem(SIGN_IN_START_KEY, String(earlier));
    render(at('/sign-in?returnTo=%2Ftests'));
    await screen.findByText('Sign-in was started a moment ago. Waiting for it to finish.');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Contoso' }));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(Number(localStorage.getItem(SIGN_IN_START_KEY))).toBeGreaterThan(earlier);
  });

  it('names the provider on the button, or "your identity provider" when it has no name or an empty one', async () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(Date.now()));
    const first = render(at('/sign-in'));
    expect(await screen.findByRole('button', { name: 'Sign in with Contoso' })).toBeInTheDocument();
    first.unmount();

    resetSessionForTests();
    const second = render(at('/sign-in', { mode: 'oidc' }));
    expect(await screen.findByRole('button', { name: 'Sign in with your identity provider' })).toBeInTheDocument();
    second.unmount();

    resetSessionForTests();
    render(at('/sign-in', { mode: 'oidc', providerName: '' }));
    expect(await screen.findByRole('button', { name: 'Sign in with your identity provider' })).toBeInTheDocument();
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
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toBeNull();
  });

  it('reloads the session when the window gains focus or the tab is shown', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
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
    fetchMock.mockImplementation(async () => noSession());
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
    expect(screen.getByText(`Signed in until ${new Date(body.expiresAt).toLocaleString()} at the latest.`)).toBeInTheDocument();
    expect(screen.getByText('Your account is managed in Contoso.')).toBeInTheDocument();

    fetchMock.mockResolvedValue(json(200, { success: true, logoutUrl: null }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/signed-out'));
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'X-CSRF-Token': 'tok' }),
    }));
  });

  it('tells the person when the sign-out was not confirmed, and the button is disabled while it runs', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
    render(at('/user-profile'));
    expect(await screen.findByText('Ana')).toBeInTheDocument();
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(screen.getByRole('button', { name: 'Signing out…' })).toBeDisabled();
    // The profile stays on screen while the backend is asked.
    expect(screen.getByText('Ana')).toBeInTheDocument();
    await act(async () => { answer(json(502, { success: false, error: 'Bad gateway' })); });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Sign-out could not be confirmed. Your session may still be open. Try again.',
    );
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('names "your identity provider" on the profile when the provider has no name', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/user-profile', { mode: 'oidc' }));
    expect(await screen.findByText('Your account is managed in your identity provider.')).toBeInTheDocument();
  });

  it('a break-glass session\'s profile says it is not an account, and names no provider', async () => {
    fetchMock.mockResolvedValue(json(200, glassBody));
    render(at('/user-profile'));
    expect(await screen.findByText('Break-glass session, opened from the server. It is not an account.')).toBeInTheDocument();
    expect(screen.queryByText(/Your account is managed in/)).not.toBeInTheDocument();
  });
});

const glassBody = {
  user: { id: 'break-glass', name: 'Break-glass (host)', email: '' },
  role: 'admin', csrfToken: 'tok', expiresAt: '2026-12-02T10:00:00.000Z', kind: 'break_glass',
};

describe('the end of a break-glass session in an open tab', () => {
  it('goes to the signed-out page that says so, and starts no sign-in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    fetchMock.mockResolvedValue(json(200, glassBody));
    render(at('/tasks'));
    await vi.waitFor(() => expect(screen.getByText('page')).toBeInTheDocument());
    // The session ends (60 minutes, --end, or sign-out elsewhere): the next read is the backend's 401.
    fetchMock.mockImplementation(async () => noSession());
    await act(async () => { notifyUnauthorized(); });
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/signed-out?reason=break-glass-ended'));
    expect(getSnapshot()).toEqual({ status: 'signedOut', session: null, ended: 'break_glass' });
    // Focus and time pass: still nothing starts.
    await act(async () => { window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(60_000); });
    expect(replace).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/signed-out?reason=break-glass-ended');
  });

  it('/sign-in opened by hand after it holds, and the button still starts sign-in', async () => {
    fetchMock.mockResolvedValue(json(200, glassBody));
    await act(async () => { await loadSession(); });
    fetchMock.mockImplementation(async () => noSession());
    await act(async () => { await loadSession(); });
    expect(getSnapshot().ended).toBe('break_glass');
    render(at('/sign-in'));
    expect(await screen.findByText('You are signed out.')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Contoso' }));
    expect(replace).toHaveBeenCalledWith('/api/auth/oidc/login?returnTo=%2Fdashboard');
  });

  it('a user\'s session that ends still leads to sign-in, as before', async () => {
    fetchMock.mockResolvedValue(json(200, body));
    render(at('/tasks'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    fetchMock.mockImplementation(async () => noSession());
    await act(async () => { notifyUnauthorized(); });
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/sign-in?returnTo=%2Ftasks'));
    expect(getSnapshot().ended).toBeUndefined();
  });
});

describe('a page restored from the back/forward cache', () => {
  const pageShow = (persisted: boolean) =>
    act(async () => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted })); });

  it('after a confirmed sign-out, loads again once and reads nothing itself', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
    render(at('/tests'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    fetchMock.mockImplementation(async () => json(200, { success: true, logoutUrl: null }));
    await act(async () => { expect(await signOut()).toEqual({ ok: true, logoutUrl: null }); });
    const requests = fetchMock.mock.calls.length;

    await pageShow(false);
    expect(reload).not.toHaveBeenCalled();
    await pageShow(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(requests);
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('while signed in, reads the session once and does not load again', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
    render(at('/tests'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    expect(sessionCalls()).toBe(1);

    await pageShow(false);
    expect(sessionCalls()).toBe(1);
    await pageShow(true);
    expect(sessionCalls()).toBe(2);
    expect(reload).not.toHaveBeenCalled();

    // The session ended while the page was in the cache: it finds out at once.
    fetchMock.mockImplementation(async () => noSession());
    await pageShow(true);
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/sign-in?returnTo=%2Ftests'));
    expect(reload).not.toHaveBeenCalled();
  });

  it('under StrictMode, reads once or loads again once', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
    render(<StrictMode>{at('/tests')}</StrictMode>);
    expect(await screen.findByText('page')).toBeInTheDocument();
    const before = sessionCalls();
    await pageShow(true);
    expect(sessionCalls()).toBe(before + 1);

    fetchMock.mockImplementation(async () => json(200, { success: true, logoutUrl: null }));
    await act(async () => { await signOut(); });
    await pageShow(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('stops listening when it unmounts', async () => {
    fetchMock.mockImplementation(async () => json(200, body));
    const { unmount } = render(at('/tests'));
    expect(await screen.findByText('page')).toBeInTheDocument();
    unmount();
    const before = sessionCalls();
    await pageShow(true);
    expect(sessionCalls()).toBe(before);
    fetchMock.mockImplementation(async () => json(200, { success: true, logoutUrl: null }));
    await signOut();
    await pageShow(true);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('oidcAuth', () => {
  it('carries the config it is given', () => {
    expect(oidcAuth(contoso).config).toBe(contoso);
  });

  it('on a 401 asks the session route again, once for several, and never navigates', async () => {
    const impl = oidcAuth(contoso);
    fetchMock.mockImplementation(async () => json(200, body));
    setAuthImplementation(impl);
    await refreshCsrf();
    fetchMock.mockClear();
    impl.onUnauthorized?.();
    impl.onUnauthorized?.();
    await vi.waitFor(() => expect(sessionCalls()).toBe(1));
    // Let that read finish before the next one.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sessionCalls()).toBe(1);
    expect(getSnapshot().status).toBe('signedIn');
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async () => noSession());
    impl.onUnauthorized?.();
    await vi.waitFor(() => expect(getSnapshot().status).toBe('signedOut'));
    expect(sessionCalls()).toBe(2);
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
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

    // Only a read that proved a session counts: one that proved nothing says
    // no, even while a session is held.
    fetchMock.mockResolvedValue(json(200, body));
    await expect(impl.refreshCsrf?.()).resolves.toBe(true);
    fetchMock.mockResolvedValue(json(503, {}));
    await expect(impl.refreshCsrf?.()).resolves.toBe(false);
    expect(getSnapshot().status).toBe('signedIn');
  });

  it('on a refused permission reads the session again, at most once per 30 seconds, and never navigates', async () => {
    vi.useFakeTimers();
    const impl = oidcAuth(contoso);
    fetchMock.mockImplementation(async () => json(200, body));
    setAuthImplementation(impl);
    await act(async () => { await refreshCsrf(); });
    fetchMock.mockClear();

    fetchMock.mockImplementation(async () => json(200, { ...body, role: 'analyst' }));
    impl.onForbidden?.();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(sessionCalls()).toBe(1);
    expect(getSnapshot().session?.role).toBe('analyst');

    // Within 30 seconds: no further read.
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    impl.onForbidden?.();
    impl.onForbidden?.();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(sessionCalls()).toBe(1);

    // After 30 seconds: one more.
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    impl.onForbidden?.();
    impl.onForbidden?.();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(sessionCalls()).toBe(2);
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('a refused permission while a read is in flight asks again once that read settles', async () => {
    const impl = oidcAuth(contoso);
    setAuthImplementation(impl);
    let answer!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const first = refreshCsrf();
    await vi.waitFor(() => expect(sessionCalls()).toBe(1));
    fetchMock.mockImplementation(async () => json(200, { ...body, role: 'explorer' }));
    impl.onForbidden?.();
    // The read sent before the refusal may carry the old role.
    answer(json(200, body));
    await act(async () => { await first; });
    await vi.waitFor(() => expect(getSnapshot().session?.role).toBe('explorer'));
    expect(sessionCalls()).toBe(2);
  });

  it('several refused writes share one session request', async () => {
    const impl = oidcAuth(contoso);
    fetchMock.mockResolvedValue(json(200, body));
    const results = await Promise.all([impl.refreshCsrf?.(), impl.refreshCsrf?.(), impl.refreshCsrf?.()]);
    expect(results).toEqual([true, true, true]);
    expect(sessionCalls()).toBe(1);
  });
});
