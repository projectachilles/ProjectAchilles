import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAuthConfig, useCurrentUser } from '@/lib/auth';
import { usersApi, type UserInfo } from '@/services/api/users';
import { ROLE_LABELS, ROLE_COLORS } from '@/types/roles';
import { Loading } from '@/components/shared/ui/Spinner';
import { Button } from '@/components/shared/ui/Button';
import { cn } from '@/lib/utils';
import { timeAgo } from './timeAgo';

/**
 * Read-only user list for OIDC mode. People and their roles are managed at the
 * identity provider, so this has no invite, role or remove controls.
 */
export function ManagedUsersList() {
  const { providerName } = useAuthConfig();
  const { user: currentUser } = useCurrentUser();
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the newest request may set state; unmounting retires the last one.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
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
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {users.map((u) => {
                // A provider may send no name: the email stands in, else a dash.
                const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email || '—';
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
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
