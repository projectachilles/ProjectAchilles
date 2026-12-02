import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders } from 'axios';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';

const auth = vi.hoisted(() => ({
  isLoaded: true,
  isSignedIn: true,
  userId: 'user_1',
  getToken: vi.fn().mockResolvedValue('clerk-session-token'),
}));

vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => auth,
  // The page asks the seam for the session kind (a Clerk session is always a user's).
  useUser: () => ({ user: null, isLoaded: true, isSignedIn: false }),
}));

// The API base comes from the environment; pin it.
vi.mock('@/lib/apiBaseUrl', () => ({ apiBaseUrl: '' }));

import { AuthProvider, setAuthImplementation } from '@/lib/auth';
import type { AuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import { oidcAuth } from '@/lib/auth/oidc';
import { resetSessionForTests } from '@/lib/auth/oidc/session';
import { apiClient, useAuthenticatedApi } from '@/hooks/useAuthenticatedApi';
import CliAuthPage from '../CliAuthPage';

type Adapter = (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>;

const originalAdapter = apiClient.defaults.adapter;
const adapter = vi.fn<Adapter>();
const fetchMock = vi.fn();

const answer = (status: number, data: unknown): Adapter => async (config) => {
  const response: AxiosResponse = {
    data, status, statusText: String(status), headers: { 'content-type': 'application/json' }, config,
  };
  if (status >= 400) {
    throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, null, response);
  }
  return response;
};
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

const sentHeader = (call: number, name: string) =>
  AxiosHeaders.from(adapter.mock.calls[call][0].headers).get(name);

// The page sits inside the app, where the API client has its headers.
function Page() {
  useAuthenticatedApi();
  return <CliAuthPage />;
}

const CLERK_SENTENCE = /The CLI stays signed in for 7 days\. Your account is checked again about every hour while you use it\./;

beforeEach(() => {
  auth.getToken.mockClear();
  adapter.mockReset();
  apiClient.defaults.adapter = adapter;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState({}, '', '/cli-auth');
});

afterEach(() => {
  apiClient.defaults.adapter = originalAdapter;
  setAuthImplementation(clerkAuth);
  resetSessionForTests();
  vi.unstubAllGlobals();
});

describe('CliAuthPage in Clerk mode', () => {
  it('shows the form', () => {
    render(<Page />);
    expect(screen.getByLabelText('Device Code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Authorize CLI' })).toBeInTheDocument();
  });

  it('states how long a CLI sign-in lasts and that the account is re-checked', () => {
    render(<Page />);
    expect(screen.getByText(CLERK_SENTENCE)).toBeInTheDocument();
    expect(screen.queryByText(/The session expires in 7 days/)).not.toBeInTheDocument();
    expect(screen.queryByText(/up to 7 days/)).not.toBeInTheDocument();
  });

  it('reads the grant and lifetime sentences as one paragraph, with a space between them', () => {
    render(<Page />);
    expect(screen.getByText(/This grants the CLI access/).textContent).toBe(
      'This grants the CLI access to your ProjectAchilles account. The CLI stays signed in for 7 days. '
      + 'Your account is checked again about every hour while you use it.',
    );
  });

  it('shows the client\'s own sentence for an answer that is not JSON', async () => {
    adapter.mockImplementation(async (config) => ({
      data: '<html>sign in</html>', status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' }, config,
    }));
    const user = userEvent.setup();
    render(<Page />);
    await user.type(screen.getByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));
    expect(await screen.findByText('Session expired or authentication failed')).toBeInTheDocument();
    expect(screen.queryByText('Verification failed')).not.toBeInTheDocument();
  });

  it('shows the generic message for a refusal with no body, never axios\'s own text', async () => {
    adapter.mockImplementation(answer(502, null));
    const user = userEvent.setup();
    render(<Page />);
    await user.type(screen.getByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));
    expect(await screen.findByText('Verification failed')).toBeInTheDocument();
    expect(screen.queryByText(/Request failed with status code/)).not.toBeInTheDocument();
  });

  it('ignores a device code supplied by an untrusted verification link', () => {
    window.history.replaceState({}, '', '/cli-auth?code=EVIL-2345');
    render(<Page />);
    expect(screen.getByLabelText('Device Code')).toHaveValue('');
    expect(auth.getToken).not.toHaveBeenCalled();
    expect(adapter).not.toHaveBeenCalled();
  });

  it('verifies a code only after the user enters and approves it, with the bearer header', async () => {
    adapter.mockImplementation(answer(200, { success: true }));
    const user = userEvent.setup();
    render(<Page />);

    await user.type(screen.getByLabelText('Device Code'), 'abcd-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));

    expect(await screen.findByRole('heading', { name: 'CLI Authorized' })).toBeInTheDocument();
    expect(adapter).toHaveBeenCalledOnce();
    const config = adapter.mock.calls[0][0];
    expect(config.method).toBe('post');
    expect(config.url).toBe('/cli/auth/verify');
    expect(config.baseURL).toBe('/api');
    expect(JSON.parse(config.data as string)).toEqual({ user_code: 'ABCD-2345' });
    expect(sentHeader(0, 'Authorization')).toBe('Bearer clerk-session-token');
  });

  it('shows the backend message when the code is refused', async () => {
    adapter.mockImplementation(answer(400, { success: false, error: 'Code expired or unknown' }));
    const user = userEvent.setup();
    render(<Page />);
    await user.type(screen.getByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));
    expect(await screen.findByText('Code expired or unknown')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'CLI Authorized' })).not.toBeInTheDocument();
  });

  it('shows the generic message when the refusal has no error text', async () => {
    adapter.mockImplementation(answer(500, {}));
    const user = userEvent.setup();
    render(<Page />);
    await user.type(screen.getByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));
    expect(await screen.findByText('Verification failed')).toBeInTheDocument();
  });
});

