import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setAuthImplementation, type AuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

vi.mock('@/lib/auth/boot', () => ({ loadAuthImplementation: vi.fn() }));
// An API on another origin than the page, as the split-origin screen describes it.
vi.mock('@/lib/apiBaseUrl', () => ({ apiBaseUrl: 'https://api.example.org/base' }));

import { loadAuthImplementation } from '@/lib/auth/boot';
import { AuthGate } from '../AuthGate';

const unreachable = () => Object.assign(new Error('The sign-in mode request failed with 502'), { kind: 'unreachable' });
const loadsClerk = async () => { setAuthImplementation(clerkAuth); return clerkAuth; };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  setAuthImplementation(clerkAuth);
  vi.mocked(loadAuthImplementation).mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  // An own property set by a test shadows jsdom's getter; removing it restores 'visible'.
  delete (document as { visibilityState?: unknown }).visibilityState;
});

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('AuthGate', () => {
  it('renders its children at once when an implementation is already registered', () => {
    render(<AuthGate><p>app</p></AuthGate>);                 // setup.ts registered Clerk
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).not.toHaveBeenCalled();
  });

  it('renders its children when an implementation is registered between its render and its effect', () => {
    setAuthImplementation(null);
    // Renders after the gate in the same pass, before any effect runs.
    function RegistersWhileRendering() {
      setAuthImplementation(clerkAuth);
      return null;
    }
    render(<><AuthGate><p>app</p></AuthGate><RegistersWhileRendering /></>);
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).not.toHaveBeenCalled();
  });

  it('shows nothing of the app while the mode loads, then the app', async () => {
    setAuthImplementation(null);
    let done!: (i: AuthImplementation) => void;
    vi.mocked(loadAuthImplementation).mockReturnValue(new Promise((r) => { done = r; }));
    const { container } = render(<AuthGate><p>app</p></AuthGate>);
    expect(screen.queryByText('app')).not.toBeInTheDocument();
    // A busy container with no text; its indicator fades in only after 1.5 s (CSS).
    expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    expect(container.textContent).toBe('');
    await act(async () => { setAuthImplementation(clerkAuth); done(clerkAuth); });
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).toHaveBeenCalledTimes(1);
  });

  it('shows the loading indicator only after a CSS delay of 1.5 seconds', () => {
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation).mockReturnValue(new Promise(() => {}));
    render(<AuthGate><p>app</p></AuthGate>);
    const indicator = screen.getByRole('status', { name: 'Loading' });
    expect(indicator.className).toMatch(/\bdelay-1500\b/);
    expect(indicator.className).toMatch(/\bfade-in\b/);
    expect(indicator.className).toMatch(/\bfill-mode-both\b/);
  });

  it('starts exactly one load under StrictMode', async () => {
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation).mockImplementation(loadsClerk);
    render(<StrictMode><AuthGate><p>app</p></AuthGate></StrictMode>);
    expect(await screen.findByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).toHaveBeenCalledTimes(1);
  });

  it('shows a retry screen when the backend cannot be reached, and starts the app after a retry that works', async () => {
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation)
      .mockRejectedValueOnce(unreachable())
      .mockImplementationOnce(loadsClerk);
    render(<AuthGate><p>app</p></AuthGate>);
    expect(await screen.findByRole('heading', { name: 'The console cannot reach its server' })).toBeInTheDocument();
    expect(screen.getByText('It may still be starting, or your connection may be down. This page keeps trying.')).toBeInTheDocument();
    expect(screen.queryByText('app')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).toHaveBeenCalledTimes(2);
  });

  it('logs why the load failed', async () => {
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation).mockRejectedValue(unreachable());
    render(<AuthGate><p>app</p></AuthGate>);
    await screen.findByRole('heading', { name: 'The console cannot reach its server' });
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'The sign-in mode request failed with 502');
  });

  it('treats an error without a known kind as unreachable', async () => {
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation).mockRejectedValue(new Error('something else'));
    render(<AuthGate><p>app</p></AuthGate>);
    expect(await screen.findByRole('heading', { name: 'The console cannot reach its server' })).toBeInTheDocument();
  });

  it('explains a split origin without a retry button', async () => {
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation).mockRejectedValue(Object.assign(new Error('x'), { kind: 'split_origin' }));
    render(<AuthGate><p>app</p></AuthGate>);
    expect(await screen.findByRole('heading', { name: 'This console is not set up for this sign-in mode' })).toBeInTheDocument();
    expect(screen.getByText(/needs the console and its API on one address/)).toBeInTheDocument();
    expect(screen.getByText(
      `The console is at ${window.location.origin}; its API is at https://api.example.org, from the VITE_API_URL setting.`,
    )).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.queryByText('app')).not.toBeInTheDocument();
  });

  it('starts no second request while a retry is still loading', async () => {
    setAuthImplementation(null);
    let done!: (i: AuthImplementation) => void;
    vi.mocked(loadAuthImplementation)
      .mockRejectedValueOnce(unreachable())
      .mockReturnValueOnce(new Promise((r) => { done = r; }));
    render(<AuthGate><p>app</p></AuthGate>);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    // Two clicks in one go, before the first try has ended.
    act(() => { retry.click(); retry.click(); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(2);
    await act(async () => { setAuthImplementation(clerkAuth); done(clerkAuth); });
    expect(screen.getByText('app')).toBeInTheDocument();
  });

  it('shows that a try is running: the button is disabled and reads "Trying…" until it ends', async () => {
    setAuthImplementation(null);
    let fail!: (e: unknown) => void;
    vi.mocked(loadAuthImplementation)
      .mockRejectedValueOnce(unreachable())
      .mockReturnValueOnce(new Promise((_r, reject) => { fail = reject; }));
    render(<AuthGate><p>app</p></AuthGate>);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(retry).toBeEnabled();
    await userEvent.click(retry);
    const busy = screen.getByRole('button', { name: 'Trying…' });
    expect(busy).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    await act(async () => { fail(unreachable()); });
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(loadAuthImplementation).toHaveBeenCalledTimes(2);
  });

  it('tries again every 5 seconds and starts the app without a click once the backend answers', async () => {
    vi.useFakeTimers();
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation)
      .mockRejectedValueOnce(unreachable())
      .mockRejectedValueOnce(unreachable())
      .mockImplementationOnce(loadsClerk);
    render(<AuthGate><p>app</p></AuthGate>);
    await act(async () => {});
    expect(screen.getByRole('heading', { name: 'The console cannot reach its server' })).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(1);
    // The quiet try fails: the screen stays as it is, never the empty loading view.
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: 'The console cannot reach its server' })).toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(3);
    expect(screen.getByText('app')).toBeInTheDocument();
    // Ready: no more tries.
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(3);
  });

  it('does not try while the page is hidden, and tries at once when it is shown again', async () => {
    vi.useFakeTimers();
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation)
      .mockRejectedValueOnce(unreachable())
      .mockImplementationOnce(loadsClerk);
    render(<AuthGate><p>app</p></AuthGate>);
    await act(async () => {});
    act(() => setVisibility('hidden'));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(1);
    await act(async () => { setVisibility('visible'); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(2);
    expect(screen.getByText('app')).toBeInTheDocument();
  });

  it('stops trying after it unmounts', async () => {
    vi.useFakeTimers();
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation).mockRejectedValue(unreachable());
    const { unmount } = render(<AuthGate><p>app</p></AuthGate>);
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(loadAuthImplementation).toHaveBeenCalledTimes(1);
  });

  it('asks for a reload, and tries nothing by itself, when the sign-in code did not load', async () => {
    vi.useFakeTimers();
    setAuthImplementation(null);
    const reload = vi.fn();
    const location = window.location;
    // jsdom's location.reload cannot be replaced; swap the whole object for the test.
    Object.defineProperty(window, 'location', { configurable: true, value: { ...location, reload } });
    try {
      vi.mocked(loadAuthImplementation).mockRejectedValue(Object.assign(new Error('x'), { kind: 'chunk' }));
      render(<AuthGate><p>app</p></AuthGate>);
      await act(async () => {});
      expect(screen.getByRole('heading', { name: 'The console cannot reach its server' })).toBeInTheDocument();
      expect(screen.getByText('A newer version of the console may have been installed. Reload the page.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(loadAuthImplementation).toHaveBeenCalledTimes(1);
      act(() => screen.getByRole('button', { name: 'Reload' }).click());
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: location });
    }
  });
});
