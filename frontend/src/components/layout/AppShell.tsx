import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useSignOut } from '@/lib/auth';
import {
  BarChart3,
  Info,
  Keyboard,
  LayoutDashboard,
  ListChecks,
  Lock,
  LogOut,
  Menu,
  Server,
  Settings,
  Shield,
} from 'lucide-react';
import { CONSOLE_CAPTION, TAGLINE, splitWordmark } from '@/lib/brand';
import { useAnalyticsAuth } from '@/hooks/useAnalyticsAuth';
import { useCanAccessModule, useHasPermission } from '@/hooks/useAppRole';
import { useOutdatedAgentCount } from '@/hooks/useOutdatedAgentCount';
import { useAppHotkeys } from '@/hooks/useAppHotkeys';
import { IdentityPlate, IdentityRibbon, IdentityChipFromContext } from '@/components/layout/ConsoleIdentity';
import { GlobalSearch } from '@/components/layout/GlobalSearch';
import { NoticeDeliveryBanner } from '@/components/layout/NoticeDeliveryBanner';
import { NotificationBell } from '@/components/layout/NotificationBell';
import { ShortcutsDialog } from '@/components/layout/ShortcutsDialog';
import { AccountRow } from '@/components/layout/AccountRow';
import { BreakGlassBanner } from '@/components/layout/BreakGlassBanner';
import { AboutDialog, newerAgentVersion } from '@/components/layout/AboutDialog';
import { useAbout } from '@/hooks/useAbout';
import { useCapabilities } from '@/hooks/useCapabilities';
import { hasUnseenUpdate, markUpdateSeen } from '@/lib/aboutSeen';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

interface NavItem {
  label: string;
  to: string;
  icon: typeof LayoutDashboard;
  /** Renders a lock tooltip; navigation still allowed (route guard explains). */
  locked?: boolean;
  /** Small warning count bubble (e.g. outdated agents). */
  badge?: number;
}

function Wordmark() {
  const [prefix, suffix] = splitWordmark();
  return (
    <div>
      <span className="font-mono text-xl font-bold tracking-tight">
        <span className="text-foreground">{prefix}</span>
        <span className="text-accent">{suffix}</span>
        <span className="ml-0.5 inline-block h-[0.95em] w-[0.5em] translate-y-[0.12em] animate-pulse bg-accent" />
      </span>
      <p className="mt-1 font-mono text-[11px] text-faint">{TAGLINE}</p>
    </div>
  );
}

function NavLinks({ items, onNavigate }: { items: NavItem[]; onNavigate?: () => void }) {
  const location = useLocation();

  return (
    <nav className="flex flex-col gap-1 p-3">
      {items.map((item) => {
        const active =
          location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);
        const link = (
          <Link
            key={item.to}
            to={item.to}
            onClick={onNavigate}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex items-center gap-2.5 rounded-md border px-3 py-2 text-sm transition-colors',
              active
                ? 'border-accent/25 bg-accent-dim text-accent'
                : 'border-transparent text-muted hover:bg-raised hover:text-foreground',
            )}
          >
            <item.icon className="h-4 w-4 shrink-0" strokeWidth={2} />
            <span className="flex-1">{item.label}</span>
            {item.badge != null && item.badge > 0 && (
              <span className="rounded border border-warning/30 bg-warning-dim px-1.5 font-mono text-[10px] text-warning">
                {item.badge}
              </span>
            )}
            {item.locked && <Lock className="h-3 w-3 text-faint" />}
          </Link>
        );

        if (!item.locked) return link;
        return (
          <Tooltip key={item.to}>
            <TooltipTrigger asChild>{link}</TooltipTrigger>
            <TooltipContent side="right">
              Requires configuration — go to Settings to unlock
            </TooltipContent>
          </Tooltip>
        );
      })}
    </nav>
  );
}

