import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { setAuthImplementation } from '@/lib/auth';
import type { AuthConfigInfo, CurrentUser } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import { BreakGlassBanner } from '../BreakGlassBanner';

// 14:05 in the viewer's own time zone, whatever the machine's zone is.
const ENDS = new Date(2026, 11, 2, 14, 5).toISOString();

function session(
  sessionKind: CurrentUser['sessionKind'],
  { config = { mode: 'oidc', providerName: 'Contoso' } as AuthConfigInfo, signOut = vi.fn(async () => {}) } = {},
) {
  const current: CurrentUser = {
    isLoaded: true,
    user: sessionKind === 'break_glass'
      ? { id: 'break-glass', name: 'Break-glass (host)', email: '' }
      : { id: 'ou_1', name: 'Ana', email: 'a@example.org' },
    role: 'admin',
    sessionKind,
    sessionExpiresAt: ENDS,
    reload: async () => {},
  };
  setAuthImplementation({ ...clerkAuth, config, useCurrentUser: () => current, useSignOut: () => signOut });
  return signOut;
}

afterEach(() => setAuthImplementation(clerkAuth));

describe('BreakGlassBanner', () => {
  it('the banner shows for a break-glass session only', async () => {
    const signOut = session('break_glass');
    const { unmount } = render(<BreakGlassBanner />);
    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent('Break-glass session.');
    expect(banner).toHaveTextContent('Signed in from the server, not through Contoso. It ends at 14:05.');
    await act(async () => { screen.getByRole('button', { name: 'Sign out' }).click(); });
    expect(signOut).toHaveBeenCalledTimes(1);
    unmount();

    session('user');
    const { container } = render(<BreakGlassBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it('names the identity provider generically when it has no name', () => {
    session('break_glass', { config: { mode: 'oidc', providerName: '' } });
    render(<BreakGlassBanner />);
    expect(screen.getByRole('status')).toHaveTextContent('Signed in from the server, not through your identity provider.');
  });

  it('the banner cannot be dismissed and is not printed', () => {
    session('break_glass');
    render(<BreakGlassBanner />);
    const banner = screen.getByRole('status');
    expect(banner).toHaveClass('print:hidden');
    // Its only control is Sign out: nothing closes or hides it.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Sign out']);
    expect(screen.queryByRole('button', { name: /dismiss|close/i })).toBeNull();
  });

  it('the banner is announced', () => {
    session('break_glass');
    render(<BreakGlassBanner />);
    // A polite live region holding the whole message, so a screen reader reads it.
    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent('Break-glass session.');
    expect(banner).not.toHaveAttribute('aria-live', 'off');
    expect(banner).not.toHaveAttribute('aria-hidden', 'true');
  });

  it('shows why a sign-out failed', async () => {
    session('break_glass', { signOut: vi.fn(async () => { throw new Error('Sign-out could not be confirmed.'); }) });
    render(<BreakGlassBanner />);
    await act(async () => { screen.getByRole('button', { name: 'Sign out' }).click(); });
    expect(screen.getByRole('alert')).toHaveTextContent('Sign-out could not be confirmed.');
  });
});
