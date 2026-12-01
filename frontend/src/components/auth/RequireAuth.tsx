import type { ReactNode } from 'react';
import { SignedInOnly } from '@/lib/auth';

interface RequireAuthProps {
  children: ReactNode;
}

export function RequireAuth({ children }: RequireAuthProps) {
  return <SignedInOnly>{children}</SignedInOnly>;
}
