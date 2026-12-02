import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { setAuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

const listUsers = vi.fn();
const listInvitations = vi.fn();
vi.mock('@/services/api/users', () => ({
  usersApi: {
    listUsers: (...a: unknown[]) => listUsers(...a),
    listInvitations: (...a: unknown[]) => listInvitations(...a),
  },
}));

const { UsersTab } = await import('../UsersTab');

beforeEach(() => {
  listUsers.mockReset().mockResolvedValue([]);
  listInvitations.mockReset().mockResolvedValue([]);
});
afterEach(() => setAuthImplementation(clerkAuth));

describe('UsersTab', () => {
  it('in OIDC mode shows the managed list and never asks for invitations', async () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    render(<UsersTab />);
    expect(await screen.findByText(/Users are managed in Contoso\./)).toBeInTheDocument();
    expect(listUsers).toHaveBeenCalledTimes(1);
    expect(listInvitations).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText('Email address')).not.toBeInTheDocument();
  });

  it('in Clerk mode shows the invite form and asks for invitations', async () => {
    render(<UsersTab />);
    expect(await screen.findByPlaceholderText('Email address')).toBeInTheDocument();
    expect(listInvitations).toHaveBeenCalledTimes(1);
  });
});
