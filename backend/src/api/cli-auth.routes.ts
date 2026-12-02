/**
 * CLI Device Authorization Flow
 *
 * Implements a device code grant for headless CLI authentication:
 * 1. CLI requests device code → backend generates code + verification URL
 * 2. User opens URL in browser, signs in to the console (Clerk or the OIDC
 *    provider, by the install's sign-in mode), enters code
 * 3. CLI polls until code is verified → receives JWT session token
 *
 * Device codes are stored in SQLite `cli_auth_codes` table with short TTL.
 */

import { Router } from 'express';
import type { Request } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { requireClerkAuth } from '../middleware/clerk.middleware.js';
import { getUserId, getUserRole } from '../middleware/clerk.middleware.js';
import { requireUserSession } from '../middleware/userSession.middleware.js';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { validate } from '../middleware/validation.js';
import { VerifyCodeSchema, PollDeviceCodeSchema, RefreshTokenSchema } from '../schemas/cli.schemas.js';
import { getDatabase } from '../services/agent/database.js';
import { getIdentityDirectory } from '../services/identity/directory.js';
import { sessionRowIsLive } from '../services/auth/sessions.js';
import { getAuthConfig } from '../services/auth/authConfig.js';
import { CLI_TOKEN_ISSUER, cliTokenAudience } from '../middleware/cliAuth.middleware.js';
import { parseSqliteUtc } from '../services/edr/agent-kill-evidence.js';

const router = Router();

// ─── Rate limiters ──────────────────────────────────────────────────────────

const deviceCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { success: false, error: 'Too many device code requests. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const pollLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { success: false, error: 'Too many poll requests.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { success: false, error: 'Too many refresh requests. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const logoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { success: false, error: 'Too many logout requests. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─── Constants ──────────────────────────────────────────────────────────────

const DEVICE_CODE_TTL_SECONDS = 600; // 10 minutes
const CLI_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour (refresh token extends the session)
/**
 * How long a CLI sign-in lasts, counted from the poll that collects it. Every
 * refresh keeps this end; after it the user signs in again.
 */
export const CLI_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * When the sign-in of a stored refresh row ends, in ms (NaN when unreadable).
 * A row written before `session_expires_at` existed ends 7 days after its
 * `created_at` (SQLite's datetime('now'): UTC, no zone).
 */
function sessionEndMs(row: { session_expires_at: string | null; created_at: string }): number {
  if (row.session_expires_at != null) return Date.parse(row.session_expires_at);
  return parseSqliteUtc(row.created_at) + CLI_SESSION_TTL_SECONDS * 1000;
}

/**
 * Seconds an access token issued now may live: one hour, but never past the
 * end of the sign-in. Below 1 (or NaN, for an unreadable end) the sign-in has
 * ended.
 */
function accessTokenTtlSeconds(sessionEnd: number, now: number): number {
  return Math.min(CLI_TOKEN_TTL_SECONDS, Math.floor((sessionEnd - now) / 1000));
}

/** True once the client's connection is closed: an answer would reach nobody. */
function clientGone(req: Request): boolean {
  return req.socket.destroyed;
}

function getCliSecret(): string {
  const secret = process.env.CLI_AUTH_SECRET;
  if (!secret) throw new AppError('CLI_AUTH_SECRET environment variable is required for CLI authentication. Generate one with: openssl rand -base64 32', 500);
  return secret;
}

function generateUserCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No I/O/0/1 to avoid confusion
  const left = Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
  const right = Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
  return `${left}-${right}`;
}

function generateDeviceCode(): string {
  return crypto.randomBytes(32).toString('hex');
}

// ─── Endpoints ──────────────────────────────────────────────────────────────

/**
 * POST /api/cli/auth/device-code
 * Generate a device code + user code for CLI login.
 * Public endpoint (rate-limited).
 */
router.post('/device-code', deviceCodeLimiter, asyncHandler(async (_req, res) => {
  const db = getDatabase();
  const deviceCode = generateDeviceCode();
  const userCode = generateUserCode();
  const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_SECONDS * 1000).toISOString();

  // Hash the device code for storage (user code stored plain for lookup)
  const deviceCodeHash = crypto.createHash('sha256').update(deviceCode).digest('hex');

  db.prepare(`
    INSERT INTO cli_auth_codes (device_code_hash, user_code, expires_at)
    VALUES (?, ?, ?)
  `).run(deviceCodeHash, userCode, expiresAt);

  // The address the CLI prints. In OIDC mode the console's one public address
  // (PUBLIC_APP_URL, an origin with no trailing slash), which that mode needs
  // and CORS_ORIGIN may not hold; in Clerk mode the frontend origin as before.
  const config = getAuthConfig();
  const frontendUrl = config.mode === 'oidc' ? config.publicUrl : process.env.CORS_ORIGIN || 'http://localhost:5173';
  const verificationUrl = `${frontendUrl}/cli-auth`;

  res.json({
    success: true,
    data: {
      device_code: deviceCode,
      user_code: userCode,
      verification_url: verificationUrl,
      expires_at: expiresAt,
      poll_interval: 2,
    },
  });
}));

/**
 * POST /api/cli/auth/verify
 * Called from the browser after the user signs in to the console and enters
 * the code. Requires a browser session (Clerk, or an OIDC session cookie with
 * its CSRF token); CLI and API-key credentials cannot approve.
 */
router.post('/verify', requireClerkAuth(), requireUserSession(), validate(VerifyCodeSchema), asyncHandler(async (req, res) => {
  const { user_code } = req.body;

  const auth = (req as any).auth;
  const userId = getUserId(auth);
  const orgId = auth?.orgId ?? auth?.sessionClaims?.org_id ?? auth?.sessionClaims?.metadata?.org_id ?? 'default';
  const role = getUserRole(auth);

  if (!userId) throw new AppError('Could not extract user ID from session', 401);

  const db = getDatabase();

  // First check if this code exists and hasn't expired
  const code = db.prepare(`
    SELECT * FROM cli_auth_codes
    WHERE user_code = ? AND expires_at > ?
  `).get(user_code, new Date().toISOString()) as { device_code_hash: string; user_code: string; expires_at: string; verified_at: string | null; user_id: string | null } | undefined;

  if (!code) {
    throw new AppError('Invalid or expired code', 400);
  }

  // Idempotent: if already verified by this user, return success
  if (code.verified_at && code.user_id) {
    res.json({ success: true, data: { message: 'Code already verified. CLI will be authenticated shortly.' } });
    return;
  }

  // Mark as verified with user info. In OIDC mode the caller's session row is
  // read again in the same write transaction: "Sign out everywhere" may have
  // revoked it while this request waited for the provider, and an approval
  // written after that would hand the CLI a fresh sign-in.
  const sessionCookie = (res.locals.oidcSession as { cookieValue?: string } | undefined)?.cookieValue;
  db.transaction(() => {
    if (sessionCookie !== undefined && !sessionRowIsLive(sessionCookie)) {
      throw new AppError('Not signed in', 401);
    }
    db.prepare(`
      UPDATE cli_auth_codes
      SET verified_at = datetime('now'), user_id = ?, org_id = ?, role = ?
      WHERE user_code = ?
    `).run(userId, orgId || 'default', role || null, user_code);
  }).immediate();

  res.json({ success: true, data: { message: 'Code verified. CLI will be authenticated shortly.' } });
}));

/**
 * POST /api/cli/auth/poll
 * CLI polls this endpoint with the device code until the user verifies.
 * Returns 202 (pending), 200 (verified + token), or 410 (expired).
 */
router.post('/poll', pollLimiter, validate(PollDeviceCodeSchema), asyncHandler(async (req, res) => {
  const { device_code } = req.body;

  const deviceCodeHash = crypto.createHash('sha256').update(device_code).digest('hex');
  const db = getDatabase();

  const code = db.prepare(`
    SELECT * FROM cli_auth_codes WHERE device_code_hash = ?
  `).get(deviceCodeHash) as {
    device_code_hash: string;
    user_code: string;
    expires_at: string;
    verified_at: string | null;
    user_id: string | null;
    org_id: string | null;
    role: string | null;
  } | undefined;

  if (!code) {
    throw new AppError('Unknown device code', 404);
  }

  // Expired
  if (new Date(code.expires_at) < new Date()) {
    // Clean up
    db.prepare('DELETE FROM cli_auth_codes WHERE device_code_hash = ?').run(deviceCodeHash);
    return res.status(410).json({ success: false, error: 'Device code expired' });
  }

  // Not yet verified
  if (!code.verified_at || !code.user_id) {
    return res.status(202).json({ success: false, error: 'authorization_pending' });
  }

  // Verified. The role stored on the code is the one the user had when they
  // approved it; they may have been removed or demoted since, so the token is
  // issued for the user as the identity directory has them now (Clerk, or in
  // OIDC mode the provider's re-check).
  const { role, email, displayName } = await getIdentityDirectory().loadActiveCliUser(code.user_id, code.org_id);
  // The client left during the check: take nothing, so the approved code can
  // still be collected by the next poll. Nobody is there to answer.
  if (clientGone(req)) return;

  const secret = getCliSecret();
  const refreshToken = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const sessionEnd = now + CLI_SESSION_TTL_SECONDS * 1000;
  // The refresh token is good until the sign-in ends.
  const sessionExpiresAt = new Date(sessionEnd).toISOString();
  // Capped like a refresh's, though a new sign-in always has an hour left.
  const ttlSeconds = accessTokenTtlSeconds(sessionEnd, now);
  const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();

  // Signed before the code is taken, so the token's iat is never later than
  // a revocation that lands after the swap; discarded if the swap fails.
  const accessToken = jwt.sign(
    {
      sub: code.user_id,
      org_id: code.org_id,
      role,
      type: 'cli',
    },
    secret,
    {
      expiresIn: ttlSeconds,
      issuer: CLI_TOKEN_ISSUER,
      audience: cliTokenAudience(),
    },
  );

  // A device code is good for one sign-in. The check above waits on the
  // identity directory, so by now another poll of this code may have used it,
  // or the user's CLI sessions may have been ended (which deletes it). Take
  // the code and store the refresh token in one step, and issue nothing
  // unless this request is the one that took it.
  const userId = code.user_id;
  const claimed = db.transaction(() => {
    const taken = db.prepare(`
      DELETE FROM cli_auth_codes
      WHERE device_code_hash = ? AND user_id = ? AND verified_at IS NOT NULL
    `).run(deviceCodeHash, userId);
    if (taken.changes !== 1) return false;
    db.prepare(`
      INSERT OR REPLACE INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at, session_expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      crypto.createHash('sha256').update(refreshToken).digest('hex'),
      userId,
      code.org_id,
      role,
      sessionExpiresAt,
      sessionExpiresAt,
    );
    return true;
  })();
  if (!claimed) {
    // Same answer as any later poll of a code that is gone.
    throw new AppError('Unknown device code', 404);
  }

  res.json({
    success: true,
    data: {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: expiresAt,
      session_expires_at: sessionExpiresAt,
      user_id: code.user_id,
      org_id: code.org_id,
      role,
      email,
      display_name: displayName,
    },
  });
}));

/**
 * POST /api/cli/auth/refresh
 * Refresh a CLI session token using a refresh token.
 */
router.post('/refresh', refreshLimiter, validate(RefreshTokenSchema), asyncHandler(async (req, res) => {
  const { refresh_token } = req.body;

  const tokenHash = crypto.createHash('sha256').update(refresh_token).digest('hex');
  const db = getDatabase();

  const stored = db.prepare(`
    SELECT * FROM cli_refresh_tokens WHERE token_hash = ?
  `).get(tokenHash) as {
    user_id: string;
    org_id: string;
    role: string | null;
    expires_at: string;
    session_expires_at: string | null;
    created_at: string;
  } | undefined;

  if (!stored) {
    throw new AppError('Invalid or expired refresh token', 401);
  }

  // expires_at is a JS ISO string, never datetime('now'). A row whose expiry
  // has passed, or whose sign-in has less than a second left for a token (an
  // unreadable time counts as passed), is of no more use.
  const sessionEnd = sessionEndMs(stored);
  const ended = (at: number) =>
    !(Date.parse(stored.expires_at) > at) || !(accessTokenTtlSeconds(sessionEnd, at) >= 1);
  const refuseEnded = (): never => {
    db.prepare('DELETE FROM cli_refresh_tokens WHERE token_hash = ?').run(tokenHash);
    throw new AppError('Invalid or expired refresh token', 401);
  };
  if (ended(Date.now())) refuseEnded();
  // Carried over unchanged: no refresh moves the end of the sign-in.
  const sessionExpiresAt = stored.session_expires_at != null
    ? stored.session_expires_at
    : new Date(sessionEnd).toISOString();

  // Before extending the session, confirm the user still exists, still belongs
  // to the stored organization, and may sign in; take their role as it is now.
  const { role } = await getIdentityDirectory().loadActiveCliUser(stored.user_id, stored.org_id);
  // The client left during the check (Ctrl-C on a slow check): swap nothing,
  // so its refresh token still works. A new pair sent to a closed connection
  // would end the sign-in.
  if (clientGone(req)) return;

  const secret = getCliSecret();
  // The check above waits on the directory: the sign-in may have ended since.
  const now = Date.now();
  if (ended(now)) refuseEnded();
  // The last token of a sign-in ends with it.
  const ttlSeconds = accessTokenTtlSeconds(sessionEnd, now);
  const newExpiresAt = new Date(now + ttlSeconds * 1000).toISOString();
  // Signed before the swap, so the token's iat is never later than a
  // revocation that lands after it; discarded if the swap fails.
  const accessToken = jwt.sign(
    {
      sub: stored.user_id,
      org_id: stored.org_id,
      role,
      type: 'cli',
    },
    secret,
    {
      expiresIn: ttlSeconds,
      issuer: CLI_TOKEN_ISSUER,
      audience: cliTokenAudience(),
    },
  );

  // A refresh token is good for one refresh. The check above waits on the
  // identity directory, so by now another refresh of this token may have used
  // it, or the user's CLI sessions may have been ended (which deletes it).
  // Take the old row and store the new one in one step, and issue nothing
  // unless this request is the one that took it.
  const newRefreshToken = crypto.randomBytes(32).toString('hex');
  const rotated = db.transaction(() => {
    const taken = db.prepare('DELETE FROM cli_refresh_tokens WHERE token_hash = ?').run(tokenHash);
    if (taken.changes !== 1) return false;
    db.prepare(`
      INSERT INTO cli_refresh_tokens (token_hash, user_id, org_id, role, expires_at, session_expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      crypto.createHash('sha256').update(newRefreshToken).digest('hex'),
      stored.user_id,
      stored.org_id,
      role,
      sessionExpiresAt,
      sessionExpiresAt,
    );
    return true;
  })();
  if (!rotated) {
    // Same answer as a refresh token that is gone.
    throw new AppError('Invalid or expired refresh token', 401);
  }

  res.json({
    success: true,
    data: {
      access_token: accessToken,
      refresh_token: newRefreshToken,
      expires_at: newExpiresAt,
      session_expires_at: sessionExpiresAt,
    },
  });
}));

/**
 * POST /api/cli/auth/logout
 * End one CLI sign-in: the one the given refresh token belongs to. Holding the
 * refresh token is the proof, as for /refresh. The answer is the same whether
 * or not the token was stored, so it cannot be used to tell which are live.
 * The user's other CLI sign-ins are untouched (cli_session_revocations would
 * end them all), so an access token already issued for this sign-in stays
 * valid until it expires, at most an hour.
 */
router.post('/logout', logoutLimiter, validate(RefreshTokenSchema), (req, res) => {
  const { refresh_token } = req.body as { refresh_token: string };
  const tokenHash = crypto.createHash('sha256').update(refresh_token).digest('hex');
  getDatabase().prepare('DELETE FROM cli_refresh_tokens WHERE token_hash = ?').run(tokenHash);
  res.json({ success: true });
});

export default router;
