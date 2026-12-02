// The five seam screens for OIDC mode. The session is an HttpOnly cookie, so
// these screens only read the store (session.ts) and send the browser to the
// backend's sign-in and sign-out addresses.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuthConfig } from '@/lib/auth';
import { AuthCard } from '@/components/auth/AuthCard';
import { Button } from '@/components/shared/ui/Button';
import { Card } from '@/components/shared/ui/Card';
import { Loading } from '@/components/shared/ui/Spinner';
import { ROLE_LABELS } from '@/types/roles';
import { SIGN_OUT_NOT_CONFIRMED, useSession, useSignOut } from './hooks';
import { loadSession, signOutConfirmed } from './session';
import {
  SIGNED_OUT_KEY,
  SIGN_IN_START_KEY,
  claimSignInStart,
  clearDeliberateSignOut,
  hasDeliberateSignOut,
  recordSignInStart,
  safeReturnTo,
  signInUrl,
  takeSignInClick,
} from './signInStart';

// While another tab signs in, how often and for how long this one looks for
// the session that tab will set.
const WAIT_POLL_MS = 2_000;
const WAIT_LIMIT_MS = 30_000;
// While a read proved nothing, how often to read again.
const RECHECK_MS = 5_000;

const CANNOT_CHECK = 'The console could not check your sign-in. It keeps trying.';

function providerLabel(name: string | undefined): string {
  return name || 'your identity provider';
}

function reloadSession(): void {
  void loadSession();
}

function reloadWhenVisible(): void {
  if (document.visibilityState === 'visible') reloadSession();
}

/**
 * Reads the session at start, and again whenever the person comes back to the
 * tab, and when another tab records a deliberate sign-out. A page the browser
 * shows again from its back/forward cache reads it again too, or, when this
 * document's sign-out was confirmed, loads afresh: that page still shows the
 * console of a session that is gone, and nothing in it would change that.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      // A read that started before the other tab's sign-out may carry an
      // answer made before it, so this one must start after the event.
      if (event.key === SIGNED_OUT_KEY) void loadSession({ fresh: true });
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      if (signOutConfirmed()) window.location.reload();
      else reloadSession();
    };
    reloadSession();
    window.addEventListener('focus', reloadSession);
    document.addEventListener('visibilitychange', reloadWhenVisible);
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('focus', reloadSession);
      document.removeEventListener('visibilitychange', reloadWhenVisible);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);
  return <>{children}</>;
}

/** The spinner shown before the first answer, with a name for screen readers. */
function Checking() {
  return (
    <div role="status" aria-label="Checking your sign-in">
      <Loading />
    </div>
  );
}

/**
 * While `active`, reads the session again every 5 seconds when the page can be
 * seen (focus and showing the tab already read it, in AuthProvider). `check`
 * reads it at once; `trying` is true while a read started here runs.
 */
function useRecheck(active: boolean): { trying: boolean; check: () => void } {
  const [trying, setTrying] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const check = useCallback(() => {
    setTrying(true);
    void loadSession().finally(() => {
      if (mounted.current) setTrying(false);
    });
  }, []);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') check();
    }, RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [active, check]);
  return { trying, check };
}

function TryAgain({ trying, onClick, variant }: { trying: boolean; onClick: () => void; variant?: 'outline' }) {
  return (
    <Button className="w-full" size="lg" variant={variant} onClick={onClick} disabled={trying}>
      {trying ? 'Trying…' : 'Try again'}
    </Button>
  );
}

/**
 * Renders its children only with a session, and nothing of them before the
 * first answer: a page that rendered early would send requests without one.
 * Without a session it goes to sign-in, keeping the address. This is the one
 * place that moves to sign-in when a session ends. When the first read proved
 * nothing it stays where it is, says so, and keeps reading. While a sign-out
 * runs the page stays: the caller shows the outcome, and when the backend does
 * not confirm it the person is still signed in.
 */
export function SignedInOnly({ children }: { children: ReactNode }) {
  const { status, ended } = useSession();
  const { pathname, search } = useLocation();
  const { trying, check } = useRecheck(status === 'unknown');
  if (status === 'loading') {
    return (
      <div className="min-h-[400px] flex items-center justify-center">
        <Checking />
      </div>
    );
  }
  // The end of a break-glass session starts no sign-in: the provider may be
  // down, or the person may have no access there.
  if (status === 'signedOut' && ended === 'break_glass') {
    return <Navigate to="/signed-out?reason=break-glass-ended" replace />;
  }
  if (status === 'signedOut') {
    return <Navigate to={`/sign-in?returnTo=${encodeURIComponent(pathname + search)}`} replace />;
  }
  if (status === 'unknown') {
    return (
      <AuthCard title={CANNOT_CHECK}>
        <TryAgain trying={trying} onClick={check} />
      </AuthCard>
    );
  }
  return <>{children}</>;
}

