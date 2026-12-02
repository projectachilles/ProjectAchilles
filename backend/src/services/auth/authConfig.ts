import { readFileSync } from 'node:fs';
import { authMode } from './authMode.js';
import { caCertProblem } from './providerFetch.js';
import { parseRoleMap } from './roleMapping.js';
import type { AppRole } from '../../types/roles.js';

export interface OidcConfig {
  mode: 'oidc';
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  roleClaim: string;
  // Provider value -> Achilles role.
  roleMap: ReadonlyMap<string, AppRole>;
  providerName: string;
  orgId: string | undefined;
  caCertFile: string | undefined;
  sessionIdleMinutes: number;
  sessionMaxHours: number;
  revalidateMinutes: number;
  logout: 'local' | 'provider';
  // How the client proves itself at the token endpoint: the secret in an HTTP
  // Basic header (client_secret_basic) or in the request body (client_secret_post).
  tokenAuthMethod: 'basic' | 'post';
  // An origin, no trailing slash.
  publicUrl: string;
  redirectUri: string;
  // True when publicUrl is https.
  secureCookies: boolean;
}

export type AuthConfig = { mode: 'clerk' } | OidcConfig;

export class AuthConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`The OIDC sign-in settings are not valid:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.name = 'AuthConfigError';
    this.problems = problems;
  }
}

const DEFAULT_ROLE_MAP = 'admin=admin,operator=operator,analyst=analyst,explorer=explorer';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ENTRA_HOST = 'login.microsoftonline.com';
const ENTRA_TENANTLESS = new Set(['common', 'organizations', 'consumers']);

// A variable set to an empty string counts as unset, as an env file writes it.
function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function whole(
  env: NodeJS.ProcessEnv, name: string, fallback: number, max: number, problems: string[],
): number {
  const raw = read(env, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
    problems.push(`${name} must be a whole number of at least 1`);
    return fallback;
  }
  if (Number(raw) > max) {
    problems.push(`${name} must be at most ${max}`);
    return fallback;
  }
  return Number(raw);
}

// User info, a query string or a fragment has no place in an issuer, and the
// provider's discovery address is built from it. "?" and "#" can appear in a
// parsed URL only as those delimiters, so the raw text is searched.
function issuerHasExtras(raw: string, url: URL): boolean {
  return url.username !== '' || url.password !== '' || /[?#]/.test(raw) || /^[^/]*\/\/[^/]*@/.test(raw);
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  if (authMode(env) === 'clerk') return { mode: 'clerk' };

  const problems: string[] = [];

  const issuerRaw = read(env, 'OIDC_ISSUER');
  let issuer = '';
  if (!issuerRaw) {
    problems.push('OIDC_ISSUER is required');
  } else {
    const url = parseUrl(issuerRaw);
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
      problems.push('OIDC_ISSUER must be a URL');
    } else if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      problems.push('OIDC_ISSUER must use https (http is allowed only on localhost)');
    } else if (issuerHasExtras(issuerRaw, url)) {
      problems.push('OIDC_ISSUER must not contain user info, a query string or a fragment');
    } else {
      issuer = issuerRaw;
      const first = url.pathname.split('/').filter(Boolean)[0]?.toLowerCase();
      if (url.hostname.toLowerCase() === ENTRA_HOST && first !== undefined && ENTRA_TENANTLESS.has(first)) {
        problems.push(
          `OIDC_ISSUER must name the tenant: "${first}" accepts accounts from any tenant`,
        );
      }
    }
  }

  const clientId = read(env, 'OIDC_CLIENT_ID') ?? '';
  if (!clientId) problems.push('OIDC_CLIENT_ID is required');
  const clientSecret = read(env, 'OIDC_CLIENT_SECRET') ?? '';
  if (!clientSecret) problems.push('OIDC_CLIENT_SECRET is required');

  // Same rule as services/shared/encryption.ts.
  const secret = env.ENCRYPTION_SECRET;
  if (!secret) problems.push('ENCRYPTION_SECRET is required');
  else if (secret.length < 32) problems.push('ENCRYPTION_SECRET must be at least 32 characters');

  // Problems name the variable that was read: CORS_ORIGIN stands in when
  // PUBLIC_APP_URL is unset.
  let publicUrl = '';
  const publicVar = read(env, 'PUBLIC_APP_URL') !== undefined || read(env, 'CORS_ORIGIN') === undefined
    ? 'PUBLIC_APP_URL'
    : 'CORS_ORIGIN';
  const publicRaw = read(env, publicVar);
  if (!publicRaw) {
    problems.push('PUBLIC_APP_URL is required (the address users open, such as https://achilles.example.org)');
  } else if (publicRaw.includes(',')) {
    // CORS_ORIGIN may hold a list elsewhere in the backend; sign-in needs one address.
    problems.push(`${publicVar} holds more than one address. Set PUBLIC_APP_URL to the one address people open`);
  } else {
    const url = parseUrl(publicRaw);
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
      problems.push(`${publicVar} must be a URL`);
    } else if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      problems.push(`${publicVar} must use https (http is allowed only on localhost)`);
    } else {
      publicUrl = url.origin;
    }
  }

  const scopes = read(env, 'OIDC_SCOPES') ?? 'openid profile email offline_access';
  if (!scopes.split(/\s+/).includes('openid')) problems.push('OIDC_SCOPES must include openid');

  const roleClaim = read(env, 'OIDC_ROLE_CLAIM') ?? 'roles';

  let roleMap: ReadonlyMap<string, AppRole> = new Map();
  try {
    roleMap = parseRoleMap(read(env, 'OIDC_ROLE_MAP') ?? DEFAULT_ROLE_MAP);
  } catch (e) {
    problems.push(`OIDC_ROLE_MAP: ${(e as Error).message}`);
  }

  const orgId = read(env, 'OIDC_ORG_ID');
  if (read(env, 'REQUIRE_ORG_ISOLATION')?.toLowerCase() === 'true' && !orgId) {
    problems.push('OIDC_ORG_ID is required when REQUIRE_ORG_ISOLATION is true');
  }
  // "default" means no organization everywhere else in the backend.
  if (orgId === 'default') {
    problems.push('OIDC_ORG_ID cannot be "default": that id means no organization in Achilles');
  }

  // Bounds: 30 days, 30 days, 1 day.
  const sessionIdleMinutes = whole(env, 'OIDC_SESSION_IDLE_MINUTES', 120, 43200, problems);
  const sessionMaxHours = whole(env, 'OIDC_SESSION_MAX_HOURS', 12, 720, problems);
  const revalidateMinutes = whole(env, 'OIDC_REVALIDATE_MINUTES', 60, 1440, problems);
  if (sessionIdleMinutes > sessionMaxHours * 60) {
    problems.push('OIDC_SESSION_IDLE_MINUTES must not exceed OIDC_SESSION_MAX_HOURS');
  }

  const logoutRaw = read(env, 'OIDC_LOGOUT') ?? 'local';
  let logout: 'local' | 'provider' = 'local';
  if (logoutRaw === 'local' || logoutRaw === 'provider') logout = logoutRaw;
  else problems.push('OIDC_LOGOUT must be "local" or "provider"');

  const tokenAuthRaw = read(env, 'OIDC_TOKEN_AUTH_METHOD') ?? 'basic';
  let tokenAuthMethod: 'basic' | 'post' = 'basic';
  if (tokenAuthRaw === 'basic' || tokenAuthRaw === 'post') tokenAuthMethod = tokenAuthRaw;
  else problems.push('OIDC_TOKEN_AUTH_METHOD must be "basic" or "post"');

  // Read now so a wrong file stops the start; the sign-in reads it again when
  // it first contacts the provider. Problems name the variable, never the
  // file's content.
  const caCertFile = read(env, 'OIDC_CA_CERT_FILE');
  if (caCertFile !== undefined) {
    let text: string | null = null;
    try {
      text = readFileSync(caCertFile, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      problems.push(`OIDC_CA_CERT_FILE cannot be read${code ? ` (${code})` : ''}: ${caCertFile}`);
    }
    const problem = text === null ? null : caCertProblem(text);
    if (problem) problems.push(`OIDC_CA_CERT_FILE ${problem}`);
  }

  if (problems.length > 0) throw new AuthConfigError(problems);

  return {
    mode: 'oidc',
    issuer,
    clientId,
    clientSecret,
    scopes,
    roleClaim,
    roleMap,
    providerName: read(env, 'OIDC_PROVIDER_NAME') ?? 'your organization',
    orgId,
    caCertFile,
    sessionIdleMinutes,
    sessionMaxHours,
    revalidateMinutes,
    logout,
    tokenAuthMethod,
    publicUrl,
    redirectUri: `${publicUrl}/api/auth/oidc/callback`,
    secureCookies: publicUrl.startsWith('https:'),
  };
}

/**
 * Clerk mode with OIDC_ISSUER set: the operator may believe the install signs
 * in through OIDC. Returns the warning to print, or null.
 */
export function ignoredOidcSettingsWarning(env: NodeJS.ProcessEnv): string | null {
  if (authMode(env) !== 'clerk' || read(env, 'OIDC_ISSUER') === undefined) return null;
  return 'OIDC settings are present but AUTH_MODE is not "oidc": this install signs in with Clerk.';
}

/**
 * Start-up warnings about the hourly re-check, one line each. Without the
 * offline_access scope a provider may issue no refresh token, or one tied to
 * its own sign-in session (Keycloak's idles out after 30 minutes by default),
 * which the first re-check then finds refused. Scope values are compared as
 * whole words, case and all, as OAuth compares them.
 */
export function revalidationNotes(config: OidcConfig): string[] {
  if (config.scopes.split(/\s+/).includes('offline_access')) return [];
  return [
    'OIDC_SCOPES has no offline_access: the provider may issue no refresh token, or one that ends with its own session. '
    + 'Users may then be signed out when their hourly re-check is refused.',
  ];
}

let cached: AuthConfig | null = null;

// The install's settings, read once from the environment.
export function getAuthConfig(): AuthConfig {
  cached ??= loadAuthConfig(process.env);
  return cached;
}

export function setAuthConfigForTests(config: AuthConfig | null): void {
  cached = config;
}
