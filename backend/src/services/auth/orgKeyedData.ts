import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';

export interface OrgKeyedData {
  /** Organization id to number of rows that carry it (NULL and "default" left out). */
  rows: ReadonlyMap<string, number>;
  /** Ids that have a non-empty section under `orgs` in integrations.json. */
  settingsOrgIds: readonly string[];
  /** Tables the database says have an org_id column. */
  tables: readonly string[];
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function defaultIntegrationsFile(): string {
  return path.join(os.homedir(), '.projectachilles', 'integrations.json');
}

/** Ids of the non-empty sections under `orgs`. The file is only inspected for those keys. */
function readSettingsOrgIds(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('integrations.json could not be read');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('integrations.json could not be parsed');
  }
  const orgs = (parsed as { orgs?: unknown } | null)?.orgs;
  if (!orgs || typeof orgs !== 'object' || Array.isArray(orgs)) return [];
  return Object.entries(orgs as Record<string, unknown>)
    // "default" is no organization here, as it is not in the rows.
    .filter(([id, section]) =>
      id !== 'default' && section !== null && typeof section === 'object' && Object.keys(section as object).length > 0)
    .map(([id]) => id)
    .sort();
}

/** Throws when integrations.json exists and cannot be parsed. */
export function findOrgKeyedData(db: Database.Database, integrationsFile?: string): OrgKeyedData {
  const tableNames = (db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).all() as { name: string }[])
    .map((r) => r.name)
    .sort();

  const tables: string[] = [];
  const totals = new Map<string, number>();
  for (const table of tableNames) {
    const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as { name: string }[];
    // SQLite column names are not case-sensitive, so ORG_ID is the same column.
    const column = columns.find((c) => c.name.toLowerCase() === 'org_id')?.name;
    if (column === undefined) continue;
    // Never skipped: a table left out would read as "no data". The name goes into SQL text.
    if (!IDENTIFIER.test(table)) throw new Error(`table name not supported: ${JSON.stringify(table)}`);
    tables.push(table);
    const col = quoteIdentifier(column);
    const counts = db.prepare(
      `SELECT CAST(${col} AS TEXT) AS id, COUNT(*) AS n FROM ${quoteIdentifier(table)} ` +
      `WHERE ${col} IS NOT NULL AND CAST(${col} AS TEXT) <> 'default' GROUP BY CAST(${col} AS TEXT)`,
    ).all() as { id: string; n: number }[];
    for (const { id, n } of counts) totals.set(id, (totals.get(id) ?? 0) + n);
  }

  const rows = new Map([...totals].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const settingsOrgIds = readSettingsOrgIds(integrationsFile ?? defaultIntegrationsFile());
  return { rows, settingsOrgIds, tables };
}

/** Rows whose org_id is NULL or "default", across the tables `findOrgKeyedData` reported. */
export function countUnscopedRows(db: Database.Database, tables: readonly string[]): number {
  let total = 0;
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as { name: string }[];
    const column = columns.find((c) => c.name.toLowerCase() === 'org_id')?.name;
    if (column === undefined) continue;
    const col = quoteIdentifier(column);
    const row = db.prepare(
      `SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)} WHERE ${col} IS NULL OR CAST(${col} AS TEXT) = 'default'`,
    ).get() as { n: number };
    total += row.n;
  }
  return total;
}

// An empty id is shown as "" so the operator can see it.
function showId(id: string): string {
  return id === '' ? '""' : id;
}

const EMPTY_ID_NOTE =
  ' Rows with an empty organization id must be corrected in the database, because OIDC_ORG_ID cannot name them.';

function describeIds(data: OrgKeyedData, skip?: string): string[] {
  const out: string[] = [];
  for (const [id, n] of data.rows) {
    if (id !== skip) out.push(`${showId(id)} (${n} ${n === 1 ? 'row' : 'rows'})`);
  }
  for (const id of data.settingsOrgIds) {
    if (id !== skip && !data.rows.has(id)) out.push(`${showId(id)} (settings)`);
  }
  return out;
}

/** Decides whether OIDC start-up must refuse, or warn, given what the install already stores. */
export function oidcOrgVerdict(
  data: OrgKeyedData,
  oidcOrgId: string | undefined,
): { refuse: string | null; warn: string | null } {
  if (!oidcOrgId) {
    const ids = describeIds(data);
    if (ids.length === 0) return { refuse: null, warn: null };
    return {
      refuse:
        `This install already stores data under organization ids: ${ids.join(', ')}. ` +
        'OIDC sign-in would hide it. Set OIDC_ORG_ID to the id that should keep it.' +
        (data.rows.has('') ? EMPTY_ID_NOTE : ''),
      warn: null,
    };
  }
  const others = describeIds(data, oidcOrgId);
  if (others.length === 0) return { refuse: null, warn: null };
  return {
    refuse: null,
    warn: `Data is stored under organization ids other than OIDC_ORG_ID (${oidcOrgId}) and will not be visible: ${others.join(', ')}.` +
      (others.some((o) => o.startsWith('""')) ? EMPTY_ID_NOTE : ''),
  };
}
