import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setAuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

let canReadPlatform = true;
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ consoleIdentity: true }) }));
vi.mock('@/hooks/useAppRole', () => ({
  useHasPermission: (...p: string[]) => (p[0] === 'settings:platform:read' ? canReadPlatform : false),
}));
vi.mock('../components/IntegrationsTab', () => ({ IntegrationsTab: () => <div>integrations-body</div> }));
vi.mock('../components/SignInTab', () => ({ SignInTab: () => <div>signin-body</div> }));
vi.mock('@/components/layout/PageHeader', () => ({ PageHeader: () => <div /> }));

import SettingsPage from '../SettingsPage';

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><SettingsPage /></MemoryRouter>);

beforeEach(() => { canReadPlatform = true; });
afterEach(() => setAuthImplementation(clerkAuth));

describe('SettingsPage Sign-in tab', () => {
  it('shows the tab in OIDC mode for a user who can read platform settings', () => {
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    renderAt('/settings?tab=signin');
    expect(screen.getByRole('button', { name: 'Sign-in' })).toBeInTheDocument();
    expect(screen.getByText('signin-body')).toBeInTheDocument();
  });

  it('hides the tab in Clerk mode and falls back for ?tab=signin', () => {
    renderAt('/settings?tab=signin');
    expect(screen.queryByRole('button', { name: 'Sign-in' })).not.toBeInTheDocument();
    expect(screen.queryByText('signin-body')).not.toBeInTheDocument();
    expect(screen.getByText('integrations-body')).toBeInTheDocument();
  });

  it('hides the tab in OIDC mode without the permission', () => {
    canReadPlatform = false;
    setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
    renderAt('/settings?tab=signin');
    expect(screen.queryByRole('button', { name: 'Sign-in' })).not.toBeInTheDocument();
    expect(screen.getByText('integrations-body')).toBeInTheDocument();
  });
});