describe('CliAuthPage in OIDC mode', () => {
  function useOidc(providerName: string) {
    setAuthImplementation(oidcAuth({ mode: 'oidc', providerName }));
  }

  it('shows the form, not a notice that the CLI is unavailable', () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    render(<Page />);
    expect(screen.getByLabelText('Device Code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Authorize CLI' })).toBeInTheDocument();
    expect(screen.queryByText(/not available with this sign-in mode/)).not.toBeInTheDocument();
  });

  it('words the lifetime with the provider name', () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    render(<Page />);
    expect(screen.getByText(
      'The CLI stays signed in for up to 7 days, or until your account can no longer be confirmed with Contoso.',
      { exact: false },
    )).toBeInTheDocument();
    expect(screen.queryByText(CLERK_SENTENCE)).not.toBeInTheDocument();
  });

  it('reads the grant and lifetime sentences as one paragraph, with a space between them', () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    render(<Page />);
    expect(screen.getByText(/This grants the CLI access/).textContent).toBe(
      'This grants the CLI access to your ProjectAchilles account. The CLI stays signed in for up to 7 days, '
      + 'or until your account can no longer be confirmed with Contoso.',
    );
  });

  it('shows the client\'s fixed sentence when the CSRF token is refused a second time', async () => {
    fetchMock.mockImplementation(async () => json(200, {
      user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'admin', csrfToken: 'tok', expiresAt: '2099-12-02T10:00:00.000Z',
    }));
    adapter.mockImplementation(answer(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' }));
    useOidc('Contoso');
    const user = userEvent.setup();
    render(<AuthProvider><Page /></AuthProvider>);

    await user.type(await screen.findByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));

    expect(await screen.findByText('Your session changed. Reload the page and try again.')).toBeInTheDocument();
    expect(screen.queryByText('Missing or invalid CSRF token')).not.toBeInTheDocument();
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it('falls back to "your identity provider" when the provider has no name', () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: '' } });
    render(<Page />);
    expect(screen.getByText(
      'The CLI stays signed in for up to 7 days, or until your account can no longer be confirmed with your identity provider.',
      { exact: false },
    )).toBeInTheDocument();
  });

  it('posts once through the API client with the CSRF header and the upper-cased code', async () => {
    fetchMock.mockImplementation(async () => json(200, {
      user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'admin', csrfToken: 'tok', expiresAt: '2099-12-02T10:00:00.000Z',
    }));
    adapter.mockImplementation(answer(200, { success: true }));
    useOidc('Contoso');
    const user = userEvent.setup();
    render(<AuthProvider><Page /></AuthProvider>);

    await user.type(await screen.findByLabelText('Device Code'), 'abcd-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));

    expect(await screen.findByRole('heading', { name: 'CLI Authorized' })).toBeInTheDocument();
    expect(adapter).toHaveBeenCalledOnce();
    expect(adapter.mock.calls[0][0].url).toBe('/cli/auth/verify');
    expect(JSON.parse(adapter.mock.calls[0][0].data as string)).toEqual({ user_code: 'ABCD-2345' });
    expect(sentHeader(0, 'X-CSRF-Token')).toBe('tok');
    expect(sentHeader(0, 'Authorization')).toBeUndefined();
  });

  it('repeats the request once after a csrf_token refusal, with the new token', async () => {
    let sessions = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url !== '/api/auth/session') throw new Error(`unexpected request to ${url}`);
      sessions += 1;
      return json(200, {
        user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'admin',
        csrfToken: sessions === 1 ? 'tok' : 'tok2', expiresAt: '2099-12-02T10:00:00.000Z',
      });
    });
    adapter
      .mockImplementationOnce(answer(403, { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' }))
      .mockImplementationOnce(answer(200, { success: true }));
    useOidc('Contoso');
    const user = userEvent.setup();
    render(<AuthProvider><Page /></AuthProvider>);

    await user.type(await screen.findByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));

    expect(await screen.findByRole('heading', { name: 'CLI Authorized' })).toBeInTheDocument();
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(sentHeader(0, 'X-CSRF-Token')).toBe('tok');
    expect(sentHeader(1, 'X-CSRF-Token')).toBe('tok2');
  });

  it('shows the backend message for a 503 from an unreachable provider', async () => {
    const impl: AuthImplementation = {
      ...clerkAuth,
      config: { mode: 'oidc', providerName: 'Contoso' },
      useAuthState: () => ({ isLoaded: true, isSignedIn: true, userId: 'ou_1' }),
      useAuthHeaders: () => async () => ({ 'X-CSRF-Token': 'tok' }),
    };
    setAuthImplementation(impl);
    adapter.mockImplementation(answer(503, {
      success: false, error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
      code: 'provider_unreachable',
    }));
    const user = userEvent.setup();
    render(<Page />);
    await user.type(screen.getByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));
    expect(await screen.findByText(/identity provider cannot be reached/)).toBeInTheDocument();
  });
});

