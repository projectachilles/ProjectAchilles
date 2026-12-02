import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setAuthImplementation } from '@/lib/auth';
import { clerkAuth } from '@/lib/auth/clerk';
import type { SignInSettings } from '@/services/api/authSettings';

const getSettings = vi.fn();
vi.mock('@/services/api/authSettings', () => ({
  authSettingsApi: { get: (...a: unknown[]) => getSettings(...a) },
}));

const { SignInTab } = await import('../SignInTab');

function settings(over: Partial<SignInSettings> = {}): SignInSettings {
  return {
    providerName: 'Contoso',
    issuer: 'https://login.example.org/tenant-1/v2.0',
    clientId: '6f1c0d2e-aaaa-bbbb-cccc-123456789012',
    tokenAuthMethod: 'basic',
    redirectUri: 'https://console.example.org/api/auth/oidc/callback',
    scopes: 'openid profile email offline_access',
    roleClaim: 'groups',
    roleMap: { admin: ['Achilles.Admin', 'Sec-Leads'], operator: ['Achilles.Operator'], analyst: [], explorer: [] },
    sessionIdleMinutes: 120,
    sessionMaxHours: 12,
    logout: 'local',
    privateCa: false,
    organizationId: null,
    revalidateMinutes: 60,
    refreshTokens: { users: 5, withToken: 4 },
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  getSettings.mockReset();
  setAuthImplementation({ ...clerkAuth, config: { mode: 'oidc', providerName: 'Contoso' } });
});
afterEach(() => setAuthImplementation(clerkAuth));