// idle: not decided yet. started: the browser is on its way to the provider.
// waiting: a sign-in was started a moment ago, by this tab or another.
// stopped: waited long enough. held: the person signed out on purpose, so
// sign-in waits for a click.
type SignInPhase = 'idle' | 'started' | 'waiting' | 'stopped' | 'held';

/**
 * Starts sign-in by itself when the backend said there is no session, unless
 * the person signed out on purpose (then it waits for a click), or a sign-in
 * was started in the last 15 seconds (then it waits for that session, for 30
 * seconds at most). When the read proved nothing it starts nothing and keeps
 * reading. The button always starts sign-in. Every start replaces this
 * history entry, so Back never lands on a page that starts again.
 */
export function SignInScreen() {
  const { status, ended } = useSession();
  const { providerName } = useAuthConfig();
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const [phase, setPhase] = useState<SignInPhase>('idle');
  const { trying, check } = useRecheck(status === 'unknown');
  // Decided once per mount. StrictMode runs effects twice in development, and
  // the second run must neither take the click again, claim again nor
  // navigate again.
  const decided = useRef(false);

  // A click starts at once, even inside a hold or after a deliberate
  // sign-out, and records its start so the other tabs wait.
  const begin = useCallback(() => {
    clearDeliberateSignOut();
    recordSignInStart();
    setPhase('started');
    window.location.replace(signInUrl(returnTo));
  }, [returnTo]);

  useEffect(() => {
    if (status !== 'signedOut' || decided.current) return;
    decided.current = true;
    // A click on another page of this console.
    if (takeSignInClick()) {
      begin();
      return;
    }
    // After a deliberate sign-out, or the end of a break-glass session, sign-in waits for a click.
    if (hasDeliberateSignOut() || ended === 'break_glass') {
      setPhase('held');
      return;
    }
    if (!claimSignInStart()) {
      setPhase('waiting');
      return;
    }
    setPhase('started');
    window.location.replace(signInUrl(returnTo));
  }, [status, ended, returnTo, begin]);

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

  if (status === 'loading' || status === 'leaving') {
    return (
      <main className="min-h-screen bg-background flex items-center justify-center">
        <Checking />
      </main>
    );
  }
  if (status === 'signedIn') return <Navigate to={returnTo} replace />;

  let note: string | null = null;
  if (status === 'unknown') note = CANNOT_CHECK;
  else if (phase === 'held') note = 'You are signed out.';
  else if (phase === 'waiting') note = 'Sign-in was started a moment ago. Waiting for it to finish.';
  else if (phase === 'stopped') note = 'Sign-in did not finish. Use the button to try again.';

  return (
    <AuthCard title="Sign in">
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{note}</p>
      <Button className="w-full" size="lg" onClick={begin} autoFocus>
        {`Sign in with ${providerLabel(providerName)}`}
      </Button>
      {status === 'unknown' && <TryAgain trying={trying} onClick={check} variant="outline" />}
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
  const [error, setError] = useState<string | null>(null);
  // Rendered behind SignedInOnly, so there is a session (during a sign-out,
  // the one held when it began).
  if (!session) return null;
  const { user, role, expiresAt, kind } = session;

  const leave = () => {
    setLeaving(true);
    setError(null);
    // A confirmed sign-out moves the browser away; one that is not confirmed
    // leaves the person signed in, and they are told.
    signOut().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : SIGN_OUT_NOT_CONFIRMED);
      setLeaving(false);
    });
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
        <p className="text-sm">{`Signed in until ${new Date(expiresAt).toLocaleString()} at the latest.`}</p>
        <p className="text-sm text-muted-foreground">
          {kind === 'break_glass'
            ? 'Break-glass session, opened from the server. It is not an account.'
            : `Your account is managed in ${providerLabel(providerName)}.`}
        </p>
        <Button variant="outline" onClick={leave} disabled={leaving}>
          {leaving ? 'Signing out…' : 'Sign out'}
        </Button>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </Card>
    </div>
  );
}
