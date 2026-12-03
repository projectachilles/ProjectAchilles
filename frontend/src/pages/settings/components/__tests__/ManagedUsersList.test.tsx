import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setAuthImplementation, type AuthConfigInfo } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { clientErrorSentence } from '@/hooks/useAuthenticatedApi';
import type { UserInfo } from '@/services/api/users';

const listUsers = vi.fn();
const signOutEverywhere = vi.fn();
vi.mock('@/services/api/users', () => ({
  usersApi: {
    listUsers: (...a: unknown[]) => listUsers(...a),
    listInvitations: vi.fn(),
    signOutEverywhere: (...a: unknown[]) => signOutEverywhere(...a),
  },
}));

const { ManagedUsersList } = await import('../ManagedUsersList');

function user(over: Partial<UserInfo>): UserInfo {
  return {
    id: 'ou_1', firstName: 'Ana Reyes', lastName: null, email: 'ana@example.org',
    imageUrl: '', role: 'admin', lastActiveAt: null, createdAt: 0, active: true, ...over,
  };
}

// The table row that contains the given name.
function row(name: string): HTMLElement {
  const tr = screen.getByText(name).closest('tr');
  if (!tr) throw new Error(`no row for ${name}`);
  return tr;
}

const signOutSeam = vi.fn(async () => {});

