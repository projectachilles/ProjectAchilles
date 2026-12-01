import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setAuthImplementation, type AuthConfigInfo } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import type { UserInfo } from '@/services/api/users';

const listUsers = vi.fn();
vi.mock('@/services/api/users', () => ({
  usersApi: {
    listUsers: (...a: unknown[]) => listUsers(...a),
    listInvitations: vi.fn(),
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

function setup(config: AuthConfigInfo = { mode: 'oidc', providerName: 'Contoso' }, currentId: string | null = null) {
  setAuthImplementation({
    ...clerkAuth,
    config,
    useCurrentUser: () => ({
      isLoaded: true,
      user: currentId ? { id: currentId, name: 'Me', email: 'me@example.org' } : null,
      role: 'admin',
      reload: async () => {},
    }),
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => listUsers.mockReset());
afterEach(() => setAuthImplementation(clerkAuth));

describe('ManagedUsersList', () => {
  it('lists users read-only and says where they are managed', async () => {
    setup();
    listUsers.mockResolvedValue([
      user({ lastActiveAt: Date.now() - 120_000 }),
      user({ id: 'ou_2', firstName: 'Luis Mora', email: 'luis@example.org', role: 'analyst', active: false }),
    ]);
    render(<ManagedUsersList />);
    expect(await screen.findByText('Ana Reyes')).toBeInTheDocument();
    expect(screen.getByText(/Users are managed in Contoso\./)).toBeInTheDocument();
    expect(within(row('Ana Reyes')).getByText('Administrator')).toBeInTheDocument();
    expect(within(row('Ana Reyes')).getByText('2m ago')).toBeInTheDocument();
    expect(within(row('Ana Reyes')).getByText('Active')).toBeInTheDocument();
    expect(within(row('Luis Mora')).getByText('Inactive')).toBeInTheDocument();
    expect(within(row('Luis Mora')).getByText('Never')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /invite|remove/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(listUsers).toHaveBeenCalledTimes(1);
  });

  it('falls back to a generic provider name', async () => {
    setup({ mode: 'oidc' });
    listUsers.mockResolvedValue([]);
    render(<ManagedUsersList />);
    expect(await screen.findByText(/Users are managed in your identity provider\./)).toBeInTheDocument();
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
    expect(await screen.findByText('Directory unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    listUsers.mockResolvedValueOnce([user({})]);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Ana Reyes')).toBeInTheDocument();
    expect(screen.queryByText('Directory unavailable')).not.toBeInTheDocument();
  });

  it('does not show the previous list as current after a failed reload', async () => {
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

  it('sets no state when the answer arrives after unmount', async () => {
    setup();
    const d = deferred<UserInfo[]>();
    listUsers.mockReturnValueOnce(d.promise);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = render(<ManagedUsersList />);
    unmount();
    await act(async () => d.resolve([user({})]));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
