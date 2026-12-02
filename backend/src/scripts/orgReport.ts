import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { findOrgKeyedData, countUnscopedRows } from '../services/auth/orgKeyedData.js';

// A read-only report of the organization ids an install holds data for, run by
// the installer inside the backend container. It opens the database itself and
// never through getDatabase(), so no migration runs and no handle is kept.

export interface OrgReportEntry { id: string; rows: number; settings: boolean }
export type OrgReport =
  | { ok: true; organizations: OrgReportEntry[]; unscopedRows: number }
  | { ok: false; error: 'database_unreadable' | 'settings_unreadable' | 'unexpected' };

const SETTINGS_MESSAGE = /^integrations\.json could not be (read|parsed)$/;

export function orgReport(dbPath: string, integrationsFile: string): OrgReport {
  let db: Database.Database | undefined;
  try {
    if (fs.existsSync(dbPath)) {
      try {
        db = new Database(dbPath, { readonly: true, fileMustExist: true });
      } catch {
        return { ok: false, error: 'database_unreadable' };
      }
    } else {
      // No database: only the settings file can name organizations. Use an empty
      // in-memory database so findOrgKeyedData reads (and validates) the settings.
      db = new Database(':memory:');
    }
    let data;
    try {
      data = findOrgKeyedData(db, integrationsFile);
    } catch (err) {
      if (err instanceof Error && SETTINGS_MESSAGE.test(err.message)) {
        return { ok: false, error: 'settings_unreadable' };
      }
      // Not SQLite, a locked file, an unsupported table name: the database could not be queried.
      return { ok: false, error: 'database_unreadable' };
    }
    let unscopedRows: number;
    try {
      unscopedRows = countUnscopedRows(db, data.tables);
    } catch {
      return { ok: false, error: 'database_unreadable' };
    }
    const ids = new Set<string>([...data.rows.keys(), ...data.settingsOrgIds]);
    const organizations = [...ids]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((id) => ({ id, rows: data.rows.get(id) ?? 0, settings: data.settingsOrgIds.includes(id) }));
    return { ok: true, organizations, unscopedRows };
  } catch {
    return { ok: false, error: 'unexpected' };
  } finally {
    try { db?.close(); } catch { /* nothing to report */ }
  }
}

function main(): void {
  const home = path.join(os.homedir(), '.projectachilles');
  let report: OrgReport;
  try {
    report = orgReport(path.join(home, 'agents.db'), path.join(home, 'integrations.json'));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.name : 'Error'}\n`);
    report = { ok: false, error: 'unexpected' };
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = report.ok ? 0 : 1;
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