function setup(config: AuthConfigInfo = { mode: 'oidc', providerName: 'Contoso' }, currentId: string | null = null) {
  setAuthImplementation({
    ...clerkAuth,
    config,
    useSignOut: () => signOutSeam,
    useCurrentUser: () => ({
      isLoaded: true,
      user: currentId ? { id: currentId, name: 'Me', email: 'me@example.org' } : null,
      role: 'admin',
      sessionKind: 'user',
      reload: async () => {},
    }),
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => { listUsers.mockReset(); signOutEverywhere.mockReset(); signOutSeam.mockClear(); });
afterEach(() => setAuthImplementation(clerkAuth));

describe('ManagedUsersList', () => {
  it('lists users read-only and says where they are managed', async () => {
    setup();
    listUsers.mockResolvedValue([
      user({ lastActiveAt: Date.now() - 120_000 }),
      user({ id: 'ou_2', firstName: 'Luis Mora', email: 'luis@example.org', role: 'analyst', active: false }),
    ]);
    const { container } = render(<ManagedUsersList />);
    expect(await screen.findByText('Ana Reyes')).toBeInTheDocument();
    expect(screen.getByText(
      'Users are managed in Contoso. To add someone or change a role, change it there; it applies the next time they sign in.',
    )).toBeInTheDocument();
    expect(within(row('Ana Reyes')).getByText('Administrator')).toBeInTheDocument();
    expect(within(row('Ana Reyes')).getByText('2m ago')).toBeInTheDocument();
    expect(within(row('Ana Reyes')).getByText('Active')).toBeInTheDocument();
    expect(within(row('Luis Mora')).getByText('Inactive')).toBeInTheDocument();
    expect(within(row('Luis Mora')).getByText('Never')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /invite|remove/i })).not.toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(listUsers).toHaveBeenCalledTimes(1);
  });

  it('falls back to a generic provider name, also for an empty one', async () => {
    setup({ mode: 'oidc' });
    listUsers.mockResolvedValue([]);
    const first = render(<ManagedUsersList />);
    expect(await screen.findByText(/Users are managed in your identity provider\./)).toBeInTheDocument();
    first.unmount();
    setup({ mode: 'oidc', providerName: '' });
    render(<ManagedUsersList />);
    expect(await screen.findByText(/Users are managed in your identity provider\./)).toBeInTheDocument();
  });

  it('shows the email in the name cell when there is no name, and a dash when there is neither', async () => {
    setup();
    listUsers.mockResolvedValue([
      user({ id: 'ou_2', firstName: null, lastName: null, email: 'noname@example.org' }),
      user({ id: 'ou_3', firstName: null, lastName: null, email: '' }),
    ]);
    render(<ManagedUsersList />);
    await screen.findByText('—');
    const rows = screen.getAllByRole('row').slice(1);
    expect(within(rows[0]).getAllByRole('cell')[0]).toHaveTextContent(/^noname@example\.org$/);
    expect(within(rows[1]).getAllByRole('cell')[0]).toHaveTextContent(/^—$/);
  });

  it('names its columns for screen readers', async () => {
    setup();
    listUsers.mockResolvedValue([user({})]);
    render(<ManagedUsersList />);
    await screen.findByText('Ana Reyes');
    const headers = screen.getAllByRole('columnheader');
    expect(headers.map((h) => h.textContent)).toEqual(['Name', 'Email', 'Role', 'Last sign-in', 'Status', 'Actions']);
    for (const h of headers) expect(h).toHaveAttribute('scope', 'col');
  });

  it('shows "No role" for a user without one and Active when the field is missing', async () => {
    setup();
    const u = user({ role: null });
    delete u.active;
    listUsers.mockResolvedValue([u]);
    render(<ManagedUsersList />);
    await screen.findByText('Ana Reyes');
    expect(within(row('Ana Reyes')).getByText('No role')).toBeInTheDocument();
    expect(within(row('Ana Reyes')).getByText('Active')).toBeInTheDocument();
  });

  it('says so when no one has signed in', async () => {
    setup();
    listUsers.mockResolvedValue([]);
    render(<ManagedUsersList />);
    expect(await screen.findByText('No one has signed in yet.')).toBeInTheDocument();
  });

  it('marks the signed-in user', async () => {
    setup(undefined, 'ou_2');
    listUsers.mockResolvedValue([user({}), user({ id: 'ou_2', firstName: 'Luis Mora' })]);
    render(<ManagedUsersList />);
    await screen.findByText('Luis Mora');
    expect(within(row('Luis Mora')).getByText('(you)')).toBeInTheDocument();
    expect(within(row('Ana Reyes')).queryByText('(you)')).not.toBeInTheDocument();
  });

  it('shows the error text and a retry when the list cannot be loaded', async () => {
    setup();
    listUsers.mockRejectedValueOnce(new Error('Directory unavailable'));
    render(<ManagedUsersList />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Directory unavailable');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    listUsers.mockResolvedValueOnce([user({})]);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Ana Reyes')).toBeInTheDocument();
    expect(screen.queryByText('Directory unavailable')).not.toBeInTheDocument();
  });

  it('shows the error in place of the list after a failed reload', async () => {
    setup();
    listUsers.mockResolvedValueOnce([user({})]);
    render(<ManagedUsersList />);
    await screen.findByText('Ana Reyes');
    listUsers.mockRejectedValueOnce(new Error('Directory unavailable'));
    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(await screen.findByText('Directory unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Ana Reyes')).not.toBeInTheDocument();
  });

  it('refresh reloads the list and is disabled while loading', async () => {
    setup();
    listUsers.mockResolvedValueOnce([user({})]);
    render(<ManagedUsersList />);
    await screen.findByText('Ana Reyes');
    const d = deferred<UserInfo[]>();
    listUsers.mockReturnValueOnce(d.promise);
    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(listUsers).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /refresh/i })).toBeDisabled();
    await act(async () => d.resolve([user({ firstName: 'Ana B' })]));
    expect(await screen.findByText('Ana B')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /refresh/i })).toBeEnabled();
  });

  it('ignores an older answer that arrives after a newer one', async () => {
    setup();
    const first = deferred<UserInfo[]>();
    const second = deferred<UserInfo[]>();
    listUsers.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    // Strict mode runs the load effect twice, which puts two requests in flight.
    render(<StrictMode><ManagedUsersList /></StrictMode>);
    expect(listUsers).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve([user({ firstName: 'New Name' })]));
    await act(async () => first.resolve([user({ firstName: 'Old Name' })]));
    expect(await screen.findByText('New Name')).toBeInTheDocument();
    expect(screen.queryByText('Old Name')).not.toBeInTheDocument();
  });

  describe('Sign out everywhere', () => {
    const dialogText = 'This ends their console sessions and their CLI sign-ins now.';

    async function open(name = 'Ana Reyes', label = 'Sign Ana Reyes out everywhere') {
      await screen.findByText(name);
      const btn = within(row(name)).getByRole('button', { name: label });
      await userEvent.click(btn);
      return btn;
    }

    it('each row has a "Sign out everywhere" button', async () => {
      setup();
      listUsers.mockResolvedValue([user({}), user({ id: 'ou_b', firstName: 'Luis Mora', active: false })]);
      render(<ManagedUsersList />);
      await screen.findByText('Ana Reyes');
      expect(within(row('Ana Reyes')).getByRole('button', { name: 'Sign Ana Reyes out everywhere' })).toBeInTheDocument();
      expect(within(row('Luis Mora')).getByRole('button', { name: 'Sign Luis Mora out everywhere' })).toBeInTheDocument();
    });

    it('asks before acting', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      render(<ManagedUsersList />);
      const btn = await open();
      const dlg = screen.getByRole('dialog', { name: 'Sign Ana Reyes out everywhere?' });
      expect(dlg).toHaveTextContent(dialogText);
      const paras = within(dlg).getAllByText(/\S/, { selector: 'p' }).map((p) => p.textContent);
      expect(paras).toEqual([
        dialogText,
        'It does not remove their access: a console tab they have open signs in again by itself unless their access is removed in Contoso.',
        'API keys they created keep working; review them in Settings › API keys.',
      ]);
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(signOutEverywhere).not.toHaveBeenCalled();
      expect(screen.queryByText('Sign Ana Reyes out everywhere?')).not.toBeInTheDocument();
      expect(btn).toHaveFocus();
    });

    it('signs the user out and says what happened', async () => {
      setup();
      listUsers.mockResolvedValue([user({}), user({ id: 'ou_b', firstName: 'Luis Mora' })]);
      signOutEverywhere.mockResolvedValue({ sessions: 2 });
      render(<ManagedUsersList />);
      await open('Luis Mora', 'Sign Luis Mora out everywhere');
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(signOutEverywhere).toHaveBeenCalledTimes(1);
      expect(signOutEverywhere).toHaveBeenCalledWith('ou_b');
      const status = await within(row('Luis Mora')).findByRole('status');
      expect(status).toHaveTextContent('Signed out everywhere.');
      expect(within(row('Luis Mora')).getByRole('button', { name: 'Sign Luis Mora out everywhere' })).toBeEnabled();
      expect(within(row('Ana Reyes')).getByRole('button', { name: /everywhere/ })).toBeInTheDocument();
      expect(screen.queryByText('Sign Luis Mora out everywhere?')).not.toBeInTheDocument();
      expect(listUsers).toHaveBeenCalledTimes(1);
    });

    it("shows the server's refusal", async () => {
      setup();
      listUsers.mockResolvedValue([user({ id: 'ou_b' })]);
      signOutEverywhere.mockRejectedValue({ response: { data: { error: 'User not found' } } });
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(await within(row('Ana Reyes')).findByRole('status')).toHaveTextContent('User not found');
      expect(screen.queryByText('Sign Ana Reyes out everywhere?')).not.toBeInTheDocument();
      expect(within(row('Ana Reyes')).getByRole('button', { name: 'Sign Ana Reyes out everywhere' })).toBeEnabled();
    });

    it('the button is disabled while a request is in flight', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      const d = deferred<{ sessions: number }>();
      signOutEverywhere.mockReturnValue(d.promise);
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(within(row('Ana Reyes')).getByRole('button', { name: 'Sign Ana Reyes out everywhere' })).toHaveAttribute('aria-disabled', 'true');
      expect(within(row('Ana Reyes')).getByRole('button', { name: 'Sign Ana Reyes out everywhere' })).toHaveClass('opacity-50');
      await userEvent.click(within(row('Ana Reyes')).getByRole('button', { name: 'Sign Ana Reyes out everywhere' }));
      expect(signOutEverywhere).toHaveBeenCalledTimes(1);
      await act(async () => d.resolve({ sessions: 1 }));
      expect(await within(row('Ana Reyes')).findByRole('status')).toHaveTextContent('Signed out everywhere.');
    });

    it("the administrator's own row has the button too, and a success ends on the signed-out page", async () => {
      setup(undefined, 'ou_1');
      listUsers.mockResolvedValue([user({})]);
      signOutEverywhere.mockResolvedValue({ sessions: 1 });
      render(<ManagedUsersList />);
      await open();
      const dlg = screen.getByRole('dialog', { name: 'Sign Ana Reyes out everywhere?' });
      const paras = within(dlg).getAllByText(/\S/, { selector: 'p' }).map((p) => p.textContent);
      expect(paras).toEqual([
        dialogText,
        'API keys they created keep working; review them in Settings › API keys.',
        'You will be signed out here as well.',
      ]);
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(signOutEverywhere).toHaveBeenCalledTimes(1);
      expect(signOutEverywhere).toHaveBeenCalledWith('ou_1');
      await vi.waitFor(() => expect(signOutSeam).toHaveBeenCalledTimes(1));
      expect(within(row('Ana Reyes')).queryByText('Signed out everywhere.')).not.toBeInTheDocument();
      expect(listUsers).toHaveBeenCalledTimes(1);
      expect(signOutEverywhere).toHaveBeenCalledTimes(1);
      expect(within(row('Ana Reyes')).getByRole('status')).not.toHaveFocus();
    });

    it('says so when the seam could not confirm the own sign-out', async () => {
      setup(undefined, 'ou_1');
      listUsers.mockResolvedValue([user({})]);
      signOutEverywhere.mockResolvedValue({ sessions: 1 });
      signOutSeam.mockRejectedValueOnce(new Error('Sign-out could not be confirmed. Your session may still be open. Try again.'));
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      const status = await within(row('Ana Reyes')).findByText(/Sign-out could not be confirmed/);
      expect(status).toHaveFocus();
    });

    it('names the identity provider generically when none is configured', async () => {
      setup({ mode: 'oidc' });
      listUsers.mockResolvedValue([user({})]);
      render(<ManagedUsersList />);
      await open();
      expect(screen.getByRole('dialog')).toHaveTextContent(
        'unless their access is removed in your identity provider.',
      );
    });

    it("a refusal on the administrator's own row behaves as for any row", async () => {
      setup(undefined, 'ou_1');
      listUsers.mockResolvedValue([user({})]);
      signOutEverywhere.mockRejectedValue({ response: { data: { error: 'User not found' } } });
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(await within(row('Ana Reyes')).findByText('User not found')).toBeInTheDocument();
      expect(signOutSeam).not.toHaveBeenCalled();
    });

    it("a CSRF refusal that survives the retry shows the client's own sentence", async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      const config = { headers: {} } as InternalAxiosRequestConfig;
      const err = new AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST', config, {}, {
        status: 403, statusText: 'Forbidden', headers: {}, config,
        data: { success: false, error: 'Invalid CSRF token', code: 'csrf_token' },
      });
      const sentence = clientErrorSentence(err);
      expect(sentence).toBeTruthy();
      signOutEverywhere.mockRejectedValue(err);
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(await within(row('Ana Reyes')).findByText(sentence!)).toBeInTheDocument();
    });

    it('focus stays on another dialog when an earlier request settles', async () => {
      setup();
      listUsers.mockResolvedValue([user({}), user({ id: 'ou_b', firstName: 'Luis Mora' })]);
      const a = deferred<{ sessions: number }>();
      signOutEverywhere.mockReturnValueOnce(a.promise);
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      await open('Luis Mora', 'Sign Luis Mora out everywhere');
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
      await act(async () => a.resolve({ sessions: 1 }));
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    });

    it('the dialog is announced by its title', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      render(<ManagedUsersList />);
      await open();
      const dlg = screen.getByRole('dialog', { name: 'Sign Ana Reyes out everywhere?' });
      expect(dlg).toHaveAttribute('aria-modal', 'true');
    });

    it('focus starts on Cancel', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      render(<ManagedUsersList />);
      await open();
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    });

    it('Escape closes it without calling the API', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      render(<ManagedUsersList />);
      const btn = await open();
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(signOutEverywhere).not.toHaveBeenCalled();
      expect(btn).toHaveFocus();
    });

    it('after a success focus is on the result line', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      signOutEverywhere.mockResolvedValue({ sessions: 1 });
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      const status = await within(row('Ana Reyes')).findByRole('status');
      expect(status).toHaveTextContent('Signed out everywhere.');
      expect(status).toHaveFocus();
    });

    it('after a refusal focus is back on the button', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      signOutEverywhere.mockRejectedValue({ response: { data: { error: 'User not found' } } });
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      await within(row('Ana Reyes')).findByText('User not found');
      expect(within(row('Ana Reyes')).getByRole('button', { name: 'Sign Ana Reyes out everywhere' })).toHaveFocus();
    });

    it('focus does not fall to the page while the request runs', async () => {
      setup();
      listUsers.mockResolvedValue([user({})]);
      const d = deferred<{ sessions: number }>();
      signOutEverywhere.mockReturnValue(d.promise);
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(document.activeElement).toBe(within(row('Ana Reyes')).getByRole('button', { name: 'Sign Ana Reyes out everywhere' }));
      await act(async () => d.resolve({ sessions: 1 }));
    });

    it('keeps one request per user with two in flight', async () => {
      setup();
      listUsers.mockResolvedValue([user({}), user({ id: 'ou_b', firstName: 'Luis Mora' })]);
      const a = deferred<{ sessions: number }>();
      const b = deferred<{ sessions: number }>();
      signOutEverywhere.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
      render(<ManagedUsersList />);
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      await open('Luis Mora', 'Sign Luis Mora out everywhere');
      await userEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      expect(signOutEverywhere).toHaveBeenCalledTimes(2);
      await act(async () => a.resolve({ sessions: 1 }));
      const luis = within(row('Luis Mora')).getByRole('button', { name: 'Sign Luis Mora out everywhere' });
      expect(luis).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(luis);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(signOutEverywhere).toHaveBeenCalledTimes(2);
      await act(async () => b.resolve({ sessions: 1 }));
    });
  });
});
