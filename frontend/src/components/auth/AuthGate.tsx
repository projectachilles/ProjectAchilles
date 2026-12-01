import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { hasAuthImplementation } from '@/lib/auth';
import { loadAuthImplementation } from '@/lib/auth/boot';
import { Button } from '@/components/shared/ui/Button';

type GateState = 'ready' | 'loading' | 'unreachable' | 'split_origin';

function errorKind(err: unknown): 'unreachable' | 'split_origin' {
  const kind = typeof err === 'object' && err !== null ? (err as { kind?: unknown }).kind : undefined;
  return kind === 'split_origin' ? 'split_origin' : 'unreachable';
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
  const mounted = useRef(false);
  const loading = useRef(false);

  const load = useCallback(() => {
    // A second click on Try again before the screen changes starts nothing.
    if (loading.current) return;
    loading.current = true;
    loadAuthImplementation().then(
      () => {
        loading.current = false;
        if (mounted.current) setState('ready');
      },
      (err: unknown) => {
        loading.current = false;
        if (mounted.current) setState(errorKind(err));
      },
    );
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (!hasAuthImplementation()) load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const retry = () => {
    setState('loading');
    load();
  };

  if (state === 'ready') return <>{children}</>;

  if (state === 'loading') {
    // Nothing visible: the answer usually comes at once, and a spinner would flash on every load.
    return <div className="min-h-screen bg-background" aria-busy="true" />;
  }

  if (state === 'split_origin') {
    return (
      <GateScreen title="This console is not set up for this sign-in mode">
        <p className="text-muted-foreground">
          Sign-in through your organization's identity provider needs the console and its API on one address. Ask
          whoever installed it to check its configuration.
        </p>
      </GateScreen>
    );
  }

  return (
    <GateScreen title="The console cannot reach its server">
      <p className="text-muted-foreground mb-4">Check your connection and try again.</p>
      <Button onClick={retry}>Try again</Button>
    </GateScreen>
  );
}
