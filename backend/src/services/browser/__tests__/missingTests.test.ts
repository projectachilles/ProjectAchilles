import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';
import { findMissingReferences, logMissingReferences } from '../missingTests.js';

let db: Database.Database;

function addSchedule(id: string, orgId: string, uuid: string, status: string, name: string | null = null): void {
  db.prepare(
    `INSERT INTO schedules (id, name, agent_ids, org_id, test_uuid, test_name, binary_name, schedule_type, schedule_config, status, created_by, created_at, updated_at)
     VALUES (?, ?, '[]', ?, ?, ?, 'b.exe', 'daily', '{}', ?, 'u', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
  ).run(id, name, orgId, uuid, `Test ${uuid}`, status);
}

function addCampaign(id: string, orgId: string, name: string, testUuids: string): void {
  db.prepare(
    `INSERT INTO campaigns (id, org_id, name, test_uuids, agent_ids, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, '[]', 'u', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
  ).run(id, orgId, name, testUuids);
}

beforeEach(() => { db = createTestDatabase(); });

describe('findMissingReferences', () => {
  it('lists an active schedule of a test no source has', () => {
    addSchedule('s1', 'o', 'gone', 'active', 'Nightly');
    addSchedule('s2', 'o', 'here', 'paused');
    const r = findMissingReferences(db, new Set(['here']), [], undefined);
    expect(r.schedules).toEqual([{ id: 's1', name: 'Nightly', status: 'active', testUuid: 'gone', testName: 'Test gone' }]);
  });

  it('ignores deleted and completed schedules', () => {
    addSchedule('s1', 'o', 'gone', 'deleted');
    addSchedule('s2', 'o', 'gone', 'completed');
    expect(findMissingReferences(db, new Set(), [], undefined).schedules).toEqual([]);
  });

  it('lists only the missing uuids of a campaign', () => {
    addCampaign('c1', 'o', 'Camp', JSON.stringify(['a', 'b', 'c']));
    addCampaign('c2', 'o', 'Fine', JSON.stringify(['a']));
    addCampaign('c3', 'o', 'Broken', 'not json');
    const r = findMissingReferences(db, new Set(['a']), [], undefined);
    expect(r.campaigns).toEqual([{ id: 'c1', name: 'Camp', missingTestUuids: ['b', 'c'] }]);
  });

  it('compares a bundle control id by its bundle uuid', () => {
    addCampaign('c1', 'o', 'Camp', JSON.stringify(['bundle::CH-1']));
    expect(findMissingReferences(db, new Set(['bundle']), [], undefined).campaigns).toEqual([]);
  });

  it("scopes to the caller's organization", () => {
    addSchedule('s1', 'o1', 'gone', 'active');
    addSchedule('s2', 'o2', 'gone', 'active');
    addCampaign('c1', 'o1', 'A', JSON.stringify(['gone']));
    addCampaign('c2', 'o2', 'B', JSON.stringify(['gone']));
    const r = findMissingReferences(db, new Set(), [], 'o1');
    expect(r.schedules.map(s => s.id)).toEqual(['s1']);
    expect(r.campaigns.map(c => c.id)).toEqual(['c1']);
    expect(findMissingReferences(db, new Set(), [], undefined).schedules).toHaveLength(2);
  });

  it('lists build folders that are not indexed', () => {
    expect(findMissingReferences(db, new Set(['a']), ['a', 'b'], undefined).builds).toEqual(['b']);
  });

  it('nothing is paused or changed', () => {
    addSchedule('s1', 'o', 'gone', 'active');
    addCampaign('c1', 'o', 'A', JSON.stringify(['gone']));
    const snap = () => JSON.stringify([
      db.prepare('SELECT * FROM schedules ORDER BY id').all(),
      db.prepare('SELECT * FROM campaigns ORDER BY id').all(),
    ]);
    const before = snap();
    findMissingReferences(db, new Set(), ['x'], undefined);
    expect(snap()).toBe(before);
  });
});

describe('logMissingReferences', () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { log = vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => vi.restoreAllMocks());

  it('logs counts only when something is missing', () => {
    logMissingReferences(db, new Set(), []);
    expect(log).not.toHaveBeenCalled();
    addSchedule('s1', 'o', 'gone', 'active');
    logMissingReferences(db, new Set(), ['x']);
    expect(log).toHaveBeenCalledWith('[library] Not in the library: %d schedules, %d campaigns, %d builds', 1, 0, 1);
  });

  it('never throws on a database error', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.close();
    expect(() => logMissingReferences(db, new Set(), [])).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });
});
