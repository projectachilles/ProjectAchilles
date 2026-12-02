import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { setAuthImplementation, type AuthConfigInfo } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import NoAccessPage from '../NoAccessPage';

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
        <Route path="/no-access" element={<NoAccessPage />} />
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

describe('NoAccessPage', () => {
  it('names the four roles and the provider', () => {
    renderAt('/no-access');
    expect(screen.getByRole('heading', { name: 'Your account has no role in this console.' })).toBeInTheDocument();
    expect(screen.getByText(
      'Ask an administrator to give you one of these roles in Contoso: Administrator, Operator, Analyst or Explorer. Then sign in again.',
    )).toBeInTheDocument();
  });

  it('says "your identity provider" when the provider has no name or an empty one', () => {
    const first = renderAt('/no-access', { mode: 'oidc' });
    expect(screen.getByText(/one of these roles in your identity provider: Administrator/)).toBeInTheDocument();
    first.unmount();
    renderAt('/no-access', { mode: 'oidc', providerName: '' });
    expect(screen.getByText(/one of these roles in your identity provider: Administrator/)).toBeInTheDocument();
  });

  it('puts the focus on the Sign in again button', () => {
    renderAt('/no-access');
    expect(screen.getByRole('button', { name: 'Sign in again' })).toHaveFocus();
  });

  it('shows a provider name with markup as plain text', () => {
    renderAt('/no-access', { mode: 'oidc', providerName: '<img src=x onerror=alert(1)>' });
    expect(screen.getByText(/roles in <img src=x onerror=alert\(1\)>: Administrator/)).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('never starts sign-in by itself', async () => {
    vi.useFakeTimers();
    renderAt('/no-access');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/no-access');
  });

  it('the Sign in again button goes to the sign-in page, noting the click through the seam', async () => {
    renderAt('/no-access');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    const where = screen.getByTestId('location');
    expect(where).toHaveTextContent(/^\/sign-in$/);
    // The click goes through the seam, in memory; the history entry carries nothing.
    expect(noteSignInClick).toHaveBeenCalledTimes(1);
    expect(where.getAttribute('data-state')).toBe('null');
    expect(assign).not.toHaveBeenCalled();
  });

  it('redirects to / in Clerk mode', () => {
    renderAt('/no-access', { mode: 'clerk' });
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/);
    expect(screen.queryByRole('heading', { name: 'Your account has no role in this console.' })).not.toBeInTheDocument();
  });
});
