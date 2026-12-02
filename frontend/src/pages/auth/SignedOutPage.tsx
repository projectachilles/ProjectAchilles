import type { ReactNode } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { noteSignInClick, useAuthConfig } from '@/lib/auth';
import { AuthCard } from '@/components/auth/AuthCard';
import { Button } from '@/components/shared/ui/Button';

const SIGNED_OUT = 'You are signed out.';
const GENERIC = 'Sign-in did not complete. Try again, or ask your administrator.';
// The backend's reasons, each with a fixed sentence. The value itself is never shown.
const REASONS: Readonly<Record<string, string>> = {
  expired: 'Sign-in took too long or was already completed. Try again.',
  provider_unreachable: "Your organization's sign-in service could not be reached. Try again in a moment.",
  sign_in_failed: GENERIC,
  // The tab's break-glass session ended (its hour, `--end`, or a sign-out elsewhere).
  'break-glass-ended': 'The break-glass session has ended. If you still need one, make a new link on the server.',
};

// A break-glass link the backend refused (spent, expired or unknown). The
// commands are code the person types on the server: the installer's, and the
// script itself for an install without the installer.
const BREAK_GLASS_REFUSED = (
  <>
    {'This break-glass link can no longer be used. Links work once and for 10 minutes. Make a new one on the server: '}
    <code className="font-mono">achilles-installer break-glass</code>
    {', or '}
    <code className="font-mono">docker compose exec backend node dist/scripts/breakGlass.js</code>
  </>
);

function sentenceFor(reason: string | null): ReactNode {
  if (reason === null) return SIGNED_OUT;
  if (reason === 'break-glass') return BREAK_GLASS_REFUSED;
  return Object.prototype.hasOwnProperty.call(REASONS, reason) ? REASONS[reason] : GENERIC;
}

// Where the backend sends the browser after sign-out, or when sign-in did not
// complete. It waits for a click: starting sign-in by itself here could loop
// on a provider that keeps failing.
export default function SignedOutPage() {
  const { mode } = useAuthConfig();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  if (mode !== 'oidc') return <Navigate to="/" replace />;

  return (
    <AuthCard title={sentenceFor(params.get('reason'))}>
      <Button className="w-full" size="lg" onClick={() => signIn(navigate)} autoFocus>
        Sign in
      </Button>
    </AuthCard>
  );
}

// A click starts sign-in at once on /sign-in, even within 15 seconds of this
// tab's own earlier start. The click is noted in memory, never in the history
// entry, so a reload or Back into /sign-in does not count as one.
function signIn(navigate: (to: string) => void): void {
  noteSignInClick();
  navigate('/sign-in');
}
