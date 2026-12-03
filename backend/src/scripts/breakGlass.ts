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
  endBreakGlassSessions,
} from '../services/auth/breakGlass.js';

// Makes a one-time break-glass link, or with `--end` ends every break-glass
// session and cancels the links not yet opened. Run inside the backend
// container (it reads only the container's environment). It opens the
// database itself and never through getDatabase(), so no migration runs. The
// token appears only in the one line written to standard output; the log line
// it hands to the sink names the expiry or the counts, never the token.

type Failure = 'not_oidc' | 'not_ready' | 'database_unreadable' | 'unexpected';

export type BreakGlassAnswer =
  | { ok: true; url: string; expiresAt: string; sessionMinutes: number }
  | { ok: false; error: Failure };

export type EndAnswer =
  | { ok: true; ended: number; linksCancelled: number }
  | { ok: false; error: Failure };

// The public URL when the install signs in with OIDC, else why not.
function oidcPublicUrl(env: NodeJS.ProcessEnv): { ok: true; publicUrl: string } | { ok: false; error: Failure } {
  try {
    const config = loadAuthConfig(env);
    if (config.mode !== 'oidc') return { ok: false, error: 'not_oidc' };
    return { ok: true, publicUrl: config.publicUrl.replace(/\/+$/, '') };
  } catch {
    // Settings the backend itself would refuse; a wrong AUTH_MODE is not OIDC.
    try {
      if (authMode(env) !== 'oidc') return { ok: false, error: 'not_oidc' };
    } catch {
      return { ok: false, error: 'not_oidc' };
    }
    return { ok: false, error: 'unexpected' };
  }
}

// Opens the existing database file (never creates one), runs `work`, closes it.
function withDatabase<T>(dbPath: string, work: (db: Database.Database) => T): { ok: true; value: T } | { ok: false; error: Failure } {
  let db: Database.Database | undefined;
  try {
    try {
      db = new Database(dbPath, { fileMustExist: true });
      db.pragma('busy_timeout = 5000');
    } catch {
      return { ok: false, error: 'database_unreadable' };
    }
    try {
      return { ok: true, value: work(db) };
    } catch (err) {
      if (err instanceof BreakGlassNotReadyError) return { ok: false, error: 'not_ready' };
      const code = (err as { code?: unknown }).code;
      if (code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT') return { ok: false, error: 'database_unreadable' };
      return { ok: false, error: 'unexpected' };
    }
  } finally {
    try { db?.close(); } catch { /* nothing to report */ }
  }
}

// The log is a courtesy: a sink that fails never fails the command.
function tryLog(logLine: (line: string) => void, line: string): void {
  try {
    logLine(line);
  } catch { /* nothing to report */ }
}

export function breakGlassLink(
  env: NodeJS.ProcessEnv,
  dbPath: string,
  now: Date,
  logLine: (line: string) => void,
): BreakGlassAnswer {
  const mode = oidcPublicUrl(env);
  if (!mode.ok) return mode;
  const created = withDatabase(dbPath, (db) => createBreakGlassToken(db, now));
  if (!created.ok) return created;
  tryLog(logLine, `[auth] Break-glass link created (valid until ${created.value.expiresAt})`);
  return {
    ok: true,
    url: `${mode.publicUrl}/api/auth/break-glass?t=${created.value.token}`,
    expiresAt: created.value.expiresAt,
    sessionMinutes: BREAK_GLASS_SESSION_MINUTES,
  };
}

/** `--end`: ends every open break-glass session and cancels every link not yet opened. */
export function endBreakGlass(
  env: NodeJS.ProcessEnv,
  dbPath: string,
  now: Date,
  logLine: (line: string) => void,
): EndAnswer {
  const mode = oidcPublicUrl(env);
  if (!mode.ok) return mode;
  const done = withDatabase(dbPath, (db) => endBreakGlassSessions(db, now));
  if (!done.ok) return done;
  const { ended, linksCancelled } = done.value;
  tryLog(logLine, `[auth] Break-glass sessions ended from the server (${ended} sessions, ${linksCancelled} unused links)`);
  return { ok: true, ended, linksCancelled };
}

// The container's main process writes its log to its standard error, which
// `docker compose logs` shows. Outside a container this may be anything.
// ACHILLES_BREAK_GLASS_LOG, when set, names another file (the tests use it).
function containerLog(line: string): void {
  try {
    fs.appendFileSync(process.env.ACHILLES_BREAK_GLASS_LOG || '/proc/1/fd/2', `${line}\n`);
  } catch { /* not a container, or not writable */ }
}

function main(): void {
  const args = process.argv.slice(2);
  const dbPath = path.join(os.homedir(), '.projectachilles', 'agents.db');
  let answer: BreakGlassAnswer | EndAnswer | { ok: false; error: 'usage' };
  if (args.length > 1 || (args.length === 1 && args[0] !== '--end')) {
    answer = { ok: false, error: 'usage' };
  } else {
    try {
      answer = args.length === 1
        ? endBreakGlass(process.env, dbPath, new Date(), containerLog)
        : breakGlassLink(process.env, dbPath, new Date(), containerLog);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.name : 'Error'}\n`);
      answer = { ok: false, error: 'unexpected' };
    }
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exitCode = answer.ok ? 0 : answer.error === 'usage' ? 2 : 1;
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
