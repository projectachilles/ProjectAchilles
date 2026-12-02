import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setAuthImplementation } from '@/lib/auth';
import type { CurrentUser } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ about: false }) }));
vi.mock('@/hooks/useAnalyticsAuth', () => ({ useAnalyticsAuth: () => ({ configured: true }) }));
vi.mock('@/hooks/useOutdatedAgentCount', () => ({
  useOutdatedAgentCount: () => ({ outdatedCount: 0, loaded: true, registeredVersions: [], fleetByVersion: [] }),
}));
vi.mock('@/hooks/useAppHotkeys', () => ({ useAppHotkeys: () => undefined }));
// A console identity with a colour, so the ribbon is drawn.
vi.mock('@/hooks/useConsoleIdentity', () => ({
  useConsoleIdentity: () => ({
    identity: { code: 'LAB', name: 'Lab', color: 'blue', source: 'saved' },
    active: true,
    setIdentity: () => {},
    refresh: async () => {},
  }),
}));

import { AppShell } from '../AppShell';

function signedIn(sessionKind: CurrentUser['sessionKind']) {
  const current: CurrentUser = {
    isLoaded: true,
    user: { id: 'break-glass', name: 'Break-glass (host)', email: '' },
    role: 'admin',
    sessionKind,
    sessionExpiresAt: '2099-12-02T10:00:00.000Z',
    reload: async () => {},
  };
  setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' }, useCurrentUser: () => current });
}

const shell = () => render(<MemoryRouter><AppShell><div /></AppShell></MemoryRouter>);

afterEach(() => setAuthImplementation(clerkAuth));

describe('AppShell in a break-glass session', () => {
  it('shows the banner directly under the identity ribbon, full width', () => {
    signedIn('break_glass');
    const { container } = shell();
    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent('Break-glass session.');
    const root = container.firstElementChild as HTMLElement;
    const ribbon = root.firstElementChild as HTMLElement;
    expect(ribbon).toHaveAttribute('aria-hidden', 'true');
    expect(ribbon.style.backgroundColor).not.toBe('');
    expect(ribbon.nextElementSibling).toBe(banner);
    // Not inside the main column: it spans the page.
    expect(banner.closest('main')).toBeNull();
  });

  it('shows no banner in a user session', () => {
    signedIn('user');
    shell();
    expect(screen.queryByText('Break-glass session.')).toBeNull();
  });

  it('shows no banner in Clerk mode', () => {
    shell();
    expect(screen.queryByText('Break-glass session.')).toBeNull();
  });
});
