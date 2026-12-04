import type Database from 'better-sqlite3';

/** What still refers to tests no library source lists. Reported only, never changed. */
export interface MissingReport {
  schedules: Array<{ id: string; name: string | null; status: 'active' | 'paused'; testUuid: string; testName: string }>;
  campaigns: Array<{ id: string; name: string; missingTestUuids: string[] }>;
  builds: string[];
}

/** A bundle control id (`<uuid>::<control>`) is judged by its bundle uuid. */
const baseUuid = (id: string): string => id.split('::')[0];

export function findMissingReferences(
  db: Database.Database,
  indexed: ReadonlySet<string>,
  builtUuids: readonly string[],
  orgId: string | undefined,
): MissingReport {
  const scheduleRows = (orgId !== undefined
    ? db.prepare(`SELECT id, name, status, test_uuid, test_name FROM schedules WHERE status IN ('active','paused') AND org_id = ? ORDER BY created_at, rowid`).all(orgId)
    : db.prepare(`SELECT id, name, status, test_uuid, test_name FROM schedules WHERE status IN ('active','paused') ORDER BY created_at, rowid`).all()
  ) as Array<{ id: string; name: string | null; status: 'active' | 'paused'; test_uuid: string; test_name: string }>;

  const schedules = scheduleRows
    .filter(r => !indexed.has(baseUuid(r.test_uuid)))
    .map(r => ({ id: r.id, name: r.name, status: r.status, testUuid: r.test_uuid, testName: r.test_name }));

  // Own SQL, as listCampaignRows: listCampaigns would query Elasticsearch per campaign.
  const campaignRows = (orgId !== undefined
    ? db.prepare('SELECT id, name, test_uuids FROM campaigns WHERE org_id = ? ORDER BY created_at DESC, rowid DESC').all(orgId)
    : db.prepare('SELECT id, name, test_uuids FROM campaigns ORDER BY created_at DESC, rowid DESC').all()
  ) as Array<{ id: string; name: string; test_uuids: string }>;

  const campaigns: MissingReport['campaigns'] = [];
  for (const row of campaignRows) {
    let ids: unknown;
    try { ids = JSON.parse(row.test_uuids); } catch { continue; }
    if (!Array.isArray(ids)) continue;
    const missing = ids.filter((x): x is string => typeof x === 'string' && !indexed.has(baseUuid(x)));
    if (missing.length > 0) campaigns.push({ id: row.id, name: row.name, missingTestUuids: [...new Set(missing)] });
  }

  return { schedules, campaigns, builds: builtUuids.filter(u => !indexed.has(u)) };
}

/** One start-up / after-sync line; never throws. */
export function logMissingReferences(
  db: Database.Database | (() => Database.Database),
  indexed: ReadonlySet<string> | (() => ReadonlySet<string>),
  builtUuids: readonly string[] | (() => readonly string[]),
): void {
  try {
    const r = findMissingReferences(
      typeof db === 'function' ? db() : db,
      typeof indexed === 'function' ? indexed() : indexed,
      typeof builtUuids === 'function' ? builtUuids() : builtUuids,
      undefined,
    );
    if (r.schedules.length + r.campaigns.length + r.builds.length > 0) {
      console.log('[library] Not in the library: %d schedules, %d campaigns, %d builds',
        r.schedules.length, r.campaigns.length, r.builds.length);
    }
  } catch (err) {
    console.warn('[library] Could not check for references to missing tests: %s', err instanceof Error ? err.message : 'unknown error');
  }
}