describe('CliAuthPage in a break-glass session', () => {
  it('the CLI approval page says the same', async () => {
    setAuthImplementation({
      ...clerkAuth,
      config: { mode: 'oidc', providerName: 'Contoso' },
      useAuthState: () => ({ isLoaded: true, isSignedIn: true, userId: 'break-glass' }),
      useCurrentUser: () => ({
        isLoaded: true, user: { id: 'break-glass', name: 'Break-glass (host)', email: '' }, role: 'admin',
        sessionKind: 'break_glass', reload: async () => {},
      }),
    });
    render(<Page />);
    expect(screen.getByText('Not available in a break-glass session.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Device Code')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Authorize CLI' })).not.toBeInTheDocument();
    await waitFor(() => expect(adapter).not.toHaveBeenCalled());
  });
});

describe('CliAuthPage signed out', () => {
  it('asks to sign in first and sends nothing', async () => {
    setAuthImplementation({
      ...clerkAuth,
      useAuthState: () => ({ isLoaded: true, isSignedIn: false, userId: null }),
    });
    const user = userEvent.setup();
    render(<Page />);
    await user.type(screen.getByLabelText('Device Code'), 'ABCD-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));
    expect(await screen.findByText('Not authenticated. Please sign in first.')).toBeInTheDocument();
    await waitFor(() => expect(adapter).not.toHaveBeenCalled());
  });
});
