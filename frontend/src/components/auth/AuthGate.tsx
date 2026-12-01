import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { apiBaseUrl } from '@/lib/apiBaseUrl';
import { hasAuthImplementation } from '@/lib/auth';
import { loadAuthImplementation, type AuthBootErrorKind } from '@/lib/auth/boot';
import { Button } from '@/components/shared/ui/Button';
import { Spinner } from '@/components/shared/ui/Spinner';

type GateState = 'ready' | 'loading' | AuthBootErrorKind;

// How often the "cannot reach its server" screen tries again by itself.
const QUIET_RETRY_MS = 5_000;

function errorKind(err: unknown): AuthBootErrorKind {
  const kind = typeof err === 'object' && err !== null ? (err as { kind?: unknown }).kind : undefined;
  return kind === 'split_origin' || kind === 'chunk' ? kind : 'unreachable';
}

/** The origin the API base names, or the base itself when it is not an address. */
function apiOrigin(): string {
  try {
    return new URL(apiBaseUrl || '/', window.location.origin).origin;
  } catch {
    return apiBaseUrl;
  }
}

function GateScreen({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="min-h-screen bg-background text-foreground flex items-center justify-center p-8">
      <div className="max-w-md w-full text-center">
        <h1 className="text-xl font-semibold mb-2">{title}</h1>
        {children}
      </div>
    </main>
  );
}

// Renders its children only once the sign-in mode is loaded (lib/auth/boot).
// It sits outside the theme, router and store, so its screens use nothing of
// them, and no hook of the auth seam: none is usable before the mode is known.
export function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<GateState>(() => (hasAuthImplementation() ? 'ready' : 'loading'));
  // True while a try runs, so the retry button can show it.
  const [trying, setTrying] = useState(false);
  const mounted = useRef(false);
  const loading = useRef(false);
  const lastWarning = useRef<string | null>(null);

  // One try at a time, from the first load, the button or the timer. A try
  // that fails with the kind already on screen leaves the screen as it is.
  const attempt = useCallback(() => {
    if (loading.current) return;
    loading.current = true;
    if (mounted.current) setTrying(true);
    loadAuthImplementation().then(
      () => {
        loading.current = false;
        if (mounted.current) {
          setTrying(false);
          setState('ready');
        }
      },
      (err: unknown) => {
        loading.current = false;
        if (mounted.current) setTrying(false);
        const message = err instanceof Error ? err.message : String(err);
        // The same failure every 5 seconds is logged once.
        if (message !== lastWarning.current) {
          lastWarning.current = message;
          console.warn('The console could not load its sign-in mode:', message);
        }
        if (mounted.current) setState(errorKind(err));
      },
    );
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (hasAuthImplementation()) setState('ready');
    else attempt();
    return () => {
      mounted.current = false;
    };
  }, [attempt]);

  // While the server cannot be reached, keep trying quietly, but only while
  // someone can see the page; showing it again tries at once.
  useEffect(() => {
    if (state !== 'unreachable') return;
    const tryIfVisible = () => {
      if (document.visibilityState === 'visible') attempt();
    };
    const timer = window.setInterval(tryIfVisible, QUIET_RETRY_MS);
    document.addEventListener('visibilitychange', tryIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tryIfVisible);
    };
  }, [state, attempt]);

  if (state === 'ready') return <>{children}</>;

  if (state === 'loading') {
    // The answer usually comes at once, so the indicator fades in only after
    // 1.5 s (an animation delay, no timer): a slow server does not look dead,
    // and a fast one shows no flash.
    return (
      <div className="min-h-screen bg-background flex items-center justify-center" aria-busy="true">
        <div
          role="status"
          aria-label="Loading"
          className="animate-in fade-in fill-mode-both delay-1500 duration-300 text-muted-foreground"
        >
          <Spinner size="md" />
        </div>
      </div>
    );
  }

  if (state === 'split_origin') {
    return (
      <GateScreen title="This console is not set up for this sign-in mode">
        <p className="text-muted-foreground">
          Sign-in through your organization's identity provider needs the console and its API on one address. Ask
          whoever installed it to check its configuration.
        </p>
        <p className="text-muted-foreground mt-2 text-sm break-words">
          {`The console is at ${window.location.origin}; its API is at ${apiOrigin()}, from the VITE_API_URL setting.`}
        </p>
      </GateScreen>
    );
  }

  if (state === 'chunk') {
    return (
      <GateScreen title="The console cannot reach its server">
        <p className="text-muted-foreground mb-4">A newer version of the console may have been installed. Reload the page.</p>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </GateScreen>
    );
  }

  return (
    <GateScreen title="The console cannot reach its server">
      <p className="text-muted-foreground mb-4">
        It may still be starting, or your connection may be down. This page keeps trying.
      </p>
      <Button onClick={attempt} disabled={trying}>{trying ? 'Trying…' : 'Try again'}</Button>
    </GateScreen>
  );
}
