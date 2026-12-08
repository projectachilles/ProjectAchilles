import { createHash } from 'crypto';
import { Router } from 'express';
import type { CookieOptions, NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getAuthConfig } from '../services/auth/authConfig.js';
import type { AuthConfig, OidcConfig } from '../services/auth/authConfig.js';
import {
  createOidcClient, getSharedOidcClient, safeReturnTo, SignInError, TX_LIFETIME_MS,
} from '../services/auth/oidcClient.js';
import type { OidcClient, SignInFailure, SignInTx } from '../services/auth/oidcClient.js';
import { seal, unseal } from '../services/auth/sealed.js';
import { roleFromClaims } from '../services/auth/roleMapping.js';
import { countUsers, deactivateUserByIdentity, getStoredRoleByIdentity, upsertSignedInUser } from '../services/auth/authUsers.js';
import {
  createSession, csrfTokenMatches, revokeSession, revokeUserSessions, setUserSessionsRole,
} from '../services/auth/sessions.js';
import { revokeCliSessions } from '../services/cliSessions.js';
import {
  BREAK_GLASS_SESSION_MINUTES, BREAK_GLASS_USER_ID, inBreakGlassWriteLock, isBreakGlassTokenShape,
  redeemBreakGlassToken,
} from '../services/auth/breakGlass.js';
import { getDatabase } from '../services/agent/database.js';
import { cookieNamesWithPrefix, readCookie, sessionCookieName } from '../middleware/oidcSession.middleware.js';
import { canonicalPath } from '../middleware/csrf.middleware.js';
import type { OidcRequestSession, OidcUnverifiedSession } from '../middleware/oidcSession.middleware.js';
import { isAuthUnavailable, PROVIDER_UNREACHABLE } from '../middleware/providerUnreachable.js';
import { ipLimiterKey } from '../middleware/rateLimitKeys.js';
import { asyncHandler } from '../middleware/error.middleware.js';
import { requireClerkAuth, requirePermission } from '../middleware/clerk.middleware.js';
import { requireUserSession } from '../middleware/userSession.middleware.js';
import { VALID_ROLES } from '../types/roles.js';
import type { AppRole } from '../types/roles.js';

const TX_PURPOSE = 'oidc-tx-v1';
// The longest state the callback hashes to find its transaction cookie.
// openid-client's states are 43 characters.
const MAX_STATE_CHARS = 512;
// Transaction cookies are kept within a size budget so the browser's Cookie
// header stays well under a reverse proxy's per-header limit (nginx refuses a
// header over 8 KB with a 400, which would lock the browser out of the console,
// sign-in included, until the cookies expire). The session cookie and any other
// cookies of the site share that header, so the transaction cookies get half.
/** Most bytes (names plus values) the transaction cookies may hold, the new one included. */
export const TX_COOKIE_BYTE_BUDGET = 4096;
/** Most earlier sign-ins in progress kept beside a new one, so several tabs can sign in at once. */
export const MAX_OTHER_TX_COOKIES = 3;

type Failure = SignInFailure | 'expired';

// Logged once per process: a provider that issues no refresh token does so
// for every sign-in.
let loggedNoRefreshToken = false;

/** Lets a test see the once-per-process lines again. */
export function resetSignInNoticesForTests(): void {
  loggedNoRefreshToken = false;
}

// The base of the transaction cookies' names. Each sign-in has its own cookie,
// named by txCookieName, so two sign-ins in one browser do not overwrite each
// other's transaction.
function txCookieBase(config: Pick<OidcConfig, 'secureCookies'>): string {
  return config.secureCookies ? '__Host-achilles_oidc_tx' : 'achilles_oidc_tx';
}

// `<base>_<first 16 hex characters of the SHA-256 of the state>`. The suffix
// only chooses the cookie: the sealed transaction carries the state, and the
// client still compares it with the callback's.
function txCookieName(base: string, state: string): string {
  return `${base}_${createHash('sha256').update(state).digest('hex').slice(0, 16)}`;
}

