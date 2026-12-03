/**
 * CLI device flow verification page.
 *
 * The CLI displays a code and sends the user here. Since they're already
 * signed in (Clerk or an OIDC cookie session), this page just confirms the code and calls the
 * backend to link the CLI session to their identity.
 */

import { useState } from 'react';
import { isAxiosError } from 'axios';
import { useAuthConfig, useAuthState, useCurrentUser } from '@/lib/auth';
import { apiClient, clientErrorSentence } from '@/hooks/useAuthenticatedApi';
import { useConsoleIdentity } from '@/hooks/useConsoleIdentity';
import { IdentityChipFromContext } from '@/components/layout/ConsoleIdentity';
import { NOT_IN_BREAK_GLASS } from '@/lib/breakGlass';

/**
 * The API client's own sentence when it wrote one (a CSRF refusal, an answer
 * that is not JSON), else the backend's error text, else the generic message.
 * Never axios's own text ("Request failed with status code 400").
 */
function failureMessage(err: unknown): string {
  const sentence = clientErrorSentence(err);
  if (sentence) return sentence;
  if (isAxiosError(err) && err.response) {
    const text = (err.response.data as { error?: unknown } | null)?.error;
    if (typeof text === 'string' && text) return text;
  }
  return 'Verification failed';
}

export default function CliAuthPage() {
  const [code, setCode] = useState('');
  const [status, setStatus] = useState<'idle' | 'verifying' | 'success' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  const { isSignedIn } = useAuthState();
  // A break-glass session is no user's, so it cannot approve a CLI sign-in
  // (the backend refuses it): the page says so instead of offering the form.
  const breakGlass = useCurrentUser().sessionKind === 'break_glass';
  const { identity } = useConsoleIdentity();
  const config = useAuthConfig();
  const lifetime = config.mode === 'oidc'
    ? `The CLI stays signed in for up to 7 days, or until your account can no longer be confirmed with ${config.providerName || 'your identity provider'}.`
    : 'The CLI stays signed in for 7 days. Your account is checked again about every hour while you use it.';

  async function verify(userCode: string) {
    if (!userCode.trim()) return;

    setStatus('verifying');
    setErrorMessage('');

    try {
      if (!isSignedIn) {
        setStatus('error');
        setErrorMessage('Not authenticated. Please sign in first.');
        return;
      }
      // The API client carries the sign-in mode's headers (the bearer token, or
      // the CSRF token with a cookie session) and repeats once after a stale CSRF token.
      const { data } = await apiClient.post<{ success?: boolean; error?: string }>(
        '/cli/auth/verify',
        { user_code: userCode.trim().toUpperCase() },
      );

      if (data?.success) {
        setStatus('success');
      } else {
        setStatus('error');
        setErrorMessage(data?.error ?? 'Verification failed');
      }
    } catch (err) {
      setStatus('error');
      setErrorMessage(failureMessage(err));
    }
  }

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        {/* Header */}
        <div className="text-center mb-8">
          <div className="text-3xl font-bold text-primary mb-2">◆ ProjectAchilles</div>
          <div className="text-muted-foreground">CLI Authorization</div>
        </div>

        <div className="border border-border rounded-lg bg-card p-6 shadow-lg">
          {breakGlass ? (
            <p className="text-center text-sm text-muted-foreground">{NOT_IN_BREAK_GLASS}</p>
          ) : status === 'success' ? (
            <div className="text-center space-y-4">
              <div className="text-4xl">✓</div>
              <h2 className="text-xl font-semibold text-success">CLI Authorized</h2>
              <p className="text-muted-foreground">
                Your CLI session has been authenticated. You can close this tab
                and return to the terminal.
              </p>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="text-center">
                {identity?.code && (
                  <div className="mb-3 flex items-center justify-center gap-2 print:hidden">
                    <IdentityChipFromContext />
                    {identity.name && (
                      <span className="truncate text-sm text-muted-foreground" title={identity.name}>
                        {identity.name}
                      </span>
                    )}
                  </div>
                )}
                <h2 className="text-lg font-semibold mb-1">Authorize CLI Access</h2>
                <p className="text-sm text-muted-foreground">
                  Enter the code shown in your terminal to authorize the CLI.
                </p>
              </div>

              <div>
                <label htmlFor="cli-device-code" className="block text-sm font-medium mb-2">Device Code</label>
                <input
                  id="cli-device-code"
                  type="text"
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder="XXXX-XXXX"
                  maxLength={9}
                  className="w-full px-4 py-3 text-center text-2xl font-mono tracking-widest
                             bg-background border border-border rounded-md
                             focus:outline-none focus:ring-2 focus:ring-primary"
                  disabled={status === 'verifying'}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') verify(code);
                  }}
                  autoFocus
                />
              </div>

              {status === 'error' && (
                <div className="p-3 rounded-md bg-destructive/10 border border-destructive/20">
                  <p className="text-sm text-destructive">{errorMessage}</p>
                </div>
              )}

              <button
                onClick={() => verify(code)}
                disabled={!code.trim() || status === 'verifying'}
                className="w-full py-3 px-4 rounded-md font-medium
                           bg-primary text-primary-foreground
                           hover:bg-primary/90
                           disabled:opacity-50 disabled:cursor-not-allowed
                           transition-colors"
              >
                {status === 'verifying' ? 'Verifying...' : 'Authorize CLI'}
              </button>

              <p className="text-xs text-center text-muted-foreground">
                {`This grants the CLI access to your ProjectAchilles account. ${lifetime}`}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
