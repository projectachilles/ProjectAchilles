import { Router } from 'express';
import type { CookieOptions, NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { AuthConfig, OidcConfig } from '../services/auth/authConfig.js';
import { createOidcClient, safeReturnTo, SignInError } from '../services/auth/oidcClient.js';
import type { OidcClient, SignInFailure, SignInTx } from '../services/auth/oidcClient.js';
import { seal, unseal } from '../services/auth/sealed.js';
import { roleFromClaims } from '../services/auth/roleMapping.js';
import { upsertSignedInUser } from '../services/auth/authUsers.js';
import { createSession, revokeSession } from '../services/auth/sessions.js';
import { readCookie, sessionCookieName } from '../middleware/oidcSession.middleware.js';
import type { OidcRequestSession } from '../middleware/oidcSession.middleware.js';
import { ipLimiterKey } from '../middleware/rateLimitKeys.js';
import { asyncHandler } from '../middleware/error.middleware.js';

const TX_PURPOSE = 'oidc-tx-v1';
// Matches the transaction's own expiresAt (oidcClient.ts).
const TX_MAX_AGE_MS = 10 * 60_000;

type Failure = SignInFailure | 'expired';

function txCookieName(config: Pick<OidcConfig, 'secureCookies'>): string {
  return config.secureCookies ? '__Host-achilles_oidc_tx' : 'achilles_oidc_tx';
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
  const txName = txCookieName(config);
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

  // Starts a sign-in: the transaction (state, nonce, PKCE verifier, where to
  // return) goes into a sealed cookie, and the browser goes to the provider.
  router.get('/oidc/login', noStore, signInLimiter, async (req: Request, res: Response) => {
    try {
      const { url, tx } = await client.beginSignIn(safeReturnTo(req.query.returnTo));
      res.cookie(txName, seal(TX_PURPOSE, JSON.stringify(tx)), { ...flags, maxAge: TX_MAX_AGE_MS });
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

  // The provider sends the browser back here. The transaction cookie is
  // spent whatever happens next, so a callback can never be replayed with it.
  router.get('/oidc/callback', noStore, signInLimiter, async (req: Request, res: Response) => {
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
      if (!role) {
        // The subject and the claim's name only, never the values it held.
        console.warn(
          `[auth] Sign-in of subject ${JSON.stringify(identity.subject)} refused (no-access): `
          + `the claim ${JSON.stringify(config.roleClaim)} holds no value mapped to an Achilles role`,
        );
        res.redirect(302, '/no-access');
        return;
      }

      const user = upsertSignedInUser(identity, role);
      // A browser that signs in again ends the session it held. A malformed
      // or duplicated cookie names no session and is ignored.
      const previous = readCookie(req.headers.cookie, sessionName);
      if (previous !== undefined) revokeSession(previous);
      const session = createSession({ userId: user.id, role, kind: 'oidc' }, lifetimes);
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
