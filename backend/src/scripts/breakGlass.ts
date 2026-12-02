import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { authMode } from '../services/auth/authMode.js';
import { loadAuthConfig } from '../services/auth/authConfig.js';
import {
  BREAK_GLASS_SESSION_MINUTES,
  BreakGlassNotReadyError,
  createBreakGlassToken,
} from '../services/auth/breakGlass.js';

// Makes a one-time break-glass link, run by the installer inside the backend
// container. It opens the database itself and never through getDatabase(), so
// no migration runs. The token appears only in the one line written to standard
// output; the log line it hands to the sink names the expiry, never the token.

export type BreakGlassAnswer =
  | { ok: true; url: string; expiresAt: string; sessionMinutes: number }
  | { ok: false; error: 'not_oidc' | 'not_ready' | 'database_unreadable' | 'unexpected' };

export function breakGlassLink(
  env: NodeJS.ProcessEnv,
  dbPath: string,
  now: Date,
  logLine: (line: string) => void,
): BreakGlassAnswer {
  let publicUrl: string;
  try {
    const config = loadAuthConfig(env);
    if (config.mode !== 'oidc') return { ok: false, error: 'not_oidc' };
    publicUrl = config.publicUrl.replace(/\/+$/, '');
  } catch {
    // Settings the backend itself would refuse; a wrong AUTH_MODE is not OIDC.
    try {
      if (authMode(env) !== 'oidc') return { ok: false, error: 'not_oidc' };
    } catch {
      return { ok: false, error: 'not_oidc' };
    }
    return { ok: false, error: 'unexpected' };
  }

  let db: Database.Database | undefined;
  let created: { token: string; expiresAt: string };
  try {
    try {
      db = new Database(dbPath, { fileMustExist: true });
      db.pragma('busy_timeout = 5000');
    } catch {
      return { ok: false, error: 'database_unreadable' };
    }
    try {
      created = createBreakGlassToken(db, now);
    } catch (err) {
      if (err instanceof BreakGlassNotReadyError) return { ok: false, error: 'not_ready' };
      const code = (err as { code?: unknown }).code;
      if (code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT') return { ok: false, error: 'database_unreadable' };
      return { ok: false, error: 'unexpected' };
    }
  } finally {
    try { db?.close(); } catch { /* nothing to report */ }
  }

  try {
    logLine(`[auth] Break-glass link created (valid until ${created.expiresAt})`);
  } catch { /* the log is a courtesy: never fail the link */ }

  return {
    ok: true,
    url: `${publicUrl}/api/auth/break-glass?t=${created.token}`,
    expiresAt: created.expiresAt,
    sessionMinutes: BREAK_GLASS_SESSION_MINUTES,
  };
}

// The container's main process writes its log to its standard error, which
// `docker compose logs` shows. Outside a container this may be anything.
function containerLog(line: string): void {
  try {
    fs.appendFileSync('/proc/1/fd/2', `${line}\n`);
  } catch { /* not a container, or not writable */ }
}

function main(): void {
  const dbPath = path.join(os.homedir(), '.projectachilles', 'agents.db');
  let answer: BreakGlassAnswer;
  try {
    answer = breakGlassLink(process.env, dbPath, new Date(), containerLog);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.name : 'Error'}\n`);
    answer = { ok: false, error: 'unexpected' };
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exitCode = answer.ok ? 0 : 1;
}

// Node resolves symlinks in import.meta.url but not in argv[1]: compare real paths.
// Never throws at import time (no argv[1], a path that no longer exists).
function isEntryPoint(): boolean {
  try {
    const entry = process.argv[1];
    if (entry === undefined) return false;
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
