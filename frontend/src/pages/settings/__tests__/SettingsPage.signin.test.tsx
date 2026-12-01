import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setAuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

let canManageUsers = true;
let canReadPlatform = true;
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ consoleIdentity: true }) }));
vi.mock('@/hooks/useAppRole', () => ({
  useHasPermission: (...p: string[]) => {
    if (p[0] === 'settings:users:manage') return canManageUsers;
    if (p[0] === 'settings:platform:read') return canReadPlatform;
    return false;
  },
}));
vi.mock('../components/IntegrationsTab', () => ({ IntegrationsTab: () => <div>integrations-body</div> }));
const getSignInSettings = vi.hoisted(() => vi.fn());
vi.mock('@/services/api/authSettings', () => ({ authSettingsApi: { get: getSignInSettings } }));
vi.mock('@/components/layout/PageHeader', () => ({ PageHeader: () => <div /> }));

import SettingsPage from '../SettingsPage';

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><SettingsPage /></MemoryRouter>);

beforeEach(() => {
  canManageUsers = true;
  canReadPlatform = true;
  getSignInSettings.mockReset();
  getSignInSettings.mockReturnValue(new Promise(() => {}));
});
afterEach(() => setAuthImplementation(clerkAuth));

describe('SettingsPage Sign-in tab', () => {
  it('shows the tab in OIDC mode for a user who can manage users', () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    renderAt('/settings?tab=signin');
    expect(screen.getByRole('button', { name: 'Sign-in' })).toBeInTheDocument();
    expect(screen.getByText('read-only · changed on the server')).toBeInTheDocument();
    expect(getSignInSettings).toHaveBeenCalledTimes(1);
  });

  it('hides the tab in Clerk mode and falls back for ?tab=signin', () => {
    renderAt('/settings?tab=signin');
    expect(screen.queryByRole('button', { name: 'Sign-in' })).not.toBeInTheDocument();
    expect(screen.queryByText('read-only · changed on the server')).not.toBeInTheDocument();
    expect(screen.getByText('integrations-body')).toBeInTheDocument();
    expect(getSignInSettings).not.toHaveBeenCalled();
  });

  it('hides the tab in OIDC mode without the permission', () => {
    canManageUsers = false;
    canReadPlatform = false;
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    renderAt('/settings?tab=signin');
    expect(screen.queryByRole('button', { name: 'Sign-in' })).not.toBeInTheDocument();
    expect(screen.getByText('integrations-body')).toBeInTheDocument();
  });

  it('hides the tab in OIDC mode for a user who can read platform settings but not manage users', () => {
    canManageUsers = false;
    canReadPlatform = true;
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    renderAt('/settings?tab=signin');
    expect(screen.queryByRole('button', { name: 'Sign-in' })).not.toBeInTheDocument();
    expect(getSignInSettings).not.toHaveBeenCalled();
  });
});
