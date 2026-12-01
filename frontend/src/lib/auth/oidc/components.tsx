// The five seam screens for OIDC mode. The session is an HttpOnly cookie, so
// these screens only read the store (session.ts) and send the browser to the
// backend's sign-in and sign-out addresses.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuthConfig } from '@/lib/auth';
import { AuthCard } from '@/components/auth/AuthCard';
import { Button } from '@/components/shared/ui/Button';
import { Card } from '@/components/shared/ui/Card';
import { Loading } from '@/components/shared/ui/Spinner';
import { ROLE_LABELS } from '@/types/roles';
import { useSession, useSignOut } from './hooks';
import { loadSession } from './session';
import {
  SIGN_IN_START_KEY,
  claimSignInStart,
  recordSignInStart,
  safeReturnTo,
  signInUrl,
  takeSignInClick,
} from './signInStart';

// While another tab signs in, how often and for how long this one looks for
// the session that tab will set.
const WAIT_POLL_MS = 2_000;
const WAIT_LIMIT_MS = 30_000;

function providerLabel(name: string | undefined): string {
  return name ?? 'your organization';
}

function reloadSession(): void {
  void loadSession();
}

function reloadWhenVisible(): void {
  if (document.visibilityState === 'visible') reloadSession();
}

/** Reads the session at start, and again whenever the person comes back to the tab. */
export function AuthProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    reloadSession();
    window.addEventListener('focus', reloadSession);
    document.addEventListener('visibilitychange', reloadWhenVisible);
    return () => {
      window.removeEventListener('focus', reloadSession);
      document.removeEventListener('visibilitychange', reloadWhenVisible);
    };
  }, []);
  return <>{children}</>;
}

/**
 * Renders its children only with a session, and nothing of them before the
 * first answer: a page that rendered early would send requests without one.
 * Without a session it goes to sign-in, keeping the address. This is the one
 * place that moves to sign-in when a session ends.
 */
export function SignedInOnly({ children }: { children: ReactNode }) {
  const { status } = useSession();
  const { pathname, search } = useLocation();
  if (status === 'loading') {
    return (
      <div className="min-h-[400px] flex items-center justify-center">
        <Loading />
      </div>
    );
  }
  if (status === 'signedOut') {
    return <Navigate to={`/sign-in?returnTo=${encodeURIComponent(pathname + search)}`} replace />;
  }
  return <>{children}</>;
}

// idle: not decided yet. started: the browser is on its way to the provider.
// waiting: another tab started a moment ago. stopped: waited long enough.
type SignInPhase = 'idle' | 'started' | 'waiting' | 'stopped';

/**
 * Starts sign-in by itself, unless another tab started one in the last 15
 * seconds: then it waits for that tab's session, for 30 seconds at most. The
 * button always starts sign-in.
 */
export function SignInScreen() {
  const { status } = useSession();
  const { providerName } = useAuthConfig();
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const [phase, setPhase] = useState<SignInPhase>('idle');
  // Decided once per mount. StrictMode runs effects twice in development, and
  // the second run must neither take the click again, claim again nor
  // navigate again.
  const decided = useRef(false);

  useEffect(() => {
    if (status !== 'signedOut' || decided.current) return;
    decided.current = true;
    // A click on another page of this console starts at once, even inside a
    // hold, and records its start so the other tabs wait.
    if (takeSignInClick()) {
      recordSignInStart();
    } else if (!claimSignInStart()) {
      setPhase('waiting');
      return;
    }
    setPhase('started');
    window.location.assign(signInUrl(returnTo));
  }, [status, returnTo]);

  useEffect(() => {
    if (phase !== 'waiting') return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === SIGN_IN_START_KEY) reloadSession();
    };
    const poll = window.setInterval(reloadSession, WAIT_POLL_MS);
    const limit = window.setTimeout(() => setPhase('stopped'), WAIT_LIMIT_MS);
    window.addEventListener('focus', reloadSession);
    document.addEventListener('visibilitychange', reloadWhenVisible);
    window.addEventListener('storage', onStorage);
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(limit);
      window.removeEventListener('focus', reloadSession);
      document.removeEventListener('visibilitychange', reloadWhenVisible);
      window.removeEventListener('storage', onStorage);
    };
  }, [phase]);

  if (status === 'loading') {
    return (
      <main className="min-h-screen bg-background flex items-center justify-center">
        <Loading />
      </main>
    );
  }
  if (status === 'signedIn') return <Navigate to={returnTo} replace />;

  const start = () => {
    // A click always starts, and records its start so the other tabs wait.
    recordSignInStart();
    setPhase('started');
    window.location.assign(signInUrl(returnTo));
  };

  return (
    <AuthCard title="Sign in">
      {phase === 'waiting' && (
        <p className="text-sm text-muted-foreground">Sign-in is in progress in another tab.</p>
      )}
      <Button className="w-full" size="lg" onClick={start}>
        {`Sign in with ${providerLabel(providerName)}`}
      </Button>
    </AuthCard>
  );
}

/** Accounts come from the provider; there is nothing to sign up for here. */
export function SignUpScreen() {
  return <Navigate to="/sign-in" replace />;
}

export function ProfileScreen() {
  const { session } = useSession();
  const { providerName } = useAuthConfig();
  const signOut = useSignOut();
  const [leaving, setLeaving] = useState(false);
  // Rendered behind SignedInOnly, so there is a session.
  if (!session) return null;
  const { user, role, expiresAt } = session;

  const leave = () => {
    setLeaving(true);
    void signOut();
  };

  return (
    <div className="flex justify-center py-6">
      <Card className="w-full max-w-md p-6 space-y-4">
        <div>
          <h1 className="text-lg font-semibold">{user.name || user.email}</h1>
          {user.name && <p className="text-sm text-muted-foreground">{user.email}</p>}
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Role</dt>
          <dd>{ROLE_LABELS[role]}</dd>
        </dl>
        <p className="text-sm">{`Signed in until ${new Date(expiresAt).toLocaleString()}`}</p>
        <p className="text-sm text-muted-foreground">{`Your account is managed in ${providerLabel(providerName)}.`}</p>
        <Button variant="outline" onClick={leave} disabled={leaving}>
          {leaving ? 'Signing out…' : 'Sign out'}
        </Button>
      </Card>
    </div>
  );
}
