import { createHash } from 'crypto';
import { Router } from 'express';
import type { CookieOptions, NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { AuthConfig, OidcConfig } from '../services/auth/authConfig.js';
import { createOidcClient, safeReturnTo, SignInError, TX_LIFETIME_MS } from '../services/auth/oidcClient.js';
import type { OidcClient, SignInFailure, SignInTx } from '../services/auth/oidcClient.js';
import { seal, unseal } from '../services/auth/sealed.js';
import { roleFromClaims } from '../services/auth/roleMapping.js';
import { deactivateUserByIdentity, upsertSignedInUser } from '../services/auth/authUsers.js';
import { createSession, revokeSession, revokeUserSessions, setUserSessionsRole } from '../services/auth/sessions.js';
import { getDatabase } from '../services/agent/database.js';
import { cookieNamesWithPrefix, readCookie, sessionCookieName } from '../middleware/oidcSession.middleware.js';
import type { OidcRequestSession } from '../middleware/oidcSession.middleware.js';
import { ipLimiterKey } from '../middleware/rateLimitKeys.js';
import { asyncHandler } from '../middleware/error.middleware.js';

const TX_PURPOSE = 'oidc-tx-v1';
// The longest state the callback hashes to find its transaction cookie.
// openid-client's states are 43 characters.
const MAX_STATE_CHARS = 512;
// Earlier sign-ins in progress kept beside a new one, so that several tabs can
// sign in at once while the Cookie header stays bounded.
const MAX_OTHER_TX_COOKIES = 4;

type Failure = SignInFailure | 'expired';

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

// Login and callback answer GET only. Without this, Express would run the GET
// handler for a HEAD request.
function getOnly(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET') {
    next();
    return;
  }
  res.set('Allow', 'GET');
  res.status(405).json({ success: false, error: 'Method not allowed' });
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

/**
 * A request URL as the request log may show it. The provider's callback
 * carries the authorization code and state in its query, so for that path
 * (matched as Express routes it: any case, an optional trailing slash) only
 * the path is kept.
 */
export function logSafeUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const path = url.slice(0, q);
  return /^\/api\/auth\/oidc\/callback\/?$/i.test(path) ? `${path}?[redacted]` : url;
}

function queryOf(originalUrl: string): string {
  const q = originalUrl.indexOf('?');
  return q < 0 ? '' : originalUrl.slice(q);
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

  const client = deps?.client ?? createOidcClient(config);
  const txBase = txCookieBase(config);
  const sessionName = sessionCookieName(config);
  const lifetimes = { idleMinutes: config.sessionIdleMinutes, maxHours: config.sessionMaxHours };
  // Host-only (no Domain), whole site, not readable by scripts. Lax, so the
  // provider's cross-site redirect back to the callback carries the cookie.
  const flags: CookieOptions = { httpOnly: true, sameSite: 'lax', path: '/', secure: config.secureCookies };

  // The two routes a browser reaches before it is signed in. Counted per
  // address; one limiter per router, so each app built has its own count.
  const signInLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipLimiterKey,
    message: { success: false, error: 'Too many sign-in attempts' },
  });

  // The transaction cookies a login clears before it sets its own: the old
  // unsuffixed name, those that cannot be opened or have expired, and, past
  // MAX_OTHER_TX_COOKIES readable ones, those that expire first.
  function staleTxCookies(header: string | undefined, now: number): string[] {
    const stale: string[] = [];
    const readable: Array<{ name: string; expiresAt: number }> = [];
    for (const name of cookieNamesWithPrefix(header, txBase)) {
      if (name === txBase) {
        stale.push(name);
        continue;
      }
      if (!name.startsWith(`${txBase}_`)) continue;
      // A name sent twice reads as undefined, so it is cleared.
      const value = readCookie(header, name);
      const tx = value === undefined ? null : openTx(value, now);
      if (tx) readable.push({ name, expiresAt: tx.expiresAt });
      else stale.push(name);
    }
    readable.sort((a, b) => a.expiresAt - b.expiresAt);
    while (readable.length > MAX_OTHER_TX_COOKIES) stale.push(readable.shift()!.name);
    return stale;
  }

  router.all(['/oidc/login', '/oidc/callback'], getOnly);

  // Starts a sign-in: the transaction (state, nonce, PKCE verifier, where to
  // return) goes into a sealed cookie of its own, and the browser goes to the
  // provider.
  router.get('/oidc/login', noStore, signInLimiter, async (req: Request, res: Response) => {
    try {
      const { url, tx } = await client.beginSignIn(safeReturnTo(req.query.returnTo));
      for (const name of staleTxCookies(req.headers.cookie, Date.now())) res.clearCookie(name, flags);
      res.cookie(txCookieName(txBase, tx.state), seal(TX_PURPOSE, JSON.stringify(tx)), { ...flags, maxAge: TX_LIFETIME_MS });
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
      const db = getDatabase();
      if (!role) {
        db.transaction(() => {
          const userId = deactivateUserByIdentity(identity.issuer, identity.subject);
          if (userId !== null) revokeUserSessions(userId);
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

      const session = db.transaction(() => {
        const user = upsertSignedInUser(identity, role);
        setUserSessionsRole(user.id, role);
        if (carried !== undefined) revokeSession(carried);
        return createSession({ userId: user.id, role, kind: 'oidc' }, lifetimes);
      })();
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

  // The signed-in user, role and CSRF token, for the frontend.
  router.get('/session', noStore, (_req: Request, res: Response) => {
    const s = res.locals.oidcSession as OidcRequestSession | undefined;
    if (!s) {
      res.status(401).json({ success: false, error: 'Not signed in' });
      return;
    }
    res.json({
      user: { id: s.user.id, name: s.user.name, email: s.user.email },
      role: s.role,
      csrfToken: s.csrfToken,
      expiresAt: s.expiresAt,
    });
  });

  // Ends the session here; with OIDC_LOGOUT=provider the answer also names
  // the provider's sign-out page for the browser to visit.
  router.post('/logout', noStore, asyncHandler(async (_req: Request, res: Response) => {
    const s = res.locals.oidcSession as OidcRequestSession | undefined;
    if (!s) {
      res.status(401).json({ success: false, error: 'Not signed in' });
      return;
    }
    revokeSession(s.cookieValue);
    res.clearCookie(sessionName, flags);
    const logoutUrl = config.logout === 'provider' ? await client.endSessionUrl() : null;
    res.json({ success: true, logoutUrl });
  }));

  return router;
}