/**
 * Which earlier transaction cookies a login clears so that the rest fit: the
 * earliest to expire go first, until at most MAX_OTHER_TX_COOKIES remain and
 * their sizes plus `newSize` are at most TX_COOKIE_BYTE_BUDGET. The new cookie
 * is always set, so when it alone is over the budget every earlier one goes.
 */
export function txCookiesToEvict(
  readable: ReadonlyArray<{ name: string; size: number; expiresAt: number }>,
  newSize: number,
): string[] {
  const kept = [...readable].sort((a, b) => a.expiresAt - b.expiresAt);
  let total = newSize + kept.reduce((sum, c) => sum + c.size, 0);
  const evicted: string[] = [];
  while (kept.length > 0 && (kept.length > MAX_OTHER_TX_COOKIES || total > TX_COOKIE_BYTE_BUDGET)) {
    const gone = kept.shift()!;
    total -= gone.size;
    evicted.push(gone.name);
  }
  return evicted;
}

// Login and callback answer GET only, break-glass GET and POST. Without this,
// Express would run the GET handler for a HEAD request.
function onlyMethods(...methods: string[]) {
  const allow = methods.join(', ');
  return (req: Request, res: Response, next: NextFunction): void => {
    if (methods.includes(req.method)) {
      next();
      return;
    }
    res.set('Allow', allow);
    res.status(405).json({ success: false, error: 'Method not allowed' });
  };
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  next();
}

function signedOut(res: Response, reason: Failure): void {
  res.redirect(302, `/signed-out?reason=${reason}`);
}

// The name of an unexpected error, and its code when it has a string one
// (SQLITE_BUSY, ...). Never its message: it can quote what was being parsed
// or stored.
function errorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? `${name} ${code}` : name;
}

// The transaction from its cookie, or null when it cannot be used: not
// sealed for this purpose, not the expected JSON shape, or past its time.
function openTx(sealed: string, now: number): SignInTx | null {
  const text = unseal(TX_PURPOSE, sealed);
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const { state, nonce, verifier, returnTo, expiresAt } = v;
  if (typeof state !== 'string' || typeof nonce !== 'string' || typeof verifier !== 'string'
    || typeof returnTo !== 'string' || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    return null;
  }
  if (!(now < expiresAt)) return null;
  return { state, nonce, verifier, returnTo, expiresAt };
}

// The paths whose query holds a secret, in canonical form.
const SECRET_QUERY_PATHS: ReadonlySet<string> = new Set(['/api/auth/oidc/callback', '/api/auth/break-glass']);

/**
 * A request URL as the request log may show it. The provider's callback
 * carries the authorization code and state in its query, and a break-glass
 * link carries its token, so for those paths (matched in canonical form, as
 * the CSRF guard matches its exempt paths: any case, any run of slashes, a
 * trailing slash, a leading scheme and host) only the path is kept.
 */
export function logSafeUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const path = url.slice(0, q);
  return SECRET_QUERY_PATHS.has(canonicalPath(path)) ? `${path}?[redacted]` : url;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/**
 * The page a break-glass link opens: what it does, and a form whose button
 * sends the token in a POST. A page that only answers GET spends nothing, so a
 * mail scanner or a chat preview that fetches the link cannot use it up. With
 * no token (a link cut short) the page has no form. Plain HTML: no script, no
 * style, nothing loaded from anywhere.
 *
 * Its referrer policy is strict-origin (BREAK_GLASS_PAGE_REFERRER), never
 * no-referrer: by the Fetch standard a form POST (a non-CORS request) whose
 * referrer policy is no-referrer sends `Origin: null`, which the CSRF guard
 * refuses, so the button would do nothing. strict-origin sends the console's
 * origin as Origin and Referer, never the path or query, so never the token.
 */
