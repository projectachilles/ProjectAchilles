import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useAuthConfig, useCurrentUser, useSignOut } from '@/lib/auth';

/** "14:05": the time in the viewer's own zone, on a 24-hour clock. Empty for a value that is not a time. */
function clockTime(iso: string | undefined): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

// Shown on every page of a break-glass session (a one-time link made on the
// server), for as long as it lasts: it cannot be closed, and it is left out
// of printed pages. Never in a user's session, never in Clerk mode.
export function BreakGlassBanner() {
  const { sessionKind, sessionExpiresAt } = useCurrentUser();
  const { providerName } = useAuthConfig();
  const signOut = useSignOut();
  const [error, setError] = useState<string | null>(null);
  if (sessionKind !== 'break_glass') return null;

  const ends = clockTime(sessionExpiresAt);
  const leave = () => {
    setError(null);
    signOut().catch((err: unknown) => {
      setError(err instanceof Error && err.message ? err.message : 'Sign-out failed. Try again.');
    });
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 print:hidden border-b border-warning/30 bg-warning-dim px-4 py-2.5 text-sm text-warning lg:pl-[calc(15rem+1rem)]"
    >
      <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
      <p className="flex-1">
        <strong className="font-semibold">Break-glass session.</strong>{' '}
        {`Signed in from the server, not through ${providerName || 'your identity provider'}.`}
        {ends && ` It ends at ${ends}.`}
      </p>
      <button
        type="button"
        onClick={leave}
        className="shrink-0 rounded border border-warning/40 px-2.5 py-1 text-xs font-medium hover:bg-warning/20"
      >
        Sign out
      </button>
      {error && <p role="alert" className="w-full text-xs text-destructive">{error}</p>}
    </div>
  );
}