function SidebarBody({
  items,
  onOpenSearch,
  onOpenShortcuts,
  onOpenAbout,
  updateDot,
  onNavigate,
}: {
  items: NavItem[];
  onOpenSearch: () => void;
  onOpenShortcuts: () => void;
  /** Absent when the backend has no /api/about (capabilities.about). */
  onOpenAbout?: () => void;
  /** A newer release exists that this user has not looked at yet. */
  updateDot?: boolean;
  onNavigate?: () => void;
}) {
  const signOut = useSignOut();
  // A sign-out that fails (OIDC: the backend did not confirm it) leaves the
  // person signed in; say so next to the button instead of dropping it.
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const leave = () => {
    setSignOutError(null);
    signOut().catch((err: unknown) => {
      setSignOutError(err instanceof Error && err.message ? err.message : 'Sign-out failed. Try again.');
    });
  };

  return (
    <div className="flex h-full flex-col">
      {/* Brand block */}
      <div className="border-b border-border px-5 py-5">
        <Wordmark />
      </div>

      <IdentityPlate />

      {/* Docked global search + notifications */}
      <div className="flex items-center gap-1.5 border-b border-border p-3">
        <GlobalSearch variant="sidebar" onOpen={onOpenSearch} />
        <NotificationBell />
      </div>

      {/* Flat nav */}
      <NavLinks items={items} onNavigate={onNavigate} />

      {/* Footer */}
      <div className="mt-auto space-y-2 border-t border-border p-3">
        <Button variant="ghost" size="sm" className="w-full justify-start" onClick={onOpenShortcuts}>
          <Keyboard />
          shortcuts
        </Button>
        {onOpenAbout && (
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={onOpenAbout}>
            <Info />
            about
            {updateDot && (
              <span role="status" aria-label="Update available" className="ml-auto h-1.5 w-1.5 rounded-full bg-accent" />
            )}
          </Button>
        )}
        <AccountRow onNavigate={onNavigate} />
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start"
          onClick={leave}
        >
          <LogOut />
          log out
        </Button>
        {signOutError && (
          <p role="alert" className="px-3 text-xs text-destructive">{signOutError}</p>
        )}
        <p className="px-3 font-mono text-[10px] text-faint">{CONSOLE_CAPTION}</p>
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  const { configured: analyticsConfigured } = useAnalyticsAuth();
  const canAccessEndpoints = useCanAccessModule('endpoints');
  const canAccessSettings = useCanAccessModule('settings');
  const canSeeAgents = useHasPermission('endpoints:agents:read');
  const {
    outdatedCount,
    registeredVersions = [],
    fleetByVersion = [],
    loaded: agentsLoaded = false,
  } = useOutdatedAgentCount();

  // About: everyone can open it; only users who can see Settings load it up
  // front, for the "something newer exists" dot.
  const capabilities = useCapabilities();
  const aboutAvailable = capabilities.about === true;
  const [aboutOpen, setAboutOpen] = useState(false);
  // Bumped after About is opened, so the dot is re-read from the seen marker.
  const [, setAboutSeenTick] = useState(0);
  const { about, loading: aboutLoading, failed: aboutFailed, reload: reloadAbout } = useAbout(
    aboutAvailable && (aboutOpen || canAccessSettings),
  );
  const newerPlatform = about?.latest.platform?.newer ? about.latest.platform.version : null;
  // Only once the agent lists have arrived: an empty list while loading would
  // read as "nothing registered" and raise a false notice.
  const newerAgent = canSeeAgents && agentsLoaded ? newerAgentVersion(about, registeredVersions) : null;
  // Ask again on every open after the first answer (or failure), so a failed
  // load recovers and a long-lived tab learns of a new release.
  const openAbout = () => {
    if (about || aboutFailed) reloadAbout();
    setAboutOpen(true);
  };
  const updateDot = canAccessSettings && hasUnseenUpdate(newerPlatform, newerAgent);
  useEffect(() => {
    if (!aboutOpen || !about) return;
    markUpdateSeen(newerPlatform, newerAgent);
    setAboutSeenTick((n) => n + 1);
  }, [aboutOpen, about, newerPlatform, newerAgent]);

  const items = useMemo<NavItem[]>(() => {
    const nav: NavItem[] = [
      { label: 'Dashboard', to: '/dashboard', icon: LayoutDashboard },
      { label: 'Tests', to: '/tests', icon: Shield },
      { label: 'Analytics', to: '/analytics', icon: BarChart3, locked: !analyticsConfigured },
    ];
    if (canAccessEndpoints && canSeeAgents) {
      nav.push({ label: 'Agents', to: '/agents', icon: Server, badge: outdatedCount });
    }
    if (canAccessEndpoints) {
      nav.push({ label: 'Tasks', to: '/tasks', icon: ListChecks });
    }
    if (canAccessSettings) {
      nav.push({ label: 'Settings', to: '/settings', icon: Settings });
    }
    return nav;
  }, [analyticsConfigured, canAccessEndpoints, canSeeAgents, canAccessSettings, outdatedCount]);

  const routes = useMemo(() => items.map((i) => i.to), [items]);

  useAppHotkeys({
    routes,
    onToggleSearch: () => setSearchOpen((prev) => !prev),
    onOpenShortcuts: () => setShortcutsOpen(true),
    disabled: searchOpen,
  });

  const sidebarProps = {
    items,
    onOpenSearch: () => setSearchOpen(true),
    onOpenShortcuts: () => setShortcutsOpen(true),
    onOpenAbout: aboutAvailable ? openAbout : undefined,
    updateDot,
  };

  return (
    <div className="min-h-screen bg-background">
      <IdentityRibbon />
      <BreakGlassBanner />

      {/* Fixed sidebar ≥lg */}
      <aside className="fixed inset-y-0 left-0 z-40 print:hidden hidden w-60 border-r border-border bg-surface lg:block">
        <SidebarBody {...sidebarProps} />
      </aside>

      {/* Mobile top strip <lg */}
      <header className="flex items-center gap-3 print:hidden border-b border-border bg-surface px-4 py-3 lg:hidden">
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Open navigation">
              <Menu />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-60 border-border bg-surface p-0">
            <SheetTitle className="sr-only">Navigation</SheetTitle>
            <SidebarBody {...sidebarProps} onNavigate={() => setMobileOpen(false)} />
          </SheetContent>
        </Sheet>
        <Wordmark />
        <IdentityChipFromContext />
      </header>

      <NoticeDeliveryBanner />

      {/* Main */}
      <main className="lg:pl-60 print:pl-0">
        <div className="mx-auto max-w-7xl px-4 py-5 sm:px-6 sm:py-6">{children}</div>
      </main>

      {/* Overlays */}
      <GlobalSearch variant="overlay-only" open={searchOpen} onOpenChange={setSearchOpen} />
      <ShortcutsDialog
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        routeBindings={items.map((item, i) => [String(i + 1), item.label])}
      />
      {aboutAvailable && (
        <AboutDialog
          open={aboutOpen}
          onOpenChange={setAboutOpen}
          about={about}
          loading={aboutLoading}
          failed={aboutFailed}
          canSeeFleet={canSeeAgents}
          fleetLoaded={agentsLoaded}
          canManage={canAccessSettings}
          registeredVersions={registeredVersions}
          fleetByVersion={fleetByVersion}
        />
      )}
    </div>
  );
}

export default AppShell;
