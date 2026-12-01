export type AuthMode = 'clerk' | 'oidc';

// Reads the install's sign-in mode. Unset or empty means Clerk; any other
// value than the two exact names is an error, never read as Clerk.
export function authMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  const raw = (env.AUTH_MODE ?? '').trim();
  if (raw === '' || raw === 'clerk') return 'clerk';
  if (raw === 'oidc') return 'oidc';
  throw new Error(`AUTH_MODE must be "clerk" or "oidc" (got "${raw}")`);
}
