import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { render } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { apiClient, useAuthenticatedApi } from '../useAuthenticatedApi';
import { setAuthImplementation } from '@/lib/auth';
import type { AuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

type Adapter = (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>;

const originalAdapter = apiClient.defaults.adapter;
let adapter: Mock<Adapter>;

/** An adapter answer that fails with the given status and JSON body. */
function httpError(status: number, data: unknown): Adapter {
  return async (config) => {
    const response: AxiosResponse = {
      data,
      status,
      statusText: String(status),
      headers: { 'content-type': 'application/json' },
      config,
    };
    throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, null, response);
  };
}

/** An adapter answer that succeeds with the given JSON body. */
function ok(data: unknown): Adapter {
  return async (config) => ({ data, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config });
}

const CSRF_403 = { success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' };
// The fixed sentences shown for the CSRF guard's two refusals.
const CSRF_SENTENCE = 'Your session changed. Reload the page and try again.';
const CROSS_SITE_SENTENCE = "The request was refused because it did not come from the console's own address.";

let token: string | undefined;
let impl: AuthImplementation & {
  onUnauthorized: Mock<() => void>;
  onForbidden: Mock<() => void>;
  refreshCsrf: Mock<() => Promise<boolean>>;
};
let unmount: () => void;

function Probe() {
  useAuthenticatedApi();
  return null;
}

function registerImpl(next: AuthImplementation): void {
  setAuthImplementation(next);
  unmount = render(<Probe />).unmount;
}

/** A header value the adapter received, read the way the server would see it. */
function sentHeader(call: number, name: string): unknown {
  return AxiosHeaders.from(adapter.mock.calls[call][0].headers).get(name);
}

beforeEach(() => {
  token = 'old';
  adapter = vi.fn<Adapter>();
  apiClient.defaults.adapter = adapter;
  impl = {
    config: { mode: 'oidc', providerName: 'Example' },
    useAuthState: () => ({ isLoaded: true, isSignedIn: true, userId: 'ou_1' }),
    useAuthHeaders: () => async (): Promise<Record<string, string>> => (token ? { 'X-CSRF-Token': token } : {}),
    useCurrentUser: () => ({ isLoaded: true, user: { id: 'ou_1', name: 'Ana', email: 'a@example.org' }, role: 'admin', sessionKind: 'user', reload: async () => {} }),
    useSignOut: () => async () => {},
    AuthProvider: ({ children }) => <>{children}</>,
    SignedInOnly: ({ children }) => <>{children}</>,
    SignInScreen: () => null,
    SignUpScreen: () => null,
    ProfileScreen: () => null,
    onUnauthorized: vi.fn<() => void>(),
    onForbidden: vi.fn<() => void>(),
    refreshCsrf: vi.fn(async (): Promise<boolean> => {
      token = 'new';
      return true;
    }),
  };
  registerImpl(impl);
});

afterEach(() => {
  unmount();
  apiClient.defaults.adapter = originalAdapter;
  setAuthImplementation(clerkAuth);
});

describe('apiClient in OIDC mode: a lost session', () => {
  it('tells the implementation about a 401 and still rejects with the backend message', async () => {
    adapter.mockImplementationOnce(httpError(401, { success: false, error: 'Authentication required' }));
    const err = await apiClient.get('/agents').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AxiosError);
    expect(err).toMatchObject({ message: 'Authentication required', response: { status: 401 } });
    expect(impl.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(impl.refreshCsrf).not.toHaveBeenCalled();
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('does the same for the other 401 text', async () => {
    adapter.mockImplementationOnce(httpError(401, { success: false, error: 'Not signed in' }));
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ message: 'Not signed in' });
    expect(impl.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('rejects with the 401 even when the implementation throws', async () => {
    impl.onUnauthorized.mockImplementation(() => { throw new Error('boom'); });
    adapter.mockImplementationOnce(httpError(401, { success: false, error: 'Authentication required' }));
    await expect(apiClient.get('/agents')).rejects.toMatchObject({ message: 'Authentication required', response: { status: 401 } });
  });

  it('does not tell the implementation about other failures', async () => {
    adapter
      .mockImplementationOnce(httpError(500, { success: false, error: 'Internal' }))
      .mockImplementationOnce(httpError(403, { success: false, error: 'Insufficient permissions' }));
    await expect(apiClient.get('/a')).rejects.toMatchObject({ message: 'Internal' });
    await expect(apiClient.get('/b')).rejects.toMatchObject({ message: 'Insufficient permissions' });
    expect(impl.onUnauthorized).not.toHaveBeenCalled();
  });
});

describe('apiClient in OIDC mode: a stale CSRF token', () => {
  it('repeats a write once after a stale CSRF token, with the new token', async () => {
    adapter.mockImplementationOnce(httpError(403, CSRF_403)).mockImplementationOnce(ok({ success: true }));
    await expect(apiClient.post('/x', { a: 1 }, { params: { org: 'o1' } })).resolves.toMatchObject({ data: { success: true } });
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(impl.refreshCsrf).toHaveBeenCalledTimes(1);
    expect(sentHeader(0, 'X-CSRF-Token')).toBe('old');
    expect(sentHeader(1, 'X-CSRF-Token')).toBe('new');
    const [first, second] = adapter.mock.calls.map(([c]) => c);
    expect(second.method).toBe('post');
    expect(second.url).toBe(first.url);
    expect(second.url).toBe('/x');
    expect(second.params).toEqual({ org: 'o1' });
    expect(first.data).toBe(JSON.stringify({ a: 1 }));
    expect(second.data).toBe(JSON.stringify({ a: 1 }));
    expect(sentHeader(1, 'Content-Type')).toBe('application/json');
  });

  it('never sends the repeat marker to the server', async () => {
    adapter.mockImplementationOnce(httpError(403, CSRF_403)).mockImplementationOnce(ok({ success: true }));
    await apiClient.put('/x', { a: 1 }, { params: { q: '1' } });
    const second = adapter.mock.calls[1][0];
    expect(Object.keys(AxiosHeaders.from(second.headers).toJSON()).sort()).toEqual(
      ['Accept', 'Content-Type', 'X-CSRF-Token'].sort(),
    );
    expect(second.params).toEqual({ q: '1' });
  });

  it('repeats a FormData upload with the same FormData', async () => {
    const form = new FormData();
    form.append('file', new Blob(['abc']), 'a.bin');
    adapter.mockImplementationOnce(httpError(403, CSRF_403)).mockImplementationOnce(ok({ success: true }));
    await expect(apiClient.post('/upload', form)).resolves.toMatchObject({ data: { success: true } });
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(adapter.mock.calls[1][0].data).toBe(form);
    expect(sentHeader(1, 'X-CSRF-Token')).toBe('new');
  });

  it('repeats a Blob body with the same Blob', async () => {
    const blob = new Blob(['abc'], { type: 'application/octet-stream' });
    adapter.mockImplementationOnce(httpError(403, CSRF_403)).mockImplementationOnce(ok({ success: true }));
    await expect(apiClient.post('/raw', blob)).resolves.toMatchObject({ data: { success: true } });
    expect(adapter.mock.calls[1][0].data).toBe(blob);
  });

  it('does not repeat a stream body, which cannot be sent twice', async () => {
    const stream = new ReadableStream<Uint8Array>();
    adapter.mockImplementationOnce(httpError(403, CSRF_403));
    await expect(apiClient.post('/stream', stream)).rejects.toMatchObject({ message: CSRF_SENTENCE });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(impl.refreshCsrf).not.toHaveBeenCalled();
  });

  it('does not repeat twice: a second csrf_token refusal is rejected', async () => {
    adapter.mockImplementation(httpError(403, CSRF_403));
    const err = await apiClient.post('/x', { a: 1 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: CSRF_SENTENCE, response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(impl.refreshCsrf).toHaveBeenCalledTimes(1);
  });

  it('does not repeat when the refresh says no', async () => {
    impl.refreshCsrf.mockResolvedValueOnce(false);
    adapter.mockImplementationOnce(httpError(403, CSRF_403));
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ message: CSRF_SENTENCE, response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(impl.refreshCsrf).toHaveBeenCalledTimes(1);
  });

  it('rejects with the refusal when the refresh itself fails', async () => {
    impl.refreshCsrf.mockRejectedValueOnce(new Error('network'));
    adapter.mockImplementationOnce(httpError(403, CSRF_403));
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ message: CSRF_SENTENCE, response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('rejects with the refusal when the refresh throws before it returns a promise', async () => {
    impl.refreshCsrf.mockImplementationOnce(() => { throw new Error('sync'); });
    adapter.mockImplementationOnce(httpError(403, CSRF_403));
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ message: CSRF_SENTENCE, response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a request aborted while the token was refreshed', async () => {
    const controller = new AbortController();
    impl.refreshCsrf.mockImplementationOnce(async () => {
      controller.abort();
      token = 'new';
      return true;
    });
    adapter.mockImplementationOnce(httpError(403, CSRF_403));
    await expect(apiClient.post('/x', { a: 1 }, { signal: controller.signal })).rejects.toMatchObject({ response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('sends the repeat without the old token when the refreshed session gives none', async () => {
    impl.refreshCsrf.mockImplementationOnce(async () => {
      token = undefined;
      return true;
    });
    adapter.mockImplementationOnce(httpError(403, CSRF_403)).mockImplementationOnce(ok({ success: true }));
    await expect(apiClient.post('/x', { a: 1 })).resolves.toMatchObject({ data: { success: true } });
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(sentHeader(0, 'X-CSRF-Token')).toBe('old');
    expect(AxiosHeaders.from(adapter.mock.calls[1][0].headers).has('X-CSRF-Token')).toBe(false);
  });

  it('handles a 401 on the repeated request like any 401', async () => {
    adapter
      .mockImplementationOnce(httpError(403, CSRF_403))
      .mockImplementationOnce(httpError(401, { success: false, error: 'Authentication required' }));
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ message: 'Authentication required', response: { status: 401 } });
    expect(impl.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it('does not repeat an ordinary 403 or a cross_site refusal', async () => {
    adapter
      .mockImplementationOnce(httpError(403, { success: false, error: 'Insufficient permissions' }))
      .mockImplementationOnce(httpError(403, { success: false, error: 'Cross-site request refused', code: 'cross_site' }))
      .mockImplementationOnce(httpError(400, { success: false, error: 'Bad', code: 'csrf_token' }))
      .mockImplementationOnce(httpError(403, 'csrf_token'));
    await expect(apiClient.post('/a', {})).rejects.toMatchObject({ message: 'Insufficient permissions', response: { status: 403 } });
    await expect(apiClient.post('/b', {})).rejects.toMatchObject({ message: CROSS_SITE_SENTENCE, response: { status: 403 } });
    await expect(apiClient.post('/c', {})).rejects.toMatchObject({ message: 'Bad', response: { status: 400 } });
    await expect(apiClient.post('/d', {})).rejects.toMatchObject({ response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(4);
    expect(impl.refreshCsrf).not.toHaveBeenCalled();
    expect(impl.onUnauthorized).not.toHaveBeenCalled();
  });

  it('still answers a non-JSON success on the repeat as a lost session', async () => {
    adapter.mockImplementationOnce(httpError(403, CSRF_403)).mockImplementationOnce(async (config) => ({
      data: '<html></html>', status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' }, config,
    }));
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ code: 'ERR_AUTH_REDIRECT' });
  });
});

describe('apiClient in OIDC mode: a refused permission', () => {
  it('tells the implementation about a 403 without a code, once, and rejects with the backend message', async () => {
    adapter.mockImplementationOnce(httpError(403, { success: false, error: 'Insufficient permissions' }));
    const err = await apiClient.post('/x', { a: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AxiosError);
    expect(err).toMatchObject({ message: 'Insufficient permissions', response: { status: 403 } });
    expect(impl.onForbidden).toHaveBeenCalledTimes(1);
    expect(impl.onUnauthorized).not.toHaveBeenCalled();
    expect(impl.refreshCsrf).not.toHaveBeenCalled();
    // Never repeated.
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('counts a body that is not an object as having no code', async () => {
    adapter.mockImplementationOnce(httpError(403, 'csrf_token'));
    await expect(apiClient.get('/a')).rejects.toMatchObject({ response: { status: 403 } });
    expect(impl.onForbidden).toHaveBeenCalledTimes(1);
  });

  it('a csrf_token refusal goes the existing way and is not a refused permission', async () => {
    adapter.mockImplementationOnce(httpError(403, CSRF_403)).mockImplementationOnce(ok({ success: true }));
    await expect(apiClient.post('/x', { a: 1 })).resolves.toMatchObject({ data: { success: true } });
    expect(impl.refreshCsrf).toHaveBeenCalledTimes(1);
    expect(impl.onForbidden).not.toHaveBeenCalled();
  });

  it('a cross_site refusal is not a refused permission', async () => {
    adapter.mockImplementationOnce(httpError(403, { success: false, error: 'Cross-site request refused', code: 'cross_site' }));
    await expect(apiClient.get('/b')).rejects.toMatchObject({ message: CROSS_SITE_SENTENCE, response: { status: 403 } });
    expect(impl.onForbidden).not.toHaveBeenCalled();
  });

  it('other answers are not a refused permission', async () => {
    adapter
      .mockImplementationOnce(httpError(401, { success: false, error: 'Authentication required' }))
      .mockImplementationOnce(httpError(500, { success: false, error: 'Internal' }))
      .mockImplementationOnce(httpError(503, {
        success: false,
        error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
        code: 'provider_unreachable',
      }));
    await expect(apiClient.get('/a')).rejects.toMatchObject({ response: { status: 401 } });
    await expect(apiClient.get('/b')).rejects.toMatchObject({ response: { status: 500 } });
    await expect(apiClient.get('/c')).rejects.toMatchObject({ response: { status: 503 } });
    expect(impl.onForbidden).not.toHaveBeenCalled();
  });

  it('rejects with the 403 even when the implementation throws', async () => {
    impl.onForbidden.mockImplementation(() => { throw new Error('boom'); });
    adapter.mockImplementationOnce(httpError(403, { success: false, error: 'Insufficient permissions' }));
    await expect(apiClient.get('/a')).rejects.toMatchObject({ message: 'Insufficient permissions', response: { status: 403 } });
  });
});

describe('apiClient in OIDC mode: the provider cannot be reached', () => {
  const UNREACHABLE = {
    success: false,
    error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
    code: 'provider_unreachable',
  };

  it('passes the 503 through with the backend sentence, telling the implementation nothing', async () => {
    adapter.mockImplementationOnce(httpError(503, UNREACHABLE));
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ message: UNREACHABLE.error, response: { status: 503 } });
    expect(impl.onUnauthorized).not.toHaveBeenCalled();
    expect(impl.onForbidden).not.toHaveBeenCalled();
    expect(impl.refreshCsrf).not.toHaveBeenCalled();
    expect(adapter).toHaveBeenCalledTimes(1);
  });
});

describe('apiClient error messages', () => {
  it('shows a fixed sentence for the two CSRF-guard refusals, never the backend text', async () => {
    impl.refreshCsrf.mockResolvedValueOnce(false);
    adapter
      .mockImplementationOnce(httpError(403, { success: false, error: 'backend text', code: 'csrf_token' }))
      .mockImplementationOnce(httpError(403, { success: false, error: 'backend text', code: 'cross_site' }));
    await expect(apiClient.post('/a', {})).rejects.toMatchObject({ message: CSRF_SENTENCE });
    await expect(apiClient.get('/b')).rejects.toMatchObject({ message: CROSS_SITE_SENTENCE });
  });

  it('keeps the backend text for an ordinary 403 and for an unknown code', async () => {
    adapter
      .mockImplementationOnce(httpError(403, { success: false, error: 'Insufficient permissions' }))
      .mockImplementationOnce(httpError(403, { success: false, error: 'Something else', code: 'constructor' }));
    await expect(apiClient.get('/a')).rejects.toMatchObject({ message: 'Insufficient permissions' });
    await expect(apiClient.get('/b')).rejects.toMatchObject({ message: 'Something else' });
  });
});

describe('apiClient in Clerk mode', () => {
  it('does nothing new in Clerk mode', async () => {
    unmount();
    // clerkAuth has neither onUnauthorized nor refreshCsrf.
    setAuthImplementation(clerkAuth);
    const config = { headers: new AxiosHeaders() };
    const unauthorized = new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST');
    unauthorized.response = { data: { error: 'x' }, status: 401, statusText: '401', headers: {}, config };
    const refused = new AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST');
    refused.response = { data: CSRF_403, status: 403, statusText: '403', headers: {}, config };
    adapter.mockRejectedValueOnce(unauthorized).mockRejectedValueOnce(refused);
    // The adapter's own error objects: nothing was repeated or replaced.
    await expect(apiClient.get('/agents')).rejects.toBe(unauthorized);
    await expect(apiClient.post('/x', { a: 1 })).rejects.toBe(refused);
    expect(unauthorized).toMatchObject({ message: 'x', response: { status: 401 } });
    expect(refused).toMatchObject({ message: CSRF_SENTENCE, response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(2);
    unmount = () => {};
  });

  it('a 403 without a code calls nothing and rejects as before', async () => {
    unmount();
    // clerkAuth has no onForbidden.
    expect(clerkAuth.onForbidden).toBeUndefined();
    setAuthImplementation(clerkAuth);
    const config = { headers: new AxiosHeaders() };
    const refused = new AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST');
    refused.response = { data: { success: false, error: 'Insufficient permissions' }, status: 403, statusText: '403', headers: {}, config };
    adapter.mockRejectedValueOnce(refused);
    await expect(apiClient.get('/agents')).rejects.toBe(refused);
    expect(refused).toMatchObject({ message: 'Insufficient permissions', response: { status: 403 } });
    expect(impl.onForbidden).not.toHaveBeenCalled();
    expect(adapter).toHaveBeenCalledTimes(1);
    unmount = () => {};
  });

  it('does nothing new before any implementation is registered', async () => {
    unmount();
    setAuthImplementation(null);
    adapter
      .mockImplementationOnce(httpError(401, { error: 'x' }))
      .mockImplementationOnce(httpError(403, CSRF_403));
    await expect(apiClient.get('/agents')).rejects.toMatchObject({ message: 'x', response: { status: 401 } });
    await expect(apiClient.post('/x', { a: 1 })).rejects.toMatchObject({ response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(2);
    unmount = () => {};
  });
});
