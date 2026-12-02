import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAuthConfig, useCurrentUser, useSignOut } from '@/lib/auth';
import { clientErrorSentence } from '@/hooks/useAuthenticatedApi';
import { usersApi, type UserInfo } from '@/services/api/users';
import { ROLE_LABELS, ROLE_COLORS } from '@/types/roles';
import { Loading } from '@/components/shared/ui/Spinner';
import { Button } from '@/components/shared/ui/Button';
import {
  Dialog, DialogHeader, DialogContent, DialogFooter,
} from '@/components/shared/ui/Dialog';
import { cn } from '@/lib/utils';
import { timeAgo } from './timeAgo';

interface SignOutTarget { id: string; name: string; self: boolean }
interface SignOutResult { ok: boolean; text: string }

function refusalText(err: unknown): string {
  const own = clientErrorSentence(err);
  if (own) return own;
  const server = (err as { response?: { data?: { error?: unknown } } })?.response?.data?.error;
  if (typeof server === 'string' && server) return server;
  return err instanceof Error && err.message ? err.message : 'Could not sign the user out';
}

/**
 * Read-only user list for OIDC mode. People and their roles are managed at the
 * identity provider, so this has no invite, role or remove controls.
 */
export function ManagedUsersList() {
  const { providerName } = useAuthConfig();
  const { user: currentUser } = useCurrentUser();
  const signOut = useSignOut();
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the newest request may set state; unmounting retires the last one.
  const latest = useRef(0);
  // "Sign out everywhere": the open dialog, the user being signed out, and what each call answered.
  const [target, setTarget] = useState<SignOutTarget | null>(null);
  const [signingOut, setSigningOut] = useState<ReadonlySet<string>>(new Set());
  // Where focus goes once a confirmed request settles: the row's result line or its button.
  const [focusAfter, setFocusAfter] = useState<{ id: string; to: 'status' | 'button' } | null>(null);
  const titleId = useId();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const statuses = useRef(new Map<string, HTMLDivElement>());
  const [results, setResults] = useState<Record<string, SignOutResult>>({});
  const trigger = useRef<HTMLElement | null>(null);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    setResults({});
    try {
      const data = await usersApi.listUsers();
      if (id !== latest.current) return;
      setUsers(data);
    } catch (err) {
      if (id !== latest.current) return;
      setUsers([]);
      setError(err instanceof Error ? err.message : 'Failed to load users');
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    return () => { latest.current++; };
  }, [load]);

  useEffect(() => {
    if (!focusAfter) return;
    const own = buttons.current.get(focusAfter.id);
    // Move focus only when it is still where the action left it, never from another dialog.
    const active = document.activeElement;
    if (active === document.body || active === own) {
      (focusAfter.to === 'status' ? statuses : buttons).current.get(focusAfter.id)?.focus();
    }
    setFocusAfter(null);
  }, [focusAfter]);

  const closeDialog = useCallback(() => {
    setTarget(null);
    trigger.current?.focus();
  }, []);

  const confirmSignOut = async () => {
    if (!target) return;
    const { id, self } = target;
    if (signingOut.has(id)) return;
    setTarget(null);
    setSigningOut((s) => new Set(s).add(id));
    // The button stays focusable while the request runs, so focus never drops to the page.
    buttons.current.get(id)?.focus();
    let ok = true;
    let skipFocus = false;
    try {
      await usersApi.signOutEverywhere(id);
      if (self) {
        // Their own session is gone: end on the signed-out page, with no result line and no focus move.
        try {
          await signOut();
          skipFocus = true;
        } catch (err) {
          // Not confirmed by the backend: the person may still be signed in, so say so on the row.
          const text = err instanceof Error && err.message ? err.message : 'Sign-out could not be confirmed. Try again.';
          setResults((r) => ({ ...r, [id]: { ok: false, text } }));
        }
        return;
      }
      setResults((r) => ({ ...r, [id]: { ok: true, text: 'Signed out everywhere.' } }));
    } catch (err) {
      ok = false;
      setResults((r) => ({ ...r, [id]: { ok: false, text: refusalText(err) } }));
    } finally {
      setSigningOut((s) => { const n = new Set(s); n.delete(id); return n; });
      if (!skipFocus) setFocusAfter({ id, to: ok ? 'status' : 'button' });
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-lg font-semibold">Users</h2>
          <p className="text-sm text-muted-foreground">
            Users are managed in {providerName || 'your identity provider'}. To add someone or change a role,
            change it there; it applies the next time they sign in.
          </p>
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
        <Loading message="Loading users..." />
      ) : error ? (
        <div className="flex items-center gap-3">
          <span role="alert" className="text-destructive">{error}</span>
          <Button type="button" size="sm" variant="outline" onClick={load}>Try again</Button>
        </div>
      ) : users.length === 0 ? (
        <p className="text-sm text-muted-foreground">No one has signed in yet.</p>
      ) : (
        <div className="border border-border rounded-lg overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th scope="col" className="px-4 py-2 font-medium">Name</th>
                <th scope="col" className="px-4 py-2 font-medium">Email</th>
                <th scope="col" className="px-4 py-2 font-medium">Role</th>
                <th scope="col" className="px-4 py-2 font-medium">Last sign-in</th>
                <th scope="col" className="px-4 py-2 font-medium">Status</th>
                <th scope="col" className="px-4 py-2 font-medium"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {users.map((u) => {
                // A provider may send no name: the email stands in, else a dash.
                const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email || '—';
                const label = name === '—' ? 'this user' : name;
                const result = results[u.id];
                return (
                  <tr key={u.id}>
                    <td className="px-4 py-2.5 font-medium">
                      {name}
                      {currentUser?.id === u.id && (
                        <span className="ml-1 text-xs text-muted-foreground">(you)</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">{u.email}</td>
                    <td className="px-4 py-2.5">
                      <span className={cn(
                        'text-xs font-medium px-2 py-0.5 rounded-full',
                        u.role ? ROLE_COLORS[u.role] : 'text-warning bg-warning-dim border border-warning/30',
                      )}>
                        {u.role ? ROLE_LABELS[u.role] : 'No role'}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {u.lastActiveAt ? timeAgo(u.lastActiveAt) : 'Never'}
                    </td>
                    <td className="px-4 py-2.5">{u.active === false ? 'Inactive' : 'Active'}</td>
                    <td className="px-4 py-2.5 text-right">
                      <div
                        role="status"
                        tabIndex={-1}
                        ref={(el) => { if (el) statuses.current.set(u.id, el); else statuses.current.delete(u.id); }}
                        className={cn('text-xs', result && !result.ok && 'text-destructive')}
                      >
                        {result?.text}
                      </div>
                      <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          aria-label={`Sign ${label} out everywhere`}
                          aria-disabled={signingOut.has(u.id) ? 'true' : undefined}
                          className={signingOut.has(u.id) ? 'opacity-50 cursor-not-allowed' : undefined}
                          ref={(el) => { if (el) buttons.current.set(u.id, el); else buttons.current.delete(u.id); }}
                          onClick={(e) => {
                            if (signingOut.has(u.id)) return;
                            trigger.current = e.currentTarget;
                            setTarget({ id: u.id, name: label, self: currentUser?.id === u.id });
                          }}
                        >
                          Sign out everywhere
                        </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={target !== null} onClose={closeDialog}>
        {target && (
          <div role="dialog" aria-modal="true" aria-labelledby={titleId}>
            <DialogHeader onClose={closeDialog}>
              <h3 id={titleId} className="text-sm font-semibold tracking-tight">Sign {target.name} out everywhere?</h3>
            </DialogHeader>
            <DialogContent>
              <p>This ends their console sessions and their CLI sign-ins now.</p>
              {!target.self && (
                <p className="mt-2">
                  {`It does not remove their access: a console tab they have open signs in again by itself unless their access is removed in ${providerName || 'your identity provider'}.`}
                </p>
              )}
              <p className="mt-2">API keys they created keep working; review them in Settings › API keys.</p>
              {target.self && <p className="mt-2">You will be signed out here as well.</p>}
            </DialogContent>
            <DialogFooter>
              <Button type="button" variant="outline" autoFocus onClick={closeDialog}>Cancel</Button>
              <Button type="button" variant="destructive" onClick={confirmSignOut}>Sign out everywhere</Button>
            </DialogFooter>
          </div>
        )}
      </Dialog>
    </div>
  );
}
