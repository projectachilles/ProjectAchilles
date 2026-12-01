import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setAuthImplementation, type AuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

vi.mock('@/lib/auth/boot', () => ({ loadAuthImplementation: vi.fn() }));

import { loadAuthImplementation } from '@/lib/auth/boot';
import { AuthGate } from '../AuthGate';

afterEach(() => {
  setAuthImplementation(clerkAuth);
  vi.mocked(loadAuthImplementation).mockReset();
});

describe('AuthGate', () => {
  it('renders its children at once when an implementation is already registered', () => {
    render(<AuthGate><p>app</p></AuthGate>);                 // setup.ts registered Clerk
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).not.toHaveBeenCalled();
  });

  it('shows nothing of the app while the mode loads, then the app', async () => {
    setAuthImplementation(null);
    let done!: (i: AuthImplementation) => void;
    vi.mocked(loadAuthImplementation).mockReturnValue(new Promise((r) => { done = r; }));
    const { container } = render(<AuthGate><p>app</p></AuthGate>);
    expect(screen.queryByText('app')).not.toBeInTheDocument();
    // An empty, busy container: no spinner or text that would flash on every load.
    expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    expect(container.textContent).toBe('');
    await act(async () => { setAuthImplementation(clerkAuth); done(clerkAuth); });
    expect(screen.getByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).toHaveBeenCalledTimes(1);
  });

  it('shows a retry screen when the backend cannot be reached, and starts the app after a retry that works', async () => {
    setAuthImplementation(null);
    vi.mocked(loadAuthImplementation)
      .mockRejectedValueOnce(Object.assign(new Error('x'), { kind: 'unreachable' }))
      .mockImplementationOnce(async () => { setAuthImplementation(clerkAuth); return clerkAuth; });
    render(<AuthGate><p>app</p></AuthGate>);
    expect(await screen.findByRole('heading', { name: 'The console cannot reach its server' })).toBeInTheDocument();
    expect(screen.getByText('Check your connection and try again.')).toBeInTheDocument();
    expect(screen.queryByText('app')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('app')).toBeInTheDocument();
    expect(loadAuthImplementation).toHaveBeenCalledTimes(2);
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
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.queryByText('app')).not.toBeInTheDocument();
  });

  it('starts no second request while a retry is still loading', async () => {
    setAuthImplementation(null);
    let done!: (i: AuthImplementation) => void;
    vi.mocked(loadAuthImplementation)
      .mockRejectedValueOnce(Object.assign(new Error('x'), { kind: 'unreachable' }))
      .mockReturnValueOnce(new Promise((r) => { done = r; }));
    render(<AuthGate><p>app</p></AuthGate>);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    // Two clicks in one go, before React has drawn the loading state.
    act(() => { retry.click(); retry.click(); });
    expect(loadAuthImplementation).toHaveBeenCalledTimes(2);
    await act(async () => { setAuthImplementation(clerkAuth); done(clerkAuth); });
    expect(screen.getByText('app')).toBeInTheDocument();
  });

  it('ignores a load that ends after it unmounts', async () => {
    setAuthImplementation(null);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail!: (e: unknown) => void;
    vi.mocked(loadAuthImplementation).mockReturnValue(new Promise((_r, reject) => { fail = reject; }));
    const { unmount, container } = render(<AuthGate><p>app</p></AuthGate>);
    unmount();
    await act(async () => { fail(Object.assign(new Error('x'), { kind: 'unreachable' })); });
    expect(container).toBeEmptyDOMElement();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
