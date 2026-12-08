/**
 * Token persistence — stores CLI auth tokens in ~/.achilles/auth.json.
 * Tokens are stored as plain JSON (file permissions 0600 restrict access).
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, renameSync, chmodSync, readdirSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { randomBytes } from 'crypto';
import { CONFIG_DIR, TOKEN_REFRESH_MARGIN_MS, LAST_TOKEN_MARGIN_MS, LAST_TOKEN_SLACK_MS } from '../config/constants.js';
import { getAuthFilePath } from '../config/store.js';

export interface StoredTokens {
  access_token: string;
  refresh_token?: string;
  expires_at: string;
  /** When the sign-in itself ends (refreshing cannot extend it). Absent from older servers. */
  session_expires_at?: string;
  user_id: string;
  org_id: string;
  role?: string;
  email?: string;
  display_name?: string;
  issued_at: string;
}

function ensureDir(): void {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
}

/**
 * The stored sign-in, or null when there is no file or it cannot be read or
 * parsed. `authFile` defaults to the active profile's file.
 */
export function loadTokens(authFile: string = getAuthFilePath()): StoredTokens | null {
  if (!existsSync(authFile)) return null;
  try {
    const raw = readFileSync(authFile, 'utf-8');
    return JSON.parse(raw) as StoredTokens;
  } catch {
    return null;
  }
}

/** Rename errors a Windows on-access scanner causes while it holds the new file. */
const RENAME_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRIES = 5;
const RENAME_RETRY_PAUSE_MS = 40;

/** A synchronous pause that works under both Bun and Node. */
function pauseSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_RETRIES || !code || !RENAME_BUSY.has(code)) throw err;
      pauseSync(RENAME_RETRY_PAUSE_MS);
    }
  }
}

export function saveTokens(tokens: StoredTokens, authFile: string = getAuthFilePath()): void {
  ensureDir();
  const data = JSON.stringify(tokens, null, 2);
  // The file holds the only copy of a rotating refresh token: write a whole
  // new file beside it and rename it over, so a crash never leaves half a file.
  const tmp = join(dirname(authFile), `.auth-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  const removeTmp = () => { try { unlinkSync(tmp); } catch { /* never created, or renamed */ } };
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    chmodSync(tmp, 0o600);
  } catch (err) {
    removeTmp();
    throw err;
  }
  try {
    renameWithRetry(tmp, authFile);
    // Each save also clears what an earlier crashed save left, so a leftover
    // never depends on a logout coming along.
    removeLeftoverTmp(dirname(authFile));
    return;
  } catch {
    // Losing these tokens would lose the sign-in (the old refresh token is
    // spent): write the real file in place rather than give up.
  }
  try {
    writeFileSync(authFile, data, { mode: 0o600 });
    chmodSync(authFile, 0o600);
  } finally {
    removeTmp();
  }
}

/**
 * A temporary file younger than this whose writer is still running may be
 * another terminal's save in progress.
 */
const STALE_TMP_MS = 60_000;

/**
 * Whether the process that named a temporary file (`.auth-<pid>-…`) is still
 * running. A crash between a save's write and its rename leaves a fresh file
 * whose writer is gone: that one holds a live token pair and must go at once,
 * not after 60 seconds, since nothing may come back for it later.
 */
function writerRunning(name: string): boolean {
  const m = /^\.auth-(\d+)-/.exec(name);
  if (!m) return false;
  const pid = Number(m[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes temporary token files left by a save that never finished. */
function removeLeftoverTmp(folder: string): void {
  let names: string[] = [];
  try { names = readdirSync(folder); } catch { return; /* no folder, nothing left over */ }
  for (const name of names) {
    if (!/^\.auth-.*\.tmp$/.test(name)) continue;
    const path = join(folder, name);
    try {
      if (writerRunning(name) && Date.now() - statSync(path).mtimeMs <= STALE_TMP_MS) continue;
    } catch { continue; /* cannot be read: leave it alone */ }
    try { unlinkSync(path); } catch { /* already gone */ }
  }
}

export function clearTokens(): void {
  const authFile = getAuthFilePath();
  if (existsSync(authFile)) {
    unlinkSync(authFile);
  }
  // A crash between a save's write and its rename can leave a temporary file
  // holding a live token pair.
  removeLeftoverTmp(dirname(authFile));
}

/** The last access token of the sign-in: it ends with the sign-in. */
function isLastToken(tokens: StoredTokens): boolean {
  if (!tokens.session_expires_at) return false;
  return Date.parse(tokens.session_expires_at) - Date.parse(tokens.expires_at) <= LAST_TOKEN_SLACK_MS;
}

export function isTokenExpired(tokens: StoredTokens): boolean {
  const expiresAt = new Date(tokens.expires_at).getTime();
  const margin = isLastToken(tokens) ? LAST_TOKEN_MARGIN_MS : TOKEN_REFRESH_MARGIN_MS;
  return Date.now() >= expiresAt - margin;
}

/**
 * The sign-in has ended, or is so close to its end that no access token the
 * server could still issue would be usable. False when the end is unknown.
 */
export function isSignInEnded(tokens: StoredTokens): boolean {
  if (!tokens.session_expires_at) return false;
  return Date.parse(tokens.session_expires_at) - LAST_TOKEN_MARGIN_MS <= Date.now();
}

export function getAccessToken(): string | null {
  const tokens = loadTokens();
  if (!tokens) return null;
  if (isTokenExpired(tokens)) return null;
  return tokens.access_token;
}

export function getUserInfo(): { userId: string; orgId: string; role?: string; email?: string; displayName?: string } | null {
  const tokens = loadTokens();
  if (!tokens) return null;
  return {
    userId: tokens.user_id,
    orgId: tokens.org_id,
    role: tokens.role,
    email: tokens.email,
    displayName: tokens.display_name,
  };
}
