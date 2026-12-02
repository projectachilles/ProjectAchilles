import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const auth = vi.hoisted(() => ({
  getToken: vi.fn().mockResolvedValue('clerk-session-token'),
}));

vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => auth,
}));

import { setAuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import CliAuthPage from '../CliAuthPage';

const fetchMock = vi.fn();

beforeEach(() => {
  auth.getToken.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState({}, '', '/cli-auth');
});

afterEach(() => setAuthImplementation(clerkAuth));

describe('CliAuthPage', () => {
  it('says the CLI is not available in OIDC mode, with no form', () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    render(<CliAuthPage />);
    expect(screen.getByText('The CLI is not available with this sign-in mode yet.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Device Code')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Authorize CLI' })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the form in Clerk mode', () => {
    render(<CliAuthPage />);
    expect(screen.getByLabelText('Device Code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Authorize CLI' })).toBeInTheDocument();
    expect(screen.queryByText('The CLI is not available with this sign-in mode yet.')).not.toBeInTheDocument();
  });

  it('states how long a CLI sign-in lasts and that the account is re-checked', () => {
    render(<CliAuthPage />);
    expect(screen.getByText(/The CLI stays signed in for 7 days\. Your account is checked again about every hour while you use it\./)).toBeInTheDocument();
    expect(screen.queryByText(/The session expires in 7 days/)).not.toBeInTheDocument();
  });

  it('ignores a device code supplied by an untrusted verification link', () => {
    window.history.replaceState({}, '', '/cli-auth?code=EVIL-2345');

    render(<CliAuthPage />);

    expect(screen.getByLabelText('Device Code')).toHaveValue('');
    expect(auth.getToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('verifies a code only after the user enters and approves it', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });
    const user = userEvent.setup();
    render(<CliAuthPage />);

    await user.type(screen.getByLabelText('Device Code'), 'abcd-2345');
    await user.click(screen.getByRole('button', { name: 'Authorize CLI' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/cli/auth/verify',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ user_code: 'ABCD-2345' }),
      }),
    ));
    expect(auth.getToken).toHaveBeenCalledOnce();
    expect(await screen.findByRole('heading', { name: 'CLI Authorized' })).toBeInTheDocument();
  });
});
