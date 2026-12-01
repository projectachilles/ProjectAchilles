import { Navigate, useNavigate } from 'react-router-dom';
import { SIGN_IN_CLICKED, useAuthConfig } from '@/lib/auth';
import { AuthCard } from '@/components/auth/AuthCard';
import { Button } from '@/components/shared/ui/Button';
import { APP_ROLES, ROLE_LABELS } from '@/types/roles';

// "Administrator, Operator, Analyst or Explorer"
const ROLE_LIST = (() => {
  const labels = APP_ROLES.map((role) => ROLE_LABELS[role]);
  return `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}`;
})();

// Where the backend sends a person the provider signed in but who holds none
// of the console's roles. The provider's own role names are not public, so the
// page names the console's roles; Settings › Sign-in shows the mapping.
export default function NoAccessPage() {
  const { mode, providerName } = useAuthConfig();
  const navigate = useNavigate();
  if (mode !== 'oidc') return <Navigate to="/" replace />;

  return (
    <AuthCard title="Your account has no role in this console.">
      <p className="text-sm text-muted-foreground">
        {`Ask an administrator to give you one of these roles in ${providerName ?? 'your organization'}: ${ROLE_LIST}. Then sign in again.`}
      </p>
      <Button className="w-full" size="lg" onClick={() => navigate('/sign-in', { state: SIGN_IN_CLICKED })}>
        Sign in again
      </Button>
    </AuthCard>
  );
}
