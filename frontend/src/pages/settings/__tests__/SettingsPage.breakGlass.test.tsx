import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { setAuthImplementation } from '@/lib/auth';
import type { CurrentUser } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';

// The real permission hook: the page must hide what the session's own
// permissions leave out, and what only a user's session may use.
vi.mock('@/hooks/useCapabilities', () => ({ useCapabilities: () => ({ consoleIdentity: true }) }));
vi.mock('../components/IntegrationsTab', () => ({ IntegrationsTab: () => <div>integrations-body</div> }));
vi.mock('../components/TestsTab', () => ({ TestsTab: () => <div>tests-body</div> }));
vi.mock('../components/AgentTab', () => ({ AgentTab: () => <div>agent-body</div> }));
vi.mock('../components/UsersTab', () => ({ UsersTab: () => <div>users-body</div> }));
vi.mock('../components/ApiKeysTab', () => ({ ApiKeysTab: () => <div>apikeys-body</div> }));
vi.mock('../components/SignInTab', () => ({ SignInTab: () => <div>signin-body</div> }));
vi.mock('../components/GeneralTab', () => ({ GeneralTab: () => <div>general-body</div> }));
vi.mock('@/components/layout/PageHeader', () => ({ PageHeader: () => <div /> }));

import SettingsPage from '../SettingsPage';

const NOT_AVAILABLE = 'Not available in a break-glass session.';

function signedIn(sessionKind: CurrentUser['sessionKind']) {
  const current: CurrentUser = {
    isLoaded: true,
    user: { id: 'break-glass', name: 'Break-glass (host)', email: '' },
    role: 'admin',
    sessionKind,
    reload: async () => {},
  };
  setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' }, useCurrentUser: () => current });
}

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><SettingsPage /></MemoryRouter>);
const tabNames = () => screen.getAllByRole('button').map((b) => b.textContent);

afterEach(() => setAuthImplementation(clerkAuth));

describe('SettingsPage in a break-glass session', () => {
  it('Settings shows no Users, Sign-in or API keys tab in a break-glass session', () => {
    signedIn('break_glass');
    renderAt('/settings');
    // General (the console identity form) is a signed-in user's too.
    expect(tabNames()).toEqual(['Integrations', 'Tests', 'Agent']);
    expect(screen.getByText('integrations-body')).toBeInTheDocument();
    expect(screen.queryByText(NOT_AVAILABLE)).toBeNull();
  });

  it.each(['users', 'apikeys', 'signin', 'general'])('a direct visit to ?tab=%s says it is not available', (tab) => {
    signedIn('break_glass');
    renderAt(`/settings?tab=${tab}`);
    expect(screen.getByText(NOT_AVAILABLE)).toBeInTheDocument();
    expect(screen.queryByText(`${tab}-body`)).toBeNull();
    expect(tabNames()).toEqual(['Integrations', 'Tests', 'Agent']);
  });

  it('another tab can still be opened from there', async () => {
    signedIn('break_glass');
    renderAt('/settings?tab=users');
    await userEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(screen.getByText('agent-body')).toBeInTheDocument();
    expect(screen.queryByText(NOT_AVAILABLE)).toBeNull();
  });

  it('an administrator signed in as a user still has every tab', () => {
    signedIn('user');
    renderAt('/settings?tab=users');
    expect(tabNames()).toEqual(['General', 'Integrations', 'Tests', 'Agent', 'Users', 'API keys', 'Sign-in']);
    expect(screen.getByText('users-body')).toBeInTheDocument();
    expect(screen.queryByText(NOT_AVAILABLE)).toBeNull();
  });
});