describe('SignInTab', () => {
  it('shows every value and the read-only notice', async () => {
    getSettings.mockResolvedValue(settings());
    render(<SignInTab />);
    expect(await screen.findByText('https://login.example.org/tenant-1/v2.0')).toBeInTheDocument();
    expect(screen.getByText('read-only · changed on the server')).toBeInTheDocument();
    expect(screen.getByText('Contoso')).toBeInTheDocument();
    expect(screen.getByText('6f1c0d2e-aaaa-bbbb-cccc-123456789012')).toBeInTheDocument();
    expect(screen.getByText('https://console.example.org/api/auth/oidc/callback')).toBeInTheDocument();
    expect(screen.getByText('groups')).toBeInTheDocument();
    expect(screen.getByText('openid profile email offline_access')).toBeInTheDocument();
    expect(screen.getByText('12 h at most · 2 h idle')).toBeInTheDocument();
    expect(screen.getByText('ends the console session only')).toBeInTheDocument();
    expect(screen.getByText('no')).toBeInTheDocument();
    expect(screen.getByText('(none)')).toBeInTheDocument();
    expect(screen.getByText(
      'These settings decide who can become an administrator, so they can only be changed on the server that runs the console, not from this page.',
    )).toBeInTheDocument();
  });

  it('says on the client id row how the secret is sent', async () => {
    getSettings.mockResolvedValue(settings());
    const { unmount } = render(<SignInTab />);
    expect(await screen.findByText('· secret sent in the header')).toBeInTheDocument();
    expect(screen.getByText('6f1c0d2e-aaaa-bbbb-cccc-123456789012').closest('dd')).toHaveTextContent(
      '6f1c0d2e-aaaa-bbbb-cccc-123456789012 · secret sent in the header',
    );
    unmount();
    getSettings.mockResolvedValue(settings({ tokenAuthMethod: 'post' }));
    render(<SignInTab />);
    expect(await screen.findByText('· secret sent in the request body')).toBeInTheDocument();
  });

  it('says nothing of the secret when the server does not report the method', async () => {
    const old: Partial<SignInSettings> = settings();
    delete old.tokenAuthMethod;
    getSettings.mockResolvedValue(old);
    render(<SignInTab />);
    await screen.findByText('6f1c0d2e-aaaa-bbbb-cccc-123456789012');
    expect(screen.queryByText(/secret sent/)).not.toBeInTheDocument();
  });

  it('lists each role with its provider values, in order, and (none) for an empty one', async () => {
    getSettings.mockResolvedValue(settings());
    render(<SignInTab />);
    await screen.findByTestId('role-map');
    const roles = screen.getByTestId('role-map');
    const items = within(roles).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual([
      'Administrator = Achilles.Admin, Sec-Leads',
      'Operator = Achilles.Operator',
      'Analyst = (none)',
      'Explorer = (none)',
    ]);
  });

  it('reads (none) for a role missing from the map, an empty organization and empty scopes', async () => {
    const roleMap = { admin: ['Achilles.Admin'] } as unknown as SignInSettings['roleMap'];
    getSettings.mockResolvedValue(settings({ roleMap, organizationId: '', scopes: '' }));
    render(<SignInTab />);
    const roles = await screen.findByTestId('role-map');
    expect(within(roles).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Administrator = Achilles.Admin',
      'Operator = (none)',
      'Analyst = (none)',
      'Explorer = (none)',
    ]);
    // The organization and the scopes, besides the two roles' lines.
    const dl = roles.closest('dl');
    if (!dl) throw new Error('no list');
    const value = (label: string) => within(dl).getByText(label).nextElementSibling?.textContent;
    expect(value('organization')).toBe('(none)');
    expect(value('scopes')).toBe('(none)');
  });

  it('names a provider without a name generically', async () => {
    getSettings.mockResolvedValue(settings({ providerName: '', logout: 'provider' }));
    render(<SignInTab />);
    expect(await screen.findByText('also signs out of your identity provider')).toBeInTheDocument();
    expect(screen.getByText('your identity provider')).toBeInTheDocument();
  });

  it('formats the idle time in minutes when it is not a whole number of hours', async () => {
    getSettings.mockResolvedValue(settings({ sessionIdleMinutes: 90, sessionMaxHours: 8 }));
    render(<SignInTab />);
    expect(await screen.findByText('8 h at most · 90 min idle')).toBeInTheDocument();
  });

  it('says how often users are re-checked and how many have a refresh token, right after the sessions row', async () => {
    getSettings.mockResolvedValue(settings());
    render(<SignInTab />);
    const row = await screen.findByText('every 60 min · 4 of 5 users have a refresh token');
    expect(row.previousElementSibling?.textContent).toBe('re-check');
    const labels = [...document.querySelectorAll('dt')].map((dt) => dt.textContent);
    expect(labels.indexOf('re-check')).toBe(labels.indexOf('sessions') + 1);
  });

  it('says users are checked only when they sign in when no refresh token was issued', async () => {
    getSettings.mockResolvedValue(settings({ revalidateMinutes: 30, refreshTokens: { users: 3, withToken: 0 } }));
    render(<SignInTab />);
    expect(await screen.findByText(
      'every 30 min · no refresh token issued, so users are checked only when they sign in',
    )).toBeInTheDocument();
  });

  it('says one user in the singular', async () => {
    getSettings.mockResolvedValue(settings({ refreshTokens: { users: 1, withToken: 1 } }));
    render(<SignInTab />);
    expect(await screen.findByText('every 60 min · 1 of 1 user has a refresh token')).toBeInTheDocument();
  });

  it('keeps the plural for one token among several users', async () => {
    getSettings.mockResolvedValue(settings({ refreshTokens: { users: 2, withToken: 1 } }));
    render(<SignInTab />);
    expect(await screen.findByText('every 60 min · 1 of 2 users have a refresh token')).toBeInTheDocument();
  });

  it('says nobody has signed in yet on a new install', async () => {
    getSettings.mockResolvedValue(settings({ revalidateMinutes: 45, refreshTokens: { users: 0, withToken: 0 } }));
    render(<SignInTab />);
    expect(await screen.findByText('every 45 min · no active users')).toBeInTheDocument();
    expect(screen.queryByText(/no refresh token issued/)).not.toBeInTheDocument();
  });

  it('leaves the re-check row out when an older server does not send it', async () => {
    const old = settings() as Partial<SignInSettings>;
    delete old.revalidateMinutes;
    delete old.refreshTokens;
    getSettings.mockResolvedValue(old);
    render(<SignInTab />);
    expect(await screen.findByText('12 h at most · 2 h idle')).toBeInTheDocument();
    expect(screen.queryByText('re-check')).not.toBeInTheDocument();
    expect(screen.queryByText(/^every /)).not.toBeInTheDocument();
  });

  it('names the provider when sign-out also signs out there', async () => {
    getSettings.mockResolvedValue(settings({ logout: 'provider' }));
    render(<SignInTab />);
    expect(await screen.findByText('also signs out of Contoso')).toBeInTheDocument();
  });

  it('shows the private CA and the organization when set', async () => {
    getSettings.mockResolvedValue(settings({ privateCa: true, organizationId: 'org_42' }));
    render(<SignInTab />);
    expect(await screen.findByText('yes')).toBeInTheDocument();
    expect(screen.getByText('org_42')).toBeInTheDocument();
  });

  it('renders values as plain text: no link, no HTML, one refresh button only', async () => {
    getSettings.mockResolvedValue(settings({ issuer: 'https://x.example.org/<b>bold</b>' }));
    const { container } = render(<SignInTab />);
    expect(await screen.findByText('https://x.example.org/<b>bold</b>')).toBeInTheDocument();
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName(/refresh/i);
  });

  it('shows the error text and a retry when the load fails', async () => {
    getSettings.mockRejectedValueOnce(new Error('Not allowed'));
    render(<SignInTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed');
    expect(screen.queryByText('Contoso')).not.toBeInTheDocument();
    getSettings.mockResolvedValueOnce(settings());
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Contoso')).toBeInTheDocument();
    expect(screen.queryByText('Not allowed')).not.toBeInTheDocument();
  });

  it('refresh reloads and is disabled while loading', async () => {
    getSettings.mockResolvedValueOnce(settings());
    render(<SignInTab />);
    await screen.findByText('Contoso');
    const d = deferred<SignInSettings>();
    getSettings.mockReturnValueOnce(d.promise);
    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(getSettings).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /refresh/i })).toBeDisabled();
    await act(async () => d.resolve(settings({ roleClaim: 'wids' })));
    expect(await screen.findByText('wids')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /refresh/i })).toBeEnabled();
  });

  it('ignores an older answer that arrives after a newer one', async () => {
    const first = deferred<SignInSettings>();
    const second = deferred<SignInSettings>();
    getSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<StrictMode><SignInTab /></StrictMode>);
    expect(getSettings).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve(settings({ roleClaim: 'new-claim' })));
    await act(async () => first.resolve(settings({ roleClaim: 'old-claim' })));
    expect(await screen.findByText('new-claim')).toBeInTheDocument();
    expect(screen.queryByText('old-claim')).not.toBeInTheDocument();
  });
});
