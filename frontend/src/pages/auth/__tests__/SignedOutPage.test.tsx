import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { setAuthImplementation, type AuthConfigInfo } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import SignedOutPage from '../SignedOutPage';

const GENERIC = 'Sign-in did not complete. Try again, or ask your administrator.';

const assign = vi.fn();
const noteSignInClick = vi.fn();
const realLocation = window.location;

function Where() {
  const { pathname, search, state } = useLocation();
  return <p data-testid="location" data-state={JSON.stringify(state ?? null)}>{pathname + search}</p>;
}

function renderAt(url: string, config: AuthConfigInfo = { mode: 'oidc', providerName: 'Contoso' }) {
  // The page reads only the mode and the provider's name from the seam.
  setAuthImplementation({ ...clerkAuth, config, noteSignInClick });
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/signed-out" element={<SignedOutPage />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  assign.mockReset();
  noteSignInClick.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign } });
});
afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  setAuthImplementation(clerkAuth);
});

describe('SignedOutPage', () => {
  it.each([
    [null, 'You are signed out.'],
    ['expired', 'Sign-in took too long or was already completed. Try again.'],
    ['provider_unreachable', "Your organization's sign-in service could not be reached. Try again in a moment."],
    ['sign_in_failed', GENERIC],
    ['<script>alert(1)</script>', GENERIC],
    ['constructor', GENERIC],
    ['', GENERIC],
  ])('reason %j shows %j', (reason, sentence) => {
    renderAt(reason === null ? '/signed-out' : `/signed-out?reason=${encodeURIComponent(reason)}`);
    expect(screen.getByRole('heading', { name: sentence })).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();
    // The page shows the fixed sentence, never the value it was given.
    if (reason) expect(screen.getByRole('main').textContent).not.toContain(reason);
  });

  it('the signed-out page explains a refused link', async () => {
    vi.useFakeTimers();
    renderAt('/signed-out?reason=break-glass');
    const heading = screen.getByRole('heading', {
      name: 'This break-glass link can no longer be used. Links work once and for 10 minutes. '
        + 'Make a new one on the server: achilles-installer break-glass, '
        + 'or docker compose exec backend node dist/scripts/breakGlass.js',
    });
    // Both commands are shown as code.
    const commands = [...heading.querySelectorAll('code')].map((c) => c.textContent);
    expect(commands).toEqual(['achilles-installer break-glass', 'docker compose exec backend node dist/scripts/breakGlass.js']);
    // No sign-in starts by itself: the person reached this page from a link, not from a sign-in.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    window.dispatchEvent(new Event('focus'));
    expect(assign).not.toHaveBeenCalled();
    expect(noteSignInClick).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/signed-out?reason=break-glass');
  });

  it('says when a break-glass session has ended, and starts nothing', async () => {
    vi.useFakeTimers();
    renderAt('/signed-out?reason=break-glass-ended');
    expect(screen.getByRole('heading', {
      name: 'The break-glass session has ended. If you still need one, make a new link on the server.',
    })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    window.dispatchEvent(new Event('focus'));
    expect(assign).not.toHaveBeenCalled();
    expect(noteSignInClick).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/signed-out?reason=break-glass-ended');
  });

  it('puts the focus on the Sign in button', () => {
    renderAt('/signed-out');
    expect(screen.getByRole('button', { name: 'Sign in' })).toHaveFocus();
  });

  it('never starts sign-in by itself', async () => {
    vi.useFakeTimers();
    renderAt('/signed-out?reason=expired');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    window.dispatchEvent(new Event('focus'));
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/signed-out?reason=expired');
  });

  it('the Sign in button goes to the sign-in page, noting the click through the seam', async () => {
    renderAt('/signed-out?reason=provider_unreachable');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const where = screen.getByTestId('location');
    expect(where).toHaveTextContent(/^\/sign-in$/);
    // The click goes through the seam, in memory; the history entry carries nothing.
    expect(noteSignInClick).toHaveBeenCalledTimes(1);
    expect(where.getAttribute('data-state')).toBe('null');
    expect(assign).not.toHaveBeenCalled();
  });

  it('redirects to / in Clerk mode', () => {
    renderAt('/signed-out?reason=expired', { mode: 'clerk' });
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/);
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument();
  });
});