export function breakGlassPage(host: string, token: string | null): string {
  const action = token === null
    ? '<p>This link is not complete. Copy the whole link from the server.</p>'
    : [
      '<form method="post" action="/api/auth/break-glass">',
      `<input type="hidden" name="t" value="${escapeHtml(token)}">`,
      '<button type="submit">Open the break-glass session</button>',
      '</form>',
    ].join('\n');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta name="referrer" content="${BREAK_GLASS_PAGE_REFERRER}">`,
    '<meta name="robots" content="noindex">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Break-glass session</title>',
    '</head>',
    '<body>',
    '<h1>Break-glass session</h1>',
    `<p>This opens a 60-minute administrator session on ${escapeHtml(host)}. The link works once.</p>`,
    action,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

// The break-glass page's referrer policy: see breakGlassPage. Not no-referrer.
const BREAK_GLASS_PAGE_REFERRER = 'strict-origin';

// The page's own policy, stricter than the API's: nothing may load, and the
// form may post only to this origin.
const BREAK_GLASS_PAGE_CSP = "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function queryOf(originalUrl: string): string {
  const q = originalUrl.indexOf('?');
  return q < 0 ? '' : originalUrl.slice(q);
}

// True when these are the settings the process runs with (not a test's own).
function isProcessConfig(config: AuthConfig): boolean {
  try {
    return getAuthConfig() === config;
  } catch {
    // The environment's settings do not load, so these are not them.
    return false;
  }
}

/**
 * Routes under /api/auth. No sign-in needed: the frontend reads
 * GET /api/auth/config before it knows how to sign anyone in. In OIDC mode
 * the router also signs people in and out; in Clerk mode it has /config only.
 */
export function createAuthRouter(config: AuthConfig, deps?: { client?: OidcClient }): Router {
  const router = Router();

  // The mode, and in OIDC mode the name shown on the sign-in button. Nothing
  // else from the settings: the issuer, client id and secret stay server-side.
  const body = config.mode === 'oidc'
    ? { mode: 'oidc' as const, providerName: config.providerName }
    : { mode: 'clerk' as const };

  router.get('/config', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(body);
  });

  if (config.mode !== 'oidc') return router;

  // The process's own settings get the process's one client; a router built
  // from other settings (tests) gets its own.
  const client = deps?.client ?? (isProcessConfig(config) ? getSharedOidcClient() : createOidcClient(config));
  const txBase = txCookieBase(config);
  // The only names a transaction cookie can have. Any other name that starts
  // like one is not ours and is left alone: it may not even be a valid cookie
  // name, and clearing it would throw.
  const txNameShape = new RegExp(`^${txBase}_[0-9a-f]{16}$`);
  const sessionName = sessionCookieName(config);
  const lifetimes = { idleMinutes: config.sessionIdleMinutes, maxHours: config.sessionMaxHours };
  // Host-only (no Domain), whole site, not readable by scripts. Lax, so the
  // provider's cross-site redirect back to the callback carries the cookie.
  const flags: CookieOptions = { httpOnly: true, sameSite: 'lax', path: '/', secure: config.secureCookies };

  // The three routes a browser reaches before it is signed in (login,
  // callback, break-glass). Counted per
  // address; one limiter per router, so each app built has its own count.
  const signInLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipLimiterKey,
    message: { success: false, error: 'Too many sign-in attempts' },
  });

  // The transaction cookies a login clears before it sets its own, which is
  // `newSize` bytes: the old unsuffixed name, those that cannot be opened or
  // have expired, then those txCookiesToEvict picks to stay within the budget.
  function staleTxCookies(header: string | undefined, now: number, newSize: number): string[] {
    const stale: string[] = [];
    const readable: Array<{ name: string; size: number; expiresAt: number }> = [];
    for (const name of cookieNamesWithPrefix(header, txBase)) {
      if (name === txBase) {
        stale.push(name);
        continue;
      }
      if (!txNameShape.test(name)) continue;
      // A name sent twice reads as undefined, so it is cleared.
      const value = readCookie(header, name);
      const tx = value === undefined ? null : openTx(value, now);
      if (tx && value !== undefined) readable.push({ name, size: name.length + value.length, expiresAt: tx.expiresAt });
      else stale.push(name);
    }
    return [...stale, ...txCookiesToEvict(readable, newSize)];
  }

  router.all(['/oidc/login', '/oidc/callback'], onlyMethods('GET'));
  router.all('/break-glass', onlyMethods('GET', 'POST'));

  // Starts a sign-in: the transaction (state, nonce, PKCE verifier, where to
  // return) goes into a sealed cookie of its own, and the browser goes to the
  // provider.
  router.get('/oidc/login', noStore, signInLimiter, async (req: Request, res: Response) => {
    try {
      const { url, tx } = await client.beginSignIn(safeReturnTo(req.query.returnTo));
      const name = txCookieName(txBase, tx.state);
      const sealed = seal(TX_PURPOSE, JSON.stringify(tx));
      for (const stale of staleTxCookies(req.headers.cookie, Date.now(), name.length + sealed.length)) {
        res.clearCookie(stale, flags);
      }
      res.cookie(name, sealed, { ...flags, maxAge: TX_LIFETIME_MS });
      res.redirect(302, url);
    } catch (err) {
      if (err instanceof SignInError) {
        // The client has logged the cause.
        signedOut(res, err.category);
        return;
      }
      console.error(`[auth] Starting a sign-in failed unexpectedly (${errorKind(err)})`);
      signedOut(res, 'sign_in_failed');
    }
  });

  // The provider sends the browser back here. The query's state is trusted
  // for one thing only, choosing which transaction cookie to open: a state the
  // browser has no cookie for reads as expired. That cookie is spent whatever
  // happens next, so a callback can never be replayed with it; the browser's
  // other sign-ins in progress keep theirs.
  router.get('/oidc/callback', noStore, signInLimiter, async (req: Request, res: Response) => {
    const state = req.query.state;
    if (typeof state !== 'string' || state.length === 0 || state.length > MAX_STATE_CHARS) {
      signedOut(res, 'expired');
      return;
    }
    const txName = txCookieName(txBase, state);
    const sealedTx = readCookie(req.headers.cookie, txName);
    res.clearCookie(txName, flags);
    try {
      const tx = sealedTx === undefined ? null : openTx(sealedTx, Date.now());
      if (!tx) {
        signedOut(res, 'expired');
        return;
      }

      // The configured redirect URI with this request's query, never an
      // address built from the Host or X-Forwarded-* headers.
      const callbackUrl = new URL(config.redirectUri);
      callbackUrl.search = queryOf(req.originalUrl);
      const identity = await client.completeSignIn(callbackUrl, tx);

      const role = roleFromClaims(identity.claims, config.roleClaim, config.roleMap);
      // A browser that signs in ends the session it held, whoever it belongs
      // to. A malformed or duplicated cookie names no session and is ignored.
      const carried = readCookie(req.headers.cookie, sessionName);
      // The provider's answer is the person's current standing, so it applies
      // to every session they hold. The writes are one transaction: a failure
      // part way leaves nothing changed.
      // A changed standing also ends the person's CLI sessions (revokeCliSessions
      // runs its own transaction, a savepoint inside this one).
      const db = getDatabase();
      if (!role) {
        db.transaction(() => {
          const userId = deactivateUserByIdentity(identity.issuer, identity.subject);
          if (userId !== null) {
            revokeUserSessions(userId);
            revokeCliSessions(userId);
          }
          if (carried !== undefined) revokeSession(carried);
        })();
        // The subject and the claim's name only, never the values it held.
        console.warn(
          `[auth] Sign-in of subject ${JSON.stringify(identity.subject)} refused (no-access): `
          + `the claim ${JSON.stringify(config.roleClaim)} holds no value mapped to an Achilles role`,
        );
        res.redirect(302, '/no-access');
        return;
      }

      if (identity.refreshToken === null && !loggedNoRefreshToken) {
        loggedNoRefreshToken = true;
        console.warn('[auth] The provider issued no refresh token: users are checked only when they sign in');
      }
      // Write lock first (immediate): this transaction reads before it
      // writes, and SQLite does not wait for a lock when a read transaction
      // turns into a write one, so another process writing in between would
      // fail the sign-in at once (SQLITE_BUSY) instead of waiting for it.
      const session = db.transaction(() => {
        // The role stored before this sign-in, as text. A first sign-in has
        // none, and an unchanged role leaves the CLI sessions alone (an
        // inactive person's were ended when they became inactive). A stored
        // role that is not one of the four counts as changed.
        const before = getStoredRoleByIdentity(identity.issuer, identity.subject);
        const user = upsertSignedInUser(identity, role, new Date(), identity.refreshToken);
        if (before !== null && before.role !== role) revokeCliSessions(user.id);
        setUserSessionsRole(user.id, role);
        if (carried !== undefined) revokeSession(carried);
        return createSession({ userId: user.id, role, kind: 'oidc' }, lifetimes);
      }).immediate();
      res.cookie(sessionName, session.cookieValue, { ...flags, maxAge: config.sessionMaxHours * 3_600_000 });
      res.redirect(302, safeReturnTo(tx.returnTo));
    } catch (err) {
      if (err instanceof SignInError) {
        signedOut(res, err.category);
        return;
      }
      console.error(`[auth] Completing a sign-in failed unexpectedly (${errorKind(err)})`);
      signedOut(res, 'sign_in_failed');
    }
  });

  // A one-time link made on the server host opens an administrator session of
  // 60 minutes, for when the provider is down or everyone is locked out. The
  // link itself (GET) only shows a page with a button: mail scanners and chat
  // previews fetch links on their own, and must not spend the token or get
  // the session. The page reads nothing and writes nothing.
  const publicHost = new URL(config.publicUrl).host;
  router.get('/break-glass', noStore, signInLimiter, (req: Request, res: Response) => {
    res.set('Referrer-Policy', BREAK_GLASS_PAGE_REFERRER);
    res.set('X-Robots-Tag', 'noindex');
    res.set('Content-Security-Policy', BREAK_GLASS_PAGE_CSP);
    const token = isBreakGlassTokenShape(req.query.t) ? req.query.t : null;
    res.status(200).type('html').send(breakGlassPage(publicHost, token));
  });

  // The page's button. The CSRF guard has checked that the POST comes from the
  // console's own page (Origin, Sec-Fetch-Site); it needs no CSRF token, since
  // the person may hold no session. A refused link (unknown, expired or used)
  // changes nothing and is told apart from no other: the browser goes to the
  // signed-out page. A database error is not a refusal and reaches the error
  // handler. The token never reaches a log.
  router.post('/break-glass', noStore, signInLimiter, asyncHandler(async (req: Request, res: Response) => {
    res.set('Referrer-Policy', 'no-referrer');
    const from = ipLimiterKey(req);
    const t = (req.body as Record<string, unknown> | undefined)?.t;
    const token = typeof t === 'string' ? t : '';
    // Spending the token and making the session are one write transaction, so
    // the server's `--end` can never fall between them (inBreakGlassWriteLock).
    // maxHours is one: the row's own expiry (created + 60 minutes) is the cap.
    // The new session is made first: if that fails, the browser keeps the one
    // it carried, and the token stays unspent.
    const result = inBreakGlassWriteLock(() => {
      const redeemed = redeemBreakGlassToken(token);
      if (!redeemed.ok) return redeemed;
      const session = createSession(
        { userId: BREAK_GLASS_USER_ID, role: 'admin', kind: 'break_glass' },
        { idleMinutes: config.sessionIdleMinutes, maxHours: BREAK_GLASS_SESSION_MINUTES / 60 },
      );
      return { ...redeemed, session };
    });
    if (!result.ok) {
      console.warn(`[auth] Break-glass link refused (${result.reason}) from ${from}`);
      res.redirect(303, '/signed-out?reason=break-glass');
      return;
    }
    const { session } = result;
    // The link has worked: it ends the session the browser carried.
    const carried = readCookie(req.headers.cookie, sessionName);
    if (carried !== undefined) revokeSession(carried);
    res.cookie(sessionName, session.cookieValue, { ...flags, maxAge: BREAK_GLASS_SESSION_MINUTES * 60_000 });
    console.warn(`[auth] Break-glass session opened (link made ${result.createdAt}) from ${from}`);
    // The dashboard: `/` is the console's public landing page, whose sign-in
    // button would send the person to the provider.
    res.redirect(303, '/dashboard');
  }));

  // The signed-in user, role, CSRF token and kind of session (`oidc`, or
  // `break_glass`), for the frontend. A session the
  // provider could not confirm is a 503, never "not signed in": the console
  // would start a sign-in that fails at the same provider.
  router.get('/session', noStore, (_req: Request, res: Response) => {
    const s = res.locals.oidcSession as OidcRequestSession | undefined;
    if (!s) {
      if (isAuthUnavailable(res)) {
        res.status(503).json(PROVIDER_UNREACHABLE);
        return;
      }
      res.status(401).json({ success: false, error: 'Not signed in' });
      return;
    }
    res.json({
      user: { id: s.user.id, name: s.user.name, email: s.user.email },
      role: s.role,
      csrfToken: s.csrfToken,
      expiresAt: s.expiresAt,
      kind: s.kind,
    });
  });

  // The sign-in settings, read only: what an administrator checks against the
  // provider's setup. Built field by field, so the client secret and the CA
  // file's path can never reach the answer. There is no write route. Only an
  // administrator's browser session reads it: no API key or CLI token does.
  router.get('/settings', noStore, requireClerkAuth(), requireUserSession(), requirePermission('settings:users:manage'), (_req: Request, res: Response) => {
    const roleMap = Object.fromEntries(VALID_ROLES.map((r) => [r, [] as string[]])) as Record<AppRole, string[]>;
    for (const [providerValue, role] of config.roleMap) roleMap[role].push(providerValue);
    const users = countUsers();
    res.json({
      success: true,
      data: {
        providerName: config.providerName,
        issuer: config.issuer,
        clientId: config.clientId,
        tokenAuthMethod: config.tokenAuthMethod,
        redirectUri: config.redirectUri,
        scopes: config.scopes,
        roleClaim: config.roleClaim,
        roleMap,
        sessionIdleMinutes: config.sessionIdleMinutes,
        sessionMaxHours: config.sessionMaxHours,
        logout: config.logout,
        privateCa: !!config.caCertFile,
        organizationId: config.orgId ?? null,
        revalidateMinutes: config.revalidateMinutes,
        refreshTokens: { users: users.active, withToken: users.withRefreshToken },
      },
    });
  });

  // Ends the session here; with OIDC_LOGOUT=provider the answer also names
  // the provider's sign-out page for the browser to visit (never for a
  // break-glass session, which the provider did not open). A session the
  // provider could not confirm can still be ended: it is no principal, so the
  // handler checks the CSRF token itself (the guard has checked the origin).
  router.post('/logout', noStore, asyncHandler(async (req: Request, res: Response) => {
    const signedIn = res.locals.oidcSession as OidcRequestSession | undefined;
    const unverified = isAuthUnavailable(res) ? res.locals.oidcUnverified as OidcUnverifiedSession | undefined : undefined;
    const s = signedIn ?? unverified;
    if (!s) {
      res.status(401).json({ success: false, error: 'Not signed in' });
      return;
    }
    if (!signedIn && !csrfTokenMatches(s.cookieValue, req.headers['x-csrf-token'])) {
      console.warn(`[csrf] Refused ${req.method} /api/auth/logout: missing or wrong CSRF token`);
      res.status(403).json({ success: false, error: 'Missing or invalid CSRF token', code: 'csrf_token' });
      return;
    }
    revokeSession(s.cookieValue);
    res.clearCookie(sessionName, flags);
    // A break-glass session has no provider session to end.
    if (signedIn?.kind === 'break_glass') {
      console.warn('[auth] Break-glass session ended by sign-out');
      res.json({ success: true, logoutUrl: null });
      return;
    }
    // An unconfirmed session means the provider could not be reached: asking
    // it for its sign-out page could take up to 10 s, past the console's own
    // limit, and the console would report a sign-out that succeeded as failed.
    const logoutUrl = config.logout === 'provider' && signedIn ? await client.endSessionUrl() : null;
    res.json({ success: true, logoutUrl });
  }));

  return router;
}
