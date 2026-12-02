/**
 * Token persistence — stores CLI auth tokens in ~/.achilles/auth.json.
 * Tokens are stored as plain JSON (file permissions 0600 restrict access).
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, renameSync, chmodSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { randomBytes } from 'crypto';
import { CONFIG_DIR, TOKEN_REFRESH_MARGIN_MS } from '../config/constants.js';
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

export function loadTokens(): StoredTokens | null {
  const authFile = getAuthFilePath();
  if (!existsSync(authFile)) return null;
  try {
    const raw = readFileSync(authFile, 'utf-8');
    return JSON.parse(raw) as StoredTokens;
  } catch {
    return null;
  }
}

export function saveTokens(tokens: StoredTokens): void {
  ensureDir();
  const authFile = getAuthFilePath();
  // The file holds the only copy of a rotating refresh token: write a whole
  // new file beside it and rename it over, so a crash never leaves half a file.
  const tmp = join(dirname(authFile), `.auth-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, authFile);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw err;
  }
}

export function clearTokens(): void {
  const authFile = getAuthFilePath();
  if (existsSync(authFile)) {
    unlinkSync(authFile);
  }
  // A crash between a save's write and its rename can leave a temporary file
  // holding a live token pair.
  const folder = dirname(authFile);
  let names: string[] = [];
  try { names = readdirSync(folder); } catch { /* no folder, nothing left over */ }
  for (const name of names) {
    if (!/^\.auth-.*\.tmp$/.test(name)) continue;
    try { unlinkSync(join(folder, name)); } catch { /* already gone */ }
  }
}

export function isTokenExpired(tokens: StoredTokens): boolean {
  const expiresAt = new Date(tokens.expires_at).getTime();
  return Date.now() >= expiresAt - TOKEN_REFRESH_MARGIN_MS;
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
