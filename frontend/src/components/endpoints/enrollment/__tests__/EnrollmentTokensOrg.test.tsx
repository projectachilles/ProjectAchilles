import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  listTokens: vi.fn(),
  createToken: vi.fn(),
  revokeToken: vi.fn(),
  getConfig: vi.fn(),
  getInstallReadiness: vi.fn(),
  listVersions: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/services/api/agent', () => ({ agentApi: api }));

import EnrollmentSection from '../EnrollmentSection';

describe('EnrollmentSection and the organization', () => {
  beforeEach(() => {
    api.listTokens.mockReset();
    api.createToken.mockReset();
    api.createToken.mockResolvedValue({ id: 'tok-1', token: 'acht_test0123' });
    api.getConfig.mockResolvedValue({ server_url: 'https://achilles.example.com' });
    api.getInstallReadiness.mockRejectedValue(new Error('not available'));
  });

  it('shows an error, not an empty list, when the tokens cannot be loaded', async () => {
    api.listTokens.mockRejectedValue(new Error('403'));
    render(<EnrollmentSection />);
    expect(await screen.findByText('Could not load the enrollment tokens. 403')).toBeTruthy();
    expect(screen.queryByText(/no tokens found/i)).toBeNull();
  });

  it('shows an error when generating a token fails', async () => {
    api.listTokens.mockResolvedValue([]);
    api.createToken.mockRejectedValue(new Error('403'));
    render(<EnrollmentSection />);
    await screen.findByText(/no tokens found/i);
    await userEvent.click(screen.getByRole('button', { name: /generate token/i }));
    expect(await screen.findByText('Could not create the enrollment token. 403')).toBeTruthy();
  });

  it('sends no org_id when none is given: lists and creates in the caller organization', async () => {
    api.listTokens.mockResolvedValue([]);
    render(<EnrollmentSection />);
    await screen.findByText(/no tokens found/i);
    expect(api.listTokens).toHaveBeenCalledWith(undefined);
    await userEvent.click(screen.getByRole('button', { name: /generate token/i }));
    await screen.findByRole('tablist', { name: 'Platform' });
    expect(api.createToken.mock.calls[0][0]).not.toHaveProperty('org_id');
  });
});
