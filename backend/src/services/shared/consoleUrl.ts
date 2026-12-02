import { getAuthConfig } from '../auth/authConfig.js';

/**
 * A link into the console, for emails and Slack messages. OIDC mode: the
 * install's public address. Clerk mode: the first CORS_ORIGIN entry (it may
 * be a comma-separated list), else the Vite dev origin. `path` starts with `/`.
 */
export function consoleUrl(path: string): string {
  const config = getAuthConfig();
  if (config.mode === 'oidc') return `${config.publicUrl}${path}`;
  const first = (process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  return `${(first ?? 'http://localhost:5173').replace(/\/+$/, '')}${path}`;
}
