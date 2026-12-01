import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

// As in App.test.tsx: the providers that call the API through axios, and the
// router's pages, are replaced. The page below reads the auth seam, so it
// shows only when the whole path ran: fetch, the dynamic Clerk import, the
// registration and the Clerk provider.
vi.mock('@/hooks/useAuthenticatedApi', () => ({ useAuthenticatedApi: () => {}, apiClient: {} }));
vi.mock('@/hooks/useAnalyticsAuth', () => ({
  AnalyticsAuthProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/hooks/useConsoleIdentity', () => ({
  ConsoleIdentityProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/routes/AppRouter', async () => {
  const { useAuthState } = await import('@/lib/auth');
  return {
    default: function FirstScreen() {
      return <p>signed in as {useAuthState().userId}</p>;
    },
  };
});

import { hasAuthImplementation, setAuthImplementation } from '@/lib/auth';
import { resetAuthBootForTests } from '@/lib/auth/boot';
import App from '../App';

beforeEach(() => {
  setAuthImplementation(null);
  resetAuthBootForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  resetAuthBootForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App start-up', () => {
  it('asks the backend for its mode, loads Clerk and shows the first screen', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ mode: 'clerk' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    expect(await screen.findByText('signed in as test-user-001')).toBeInTheDocument();   // through the global Clerk mock
    expect(hasAuthImplementation()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/api\/auth\/config$/), expect.objectContaining({ method: 'GET' }));
  });

  it('shows the retry screen when the backend cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'The console cannot reach its server' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText(/signed in as/)).not.toBeInTheDocument();
    expect(hasAuthImplementation()).toBe(false);
  });
});
