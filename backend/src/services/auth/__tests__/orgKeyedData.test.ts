import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { createTestDatabase, insertTestAgent, insertTestTask } from '../../../__tests__/helpers/db.js';
import { findOrgKeyedData, oidcOrgVerdict, type OrgKeyedData } from '../orgKeyedData.js';

let db: Database.Database;
let dir: string;
let file: string;
let missingFile: string;

beforeEach(() => {
  db = createTestDatabase();
  dir = mkdtempSync(path.join(tmpdir(), 'org-keyed-'));
  file = path.join(dir, 'integrations.json');
  missingFile = path.join(dir, 'absent.json');
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('findOrgKeyedData', () => {
  it('finds every table with an org_id column', () => {
    // A new organization column must be looked at here before this list changes.
    expect(findOrgKeyedData(db, missingFile).tables).toEqual([
      'agents', 'api_keys', 'campaign_runs', 'campaigns', 'cli_auth_codes', 'cli_refresh_tokens',
      'deleted_tasks', 'enrollment_tokens', 'notice_digests', 'run_notices',
      // Run readings: each row carries the organization of the task it reads, so it is that organization's data.
      'run_proposal_reviews', 'run_reading_queue', 'run_readings', 'run_verdict_overrides',
      'schedules', 'tasks',
    ]);
  });

  it('counts rows per organization and ignores NULL and "default"', () => {
    insertTestAgent(db, { id: 'a1', org_id: 'org_A' });
    insertTestAgent(db, { id: 'a2', org_id: 'default' });
    insertTestTask(db, { id: 't1', agent_id: 'a1', org_id: 'org_A' });
    insertTestTask(db, { id: 't2', agent_id: 'a1', org_id: 'org_B' });
    expect([...findOrgKeyedData(db, missingFile).rows]).toEqual([['org_A', 2], ['org_B', 1]]);
  });

  it('reads the orgs sections of integrations.json', () => {
    writeFileSync(file, JSON.stringify({ orgs: { org_A: { alerts: {} }, org_C: {} } }));
    expect(findOrgKeyedData(db, file).settingsOrgIds).toEqual(['org_A']); // an empty section is no data
  });

  it('does not count an orgs.default section as an organization', () => {
    writeFileSync(file, JSON.stringify({ orgs: { default: { alerts: {} }, org_A: { alerts: {} } } }));
    expect(findOrgKeyedData(db, file).settingsOrgIds).toEqual(['org_A']);
  });

  it('throws on a table with an org_id column whose name is not a plain identifier', () => {
    db.exec('CREATE TABLE "agents-v2" (org_id TEXT)');
    expect(() => findOrgKeyedData(db, missingFile)).toThrow('table name not supported');
  });

  it('throws on an odd table name that holds a quote', () => {
    db.exec('CREATE TABLE "my ""t"" x" (org_id TEXT)');
    expect(() => findOrgKeyedData(db, missingFile)).toThrow('table name not supported');
  });

  it('ignores an odd table name that has no org_id column', () => {
    db.exec('CREATE TABLE "other-table" (id TEXT)');
    expect(() => findOrgKeyedData(db, missingFile)).not.toThrow();
  });

  it('counts an empty org_id under the empty id', () => {
    insertTestAgent(db, { id: 'a1', org_id: '' });
    expect([...findOrgKeyedData(db, missingFile).rows]).toEqual([['', 1]]);
  });

  it('reads a numeric org_id as text and groups it with the same text', () => {
    // A column with no declared type keeps the number as a number.
    db.exec("CREATE TABLE loose (org_id); INSERT INTO loose VALUES (42), ('42')");
    insertTestAgent(db, { id: 'n2', org_id: '42' });
    expect([...findOrgKeyedData(db, missingFile).rows]).toEqual([['42', 3]]);
  });

  it('finds an org_id column whatever its case, and counts its rows', () => {
    db.exec("CREATE TABLE upper_case (ORG_ID TEXT); INSERT INTO upper_case VALUES ('org_U'), ('default'), (NULL)");
    const found = findOrgKeyedData(db, missingFile);
    expect(found.tables).toContain('upper_case');
    expect([...found.rows]).toEqual([['org_U', 1]]);
  });

  it('finds no data in a missing settings file', () => {
    expect(findOrgKeyedData(db, missingFile).settingsOrgIds).toEqual([]);
  });

  it('throws on a settings file it cannot parse, without quoting its content', () => {
    writeFileSync(file, '{ not json SECRET-VALUE');
    let message = '';
    try { findOrgKeyedData(db, file); } catch (e) { message = (e as Error).message; }
    expect(message).toContain('integrations.json');
    expect(message).not.toContain('SECRET-VALUE');
  });
});

const data = (rows: [string, number][], settings: string[] = []): OrgKeyedData =>
  ({ rows: new Map(rows), settingsOrgIds: settings, tables: [] });

describe('oidcOrgVerdict', () => {
  it('refuses data without OIDC_ORG_ID and names the ids with their counts', () => {
    const v = oidcOrgVerdict(data([['org_A', 12]], ['org_B']), undefined);
    expect(v.refuse).toContain('org_A (12 rows)');
    expect(v.refuse).toContain('org_B (settings)');
    expect(v.refuse).toContain('OIDC_ORG_ID');
  });

  it('lists an id found in rows and settings once, with its row count', () => {
    const v = oidcOrgVerdict(data([['org_A', 1]], ['org_A']), undefined);
    expect(v.refuse).toContain('org_A (1 row)');
    expect(v.refuse).not.toContain('(settings)');
  });

  it('is silent with no data, or with data only under OIDC_ORG_ID', () => {
    expect(oidcOrgVerdict(data([]), undefined)).toEqual({ refuse: null, warn: null });
    expect(oidcOrgVerdict(data([['org_A', 3]]), 'org_A')).toEqual({ refuse: null, warn: null });
  });

  it('shows an empty id visibly and says it must be corrected in the database', () => {
    const v = oidcOrgVerdict(data([['', 3]]), undefined);
    expect(v.refuse).toContain('"" (3 rows)');
    expect(v.refuse).toContain('empty organization id');
    expect(v.refuse).toContain('corrected in the database');
  });

  it('warns about an empty id even when OIDC_ORG_ID is set', () => {
    const v = oidcOrgVerdict(data([['', 3]]), 'org_A');
    expect(v.warn).toContain('"" (3 rows)');
    expect(v.warn).toContain('empty organization id');
  });

  it('warns about data under another id', () =>
    expect(oidcOrgVerdict(data([['org_A', 3], ['org_B', 1]]), 'org_A').warn).toContain('org_B (1 row)'));

  it('warns about settings under another id', () =>
    expect(oidcOrgVerdict(data([], ['org_B']), 'org_A').warn).toContain('org_B (settings)'));
});
