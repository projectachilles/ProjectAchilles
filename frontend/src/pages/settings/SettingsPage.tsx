import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plug, FlaskConical, Bot, Users, KeyRound, FingerprintPattern, LogIn } from 'lucide-react';
import { PageHeader } from '@/components/layout/PageHeader';
import { pillClass } from '@/components/shared/ui/pillStyles';
import { useHasPermission } from '@/hooks/useAppRole';
import { useAuthConfig, useCurrentUser } from '@/lib/auth';
import { useCapabilities } from '@/hooks/useCapabilities';
import { NOT_IN_BREAK_GLASS } from '@/lib/breakGlass';
import { GeneralTab } from './components/GeneralTab';
import { IntegrationsTab } from './components/IntegrationsTab';
import { TestsTab } from './components/TestsTab';
import { AgentTab } from './components/AgentTab';
import { UsersTab } from './components/UsersTab';
import { ApiKeysTab } from './components/ApiKeysTab';
import { SignInTab } from './components/SignInTab';

type SettingsTab = 'general' | 'integrations' | 'tests' | 'agent' | 'users' | 'apikeys' | 'signin';

const ALL_TABS: Array<{ id: SettingsTab; label: string; icon: typeof Plug }> = [
  { id: 'general', label: 'General', icon: FingerprintPattern },
  { id: 'integrations', label: 'Integrations', icon: Plug },
  { id: 'tests', label: 'Tests', icon: FlaskConical },
  { id: 'agent', label: 'Agent', icon: Bot },
  { id: 'users', label: 'Users', icon: Users },
  { id: 'apikeys', label: 'API keys', icon: KeyRound },
  { id: 'signin', label: 'Sign-in', icon: LogIn },
];

// Tabs whose routes only a signed-in user's session may use: a break-glass
// session is refused by them, so it sees none of them.
const USER_SESSION_TABS: ReadonlySet<SettingsTab> = new Set(['general', 'users', 'apikeys', 'signin']);

export default function SettingsPage() {
  const canManageUsers = useHasPermission('settings:users:manage');
  const canEditPlatform = useHasPermission('settings:platform:write');
  const { mode } = useAuthConfig();
  const { consoleIdentity } = useCapabilities();
  const breakGlass = useCurrentUser().sessionKind === 'break_glass';

  const tabs = ALL_TABS.filter((tab) => {
    if (breakGlass && USER_SESSION_TABS.has(tab.id)) return false;
    if (tab.id === 'general') return canEditPlatform && consoleIdentity;
    if (tab.id === 'signin') return mode === 'oidc' && canManageUsers;
    if (tab.id === 'users' || tab.id === 'apikeys') return canManageUsers;
    return true;
  });

  // Permissions can resolve after first render, so keep the choice as "unset"
  // until the user clicks and fall back to the first visible tab.
  // A link can name the tab to open (`/settings?tab=agent`); a tab this user
  // can't see, or an unknown name, falls back like no choice at all.
  const [searchParams] = useSearchParams();
  const [selectedTab, setActiveTab] = useState<SettingsTab | null>(() => {
    const requested = searchParams.get('tab');
    return ALL_TABS.find((t) => t.id === requested)?.id ?? null;
  });
  // A break-glass session sent to one of those tabs (a link, a bookmark) is
  // told why it is not there, rather than shown another tab.
  const refused = breakGlass && selectedTab !== null && USER_SESSION_TABS.has(selectedTab);
  const activeTab: SettingsTab =
    selectedTab && tabs.some((t) => t.id === selectedTab) ? selectedTab : (tabs[0]?.id ?? 'integrations');

  const renderTabContent = () => {
    if (refused) return <p className="text-sm text-muted-foreground">{NOT_IN_BREAK_GLASS}</p>;
    switch (activeTab) {
      case 'general':
        return <GeneralTab />;
      case 'integrations':
        return <IntegrationsTab />;
      case 'tests':
        return <TestsTab />;
      case 'agent':
        return <AgentTab />;
      case 'users':
        return <UsersTab />;
      case 'apikeys':
        return <ApiKeysTab />;
      case 'signin':
        return <SignInTab />;
      default:
        return <IntegrationsTab />;
    }
  };

  return (
    <div>
      <PageHeader title="Settings" description="Platform configuration and integrations" />

      {/* Pill tabs (handoff §6) */}
      <div className="mb-6 flex flex-wrap items-center gap-2">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={pillClass(!refused && activeTab === tab.id)}
          >
            <tab.icon className="h-4 w-4" />
            {tab.label}
          </button>
        ))}
      </div>

      <div className="max-w-5xl">{renderTabContent()}</div>
    </div>
  );
}
