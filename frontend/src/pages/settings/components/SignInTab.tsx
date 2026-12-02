import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { authSettingsApi, type SignInSettings } from '@/services/api/authSettings';
import { APP_ROLES, ROLE_LABELS } from '@/types/roles';
import { Loading } from '@/components/shared/ui/Spinner';
import { Button } from '@/components/shared/ui/Button';
import { cn } from '@/lib/utils';

function idleText(minutes: number): string {
  return minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
}

const NONE = '(none)';

/**
 * The re-check row's text, or null when the server did not send the two
 * fields (a server from before the re-check): the row is then left out.
 */
function recheckText(settings: SignInSettings): string | null {
  const { revalidateMinutes, refreshTokens } = settings as Partial<SignInSettings>;
  if (typeof revalidateMinutes !== 'number' || typeof refreshTokens !== 'object' || refreshTokens === null) return null;
  const { users, withToken } = refreshTokens;
  if (typeof users !== 'number' || typeof withToken !== 'number') return null;
  if (users === 0) return `every ${revalidateMinutes} min · no active users`;
  if (withToken === 0) return `every ${revalidateMinutes} min · no refresh token issued, so users are checked only when they sign in`;
  return users === 1
    ? `every ${revalidateMinutes} min · 1 of 1 user has a refresh token`
    : `every ${revalidateMinutes} min · ${withToken} of ${users} users have a refresh token`;
}

/** Where the client secret goes at the token endpoint, or null when the server did not say. */
function secretText(settings: SignInSettings): string | null {
  const method = (settings as Partial<SignInSettings>).tokenAuthMethod;
  if (method === 'basic') return '· secret sent in the header';
  if (method === 'post') return '· secret sent in the request body';
  return null;
}

function Field({ label, children, mono, wide }: { label: string; children: ReactNode; mono?: boolean; wide?: boolean }) {
  return (
    <div className={cn('flex flex-col gap-0.5 min-w-0', wide && 'sm:col-span-2')}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn('text-sm break-words', mono && 'font-mono [overflow-wrap:anywhere]')}>{children}</dd>
    </div>
  );
}

/**
 * Read-only view of the sign-in settings in OIDC mode. They come from the
 * server's environment; every value is shown as plain text, never as a link.
 */
export function SignInTab() {
  const [settings, setSettings] = useState<SignInSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the newest request may set state; unmounting retires the last one.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const data = await authSettingsApi.get();
      if (id !== latest.current) return;
      setSettings(data);
    } catch (err) {
      if (id !== latest.current) return;
      setSettings(null);
      setError(err instanceof Error ? err.message : 'Failed to load the sign-in settings');
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    return () => { latest.current++; };
  }, [load]);

  const recheck = settings ? recheckText(settings) : null;

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-lg font-semibold">Sign-in</h2>
          <p className="text-xs text-muted-foreground">read-only · changed on the server</p>
        </div>
        <button
          type="button"
          aria-label="Refresh"
          onClick={load}
          disabled={loading}
          className="p-2 rounded-lg hover:bg-raised text-muted-foreground disabled:opacity-50"
        >
          <RefreshCw className={cn('w-4 h-4', loading && 'animate-spin')} />
        </button>
      </div>

      {loading ? (
        <Loading message="Loading sign-in settings..." />
      ) : error ? (
        <div className="flex items-center gap-3">
          <span role="alert" className="text-destructive">{error}</span>
          <Button type="button" size="sm" variant="outline" onClick={load}>Try again</Button>
        </div>
      ) : settings ? (
        <div className="space-y-4">
          <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2 border border-border rounded-lg p-4">
            <Field label="provider">{settings.providerName || 'your identity provider'}</Field>
            <Field label="issuer" mono>{settings.issuer}</Field>
            <Field label="client id" mono>
              <span>{settings.clientId}</span>
              {/* A server from before the setting does not send it: nothing is said then. */}
              {secretText(settings) !== null && (
                <span className="font-sans text-muted-foreground"> {secretText(settings)}</span>
              )}
            </Field>
            <Field label="redirect" mono>{settings.redirectUri}</Field>
            <Field label="role claim">{settings.roleClaim}</Field>
            <Field label="scopes">{settings.scopes || NONE}</Field>
            <Field label="roles" wide>
              <ul data-testid="role-map" className="space-y-0.5">
                {APP_ROLES.map((role) => {
                  // A role the server left out of the map has no provider values.
                  const values = settings.roleMap[role] ?? [];
                  return (
                    <li key={role}>
                      {ROLE_LABELS[role]} = {values.length > 0 ? values.join(', ') : NONE}
                    </li>
                  );
                })}
              </ul>
            </Field>
            <Field label="sessions">
              {`${settings.sessionMaxHours} h at most · ${idleText(settings.sessionIdleMinutes)} idle`}
            </Field>
            {recheck !== null && <Field label="re-check">{recheck}</Field>}
            <Field label="sign-out">
              {settings.logout === 'provider'
                ? `also signs out of ${settings.providerName || 'your identity provider'}`
                : 'ends the console session only'}
            </Field>
            <Field label="private CA">{settings.privateCa ? 'yes' : 'no'}</Field>
            <Field label="organization">{settings.organizationId || NONE}</Field>
          </dl>
          <p className="text-sm text-muted-foreground">
            These settings decide who can become an administrator, so they can only be changed on the server
            that runs the console, not from this page.
          </p>
        </div>
      ) : null}
    </div>
  );
}
