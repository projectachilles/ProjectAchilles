import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AutoResolveMode } from '../../../types/edr.js';
import type { CortexCredentials, CortexIntegrationSettings, CortexPosturePassResult, CortexPosturePartStatus, CortexRawAlert, CortexSyncState } from '../../../types/cortex.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const URL_A = 'https://api-example.xdr.us.paloaltonetworks.com';
const URL_B = 'https://api-example.xdr.eu.paloaltonetworks.com';

// ── A fake tenant: answers searches from its alerts, 100 a page, count capped ──
type Query = { from: number; to: number; field: 'server_creation_time' | 'creation_time'; offset: number };
interface TenantAlert { arrived: number; created: number; raw: CortexRawAlert }
let tenant: TenantAlert[];
let calls: Array<Query & { api: string }>;
/** Runs before each answer; throw to fail the request. */
let onSearch: (q: Query, api: string) => void;
let usedCreds: CortexCredentials[];
let clients: object[];

function search(q: Query, api: string): { alerts: CortexRawAlert[]; total: number } {
  calls.push({ ...q, api });
  onSearch(q, api);
  const hits = tenant
    .filter((a) => {
      const t = q.field === 'server_creation_time' ? a.arrived : a.created;
      return t >= q.from && t <= q.to;
    })
    .sort((a, b) => a.created - b.created);
  return { alerts: hits.slice(q.offset, q.offset + 100).map((a) => a.raw), total: Math.min(hits.length, 9_999) };
}

vi.mock('../cortex-client.js', async (importActual) => ({
  ...await importActual<typeof import('../cortex-client.js')>(),
  CortexClient: class {
    constructor(creds: CortexCredentials) { usedCreds.push(creds); clients.push(this); }
    searchAlerts = async (q: Query, api = 'v2') => search(q, api);
  },
}));

// ── Settings ──
let settings: Partial<CortexIntegrationSettings> | null;
let state: CortexSyncState;
let autoResolveMode: AutoResolveMode;
const CHECKPOINT_KEYS = ['last_alert_sync', 'last_reread', 'last_long_reread', 'sync_version', 'time_field', 'alerts_api', 'synced_api_url', 'duplicate_alerts', 'duplicate_alerts_at', 'last_posture_sync'] as const;
vi.mock('../../integrations/settings.js', () => ({
  IntegrationsSettingsService: class {
    getCortexSettings = () => settings;
    getCortexCredentials = () => settings && { api_url: settings.api_url, api_key_id: '7', api_key: settings.api_key, key_type: 'advanced', permission_mode: settings.permission_mode ?? 'read_only' };
    getCortexAutoResolveMode = () => autoResolveMode;
    getCortexSyncState = () => ({ ...state });
    saveCortexSyncState = (s: CortexSyncState) => { Object.assign(state, JSON.parse(JSON.stringify(s))); };
    resetCortexSyncState = () => { for (const k of CHECKPOINT_KEYS) delete state[k]; };
  },
}));

// ── Elasticsearch: partial updates merge into the stored documents ──
let store: Map<string, Record<string, unknown>>;
interface BulkResponse { errors: boolean; items: unknown[] }
function applyBulk({ operations }: { operations: Array<Record<string, unknown>> }): BulkResponse {
  for (let i = 0; i < operations.length; i += 2) {
    const { _index, _id } = operations[i].update as { _index: string; _id: string };
    expect(_index).toBe('achilles-cortex');
    expect(operations[i + 1].doc_as_upsert).toBe(true);
    store.set(_id, { ...store.get(_id), ...(operations[i + 1].doc as object) });
  }
  return { errors: false, items: [] };
}
const mockBulk = vi.fn(async (req: { operations: Array<Record<string, unknown>> }) => applyBulk(req));
const mockSearch = vi.fn(async (_req: unknown) => {
  const dates = [...store.values()].map((d) => Date.parse(String(d.created_at))).filter((n) => !Number.isNaN(n));
  return { aggregations: { oldest: { value: dates.length ? Math.min(...dates) : null } } };
});
vi.mock('../index-management.js', () => ({ CORTEX_INDEX: 'achilles-cortex', ensureCortexIndex: () => mockEnsureIndex() }));
const mockEnsureIndex = vi.fn(async () => undefined);
vi.mock('../../analytics/settings.js', () => ({
  SettingsService: class { getSettings = () => ({ configured: true, indexPattern: 'achilles-results-*' }); },
}));
vi.mock('../../analytics/client.js', () => ({ createEsClient: () => ({ bulk: mockBulk, search: mockSearch }) }));

// ── Passes after the alerts ──
const order: string[] = [];
const mockEnrichment = vi.fn(async (_opts: unknown) => { order.push('enrichment'); return { scanned: 1, errors: [] as string[] }; });
const enrichmentCtor = vi.fn();
vi.mock('../enrichment.service.js', () => ({
  CortexEnrichmentService: class {
    constructor(...args: unknown[]) { enrichmentCtor(...args); }
    runEnrichmentPass = mockEnrichment;
  },
}));
const autoResolved = (mode: AutoResolveMode) => ({ mode, candidates: 0, patched: 0, wouldPatch: 0, skipped: 0, errors: [] as string[], durationMs: 0 });
const mockAutoResolve = vi.fn(async (mode: AutoResolveMode) => { order.push('autoResolve'); return autoResolved(mode); });
const autoResolveCtor = vi.fn();
let mayWriteNow: () => boolean;
vi.mock('../auto-resolve.service.js', () => ({
  CortexAutoResolveService: class {
    constructor(private es: unknown, private client: unknown, private mode: AutoResolveMode, private url: string, private api: string, mayWrite: () => boolean) {
      mayWriteNow = mayWrite;
      autoResolveCtor(this.es, this.client, this.mode, this.url, this.api);
    }
    runAutoResolvePass = () => mockAutoResolve(this.mode);
  },
}));
const mockAgentKill = vi.fn(async () => { order.push('agentKill'); return { candidates: 0, reconciled: 0, vendorsAdded: 0, errors: [] as string[] }; });
vi.mock('../../edr/agent-kill-reconcile.service.js', () => ({
  runAgentKillReconciliation: () => mockAgentKill(),
  failedAgentKillPass: (err: Error) => ({ candidates: 0, reconciled: 0, vendorsAdded: 0, errors: [err.message] }),
}));
const mockLaunchBlock = vi.fn(async () => { order.push('launchBlock'); return { evidenceAlerts: 0, candidates: 0, resolved: 0, errors: [] as string[] }; });
vi.mock('../../edr/launch-block-reconcile.service.js', () => ({
  runLaunchBlockReconciliation: () => mockLaunchBlock(),
  failedLaunchBlockPass: (err: Error) => ({ evidenceAlerts: 0, candidates: 0, resolved: 0, errors: [err.message] }),
}));

const posturePass = (state: CortexPosturePartStatus['state'], over: Partial<CortexPosturePassResult> = {}): CortexPosturePassResult => {
  const part = { state, count: null, at: iso(NOW) };
  return { parts: { endpoints: part, profiles: part, prevention_rules: part, legacy_exceptions: part }, protectionScore: null, durationMs: 0, ...over };
};
const mockPosture = vi.fn(async (_stillWanted: () => boolean) => { order.push('posture'); return posturePass('ok'); });
const postureCtor = vi.fn();
vi.mock('../posture.service.js', () => ({
  CORTEX_POSTURE_INTERVAL_MS: 6 * 60 * 60 * 1000,
  CortexPostureService: class {
    constructor(...args: unknown[]) { postureCtor(...args); }
    runPosturePass = mockPosture;
  },
}));

const { CortexApiError } = await import('../cortex-client.js');
const { CortexSyncService, CORTEX_SYNC_VERSION, fetchWindow } = await import('../sync.service.js');
const { cortexDocId, cortexTenantKey } = await import('../normalize.js');
const { CORTEX_RULE_REVISION } = await import('../defaults.js');

/** The `_id` an alert is stored under. */
const docId = (alertId: string, url = URL_A) => cortexDocId(url, alertId);

const httpError = (status: number, message = `HTTP ${status}`) => new CortexApiError(message, status, '');

/** Add an alert to the tenant: detected at `created`, reaching Cortex at `arrived`. */
function addAlert(id: string, created: number, extra: CortexRawAlert = {}, arrived = created): TenantAlert {
  const alert = {
    arrived, created,
    raw: { alert_id: id, detection_timestamp: created, host_name: 'WIN-HOST-01', source: 'XDR Agent', action: 'DETECTED', name: 'Example', ...extra },
  };
  tenant.push(alert);
  return alert;
}

/** The state after a clean sync `ago` ms before now. */
const synced = (ago: number, extra: CortexSyncState = {}): CortexSyncState => ({
  last_alert_sync: iso(NOW - ago), last_reread: iso(NOW - ago), sync_version: CORTEX_SYNC_VERSION,
  time_field: 'server_creation_time', alerts_api: 'v2', synced_api_url: URL_A, last_posture_sync: iso(NOW - ago), ...extra,
});
/** The state after a first run whose alert read failed: no checkpoint, but the posture pass, which needs no alerts, ran. */
const ONLY_POSTURE: CortexSyncState = { last_posture_sync: iso(NOW), synced_api_url: URL_A };
const earliestRead = () => Math.min(...calls.map((c) => c.from));

let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.clearAllMocks();
  mockPosture.mockImplementation(async () => { order.push('posture'); return posturePass('ok'); });
  tenant = [];
  calls = [];
  usedCreds = [];
  clients = [];
  autoResolveMode = 'disabled';
  order.length = 0;
  onSearch = () => {};
  store = new Map();
  settings = { configured: true, api_url: URL_A, api_key: 'example-cortex-api-key', backfill_days: 30, poll_interval_minutes: 5 };
  state = {};
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  warn.mockRestore();
  error.mockRestore();
  log.mockRestore();
});

describe('fetchWindow', () => {
  const client = { searchAlerts: async (q: Query, api = 'v2') => search(q, api) };
  const read = async (from: number, to: number) => {
    const ids: string[] = [];
    const res = await fetchWindow(client, { from, to, field: 'server_creation_time', api: 'v2' }, async (page) => {
      ids.push(...page.map((a) => String(a.alert_id)));
    });
    return { ids, res };
  };

  it('pages to the end', async () => {
    for (let i = 0; i < 250; i++) addAlert(`a${i}`, NOW - DAY + i);
    const { ids, res } = await read(NOW - 2 * DAY, NOW);
    expect(new Set(ids).size).toBe(250);
    expect(res.fetched).toBe(250);
    expect(calls.map((c) => c.offset)).toEqual([0, 100, 200]);
  });

  it('splits a window that reaches the cap, earlier half first, and misses nothing', async () => {
    const from = NOW - 2 * HOUR;
    for (let i = 0; i < 12_000; i++) addAlert(`a${i}`, from + Math.round((i * 2 * HOUR) / 11_999));
    const { ids, res } = await read(from, NOW);
    expect(new Set(ids).size).toBe(12_000);
    // The instant the halves share is no repeat.
    expect(res.duplicates).toBe(0);
    const halves = calls.filter((c) => c.offset === 0).slice(1);
    expect(halves[0].from).toBe(from);
    expect(halves[1].to).toBe(NOW);
    // No instant between the halves is left out.
    expect(halves[1].from).toBeLessThanOrEqual(halves[0].to + 1);
  });

  it('splits when the count reaches the cap while paging', async () => {
    for (let i = 0; i < 9_800; i++) addAlert(`a${i}`, NOW - HOUR + i);
    onSearch = (q) => {
      if (q.offset === 300 && tenant.length === 9_800) for (let i = 0; i < 300; i++) addAlert(`b${i}`, NOW - 10 * MIN + i);
    };
    const { ids } = await read(NOW - HOUR, NOW);
    expect(new Set(ids).size).toBe(10_100);
  });

  it('refuses a one-minute window at the cap', async () => {
    for (let i = 0; i < 9_999; i++) addAlert(`a${i}`, NOW - 30_000);
    await expect(read(NOW - MIN, NOW)).rejects.toThrow('Too many alerts in one minute to read completely');
  });

  it('an empty page before the end is an error, not the end', async () => {
    const short = { searchAlerts: async (q: Query) => (q.offset === 0 ? { alerts: [{ alert_id: '1' }], total: 5 } : { alerts: [], total: 5 }) };
    await expect(fetchWindow(short, { from: 0, to: NOW, field: 'creation_time', api: 'v2' }, async () => {})).rejects.toThrow(/before the end/);
  });
});

describe('CortexSyncService: ranges and storage', () => {
  it('backfills backfill_days on the first run, stores by alert id and saves the checkpoint', async () => {
    addAlert('1', NOW - 29 * DAY);
    addAlert('old', NOW - 31 * DAY);
    const result = await new CortexSyncService().syncAll();
    expect(result.alerts).toEqual({ fetched: 1, synced: 1, filtered: 0, duplicates: 0, errors: [] });
    expect(earliestRead()).toBe(NOW - 30 * DAY);
    expect(calls[0]).toMatchObject({ field: 'server_creation_time', api: 'v2', to: NOW });
    expect([...store.keys()]).toEqual([docId('1')]);
    expect(state).toEqual({
      last_alert_sync: iso(NOW), last_reread: iso(NOW), last_long_reread: iso(NOW), sync_version: CORTEX_SYNC_VERSION,
      time_field: 'server_creation_time', alerts_api: 'v2', synced_api_url: URL_A, last_posture_sync: iso(NOW),
    });
  });

  it('never backfills more than 90 days', async () => {
    settings = { ...settings, backfill_days: 400 };
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 90 * DAY);
  });

  it('the next run starts 30 minutes before the checkpoint', async () => {
    state = synced(5 * MIN);
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 35 * MIN);
    expect(state.last_alert_sync).toBe(iso(NOW));
    expect(state.last_reread).toBe(iso(NOW - 5 * MIN));
  });

  it('reads an alert that reached Cortex late by its arrival, and keeps its detection time', async () => {
    state = synced(5 * MIN);
    addAlert('late', NOW - 10 * DAY, {}, NOW - MIN);
    await new CortexSyncService().syncAll();
    expect(store.get(docId('late'))?.created_at).toBe(iso(NOW - 10 * DAY));
  });

  it('re-reads the last 72 hours once an hour, not before', async () => {
    state = synced(5 * MIN, { last_reread: iso(NOW - 59 * MIN) });
    const svc = new CortexSyncService();
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 35 * MIN);

    vi.setSystemTime(NOW + MIN);
    calls = [];
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 59 * MIN - 72 * HOUR);
    expect(state.last_reread).toBe(iso(NOW + MIN));
  });

  it('a checkpoint older than the re-read is still read from the checkpoint', async () => {
    state = synced(100 * DAY);
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 100 * DAY - 30 * MIN);
  });

  it('after an outage, the re-read covers the 72 hours before the last one: a change made meanwhile arrives', async () => {
    const alert = addAlert('1', NOW - 4 * DAY - 2 * HOUR);
    vi.setSystemTime(NOW - 4 * DAY);
    const svc = new CortexSyncService();
    await svc.syncAll();
    expect(store.get(docId('1'))?.prevention_action).toBeNull();

    alert.raw.action = 'BLOCKED';
    vi.setSystemTime(NOW);
    calls = [];
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 7 * DAY);
    expect(store.get(docId('1'))?.prevention_action).toBe('blocked');
  });

  it('a re-read goes back 90 days at most, and one dated in the future counts as now', async () => {
    state = synced(5 * MIN, { last_reread: iso(NOW - 89 * DAY) });
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 90 * DAY);

    state = synced(5 * MIN, { last_reread: iso(NOW + 5 * DAY) });
    calls = [];
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 72 * HOUR);
  });

  it('a backfill without a checkpoint also covers the oldest stored alert, 90 days back at most', async () => {
    store.set(docId('1'), { created_at: iso(NOW - 50 * DAY) });
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 50 * DAY - 30 * MIN);

    state = {};
    store.set(docId('2'), { created_at: iso(NOW - 200 * DAY) });
    calls = [];
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 90 * DAY);

    state = {};
    store = new Map([[docId('3'), { created_at: iso(NOW - DAY) }]]);
    calls = [];
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 30 * DAY);
  });

  it('a re-read replaces a changed action and status, and never writes f0rtika', async () => {
    const alert = addAlert('1', NOW - DAY, { resolution_status: 'STATUS_010_NEW' });
    const svc = new CortexSyncService();
    await svc.syncAll();
    expect(store.get(docId('1'))).toMatchObject({ prevention_action: null, action_raw: 'DETECTED', status: 'new' });
    store.get(docId('1'))!.f0rtika = { achilles_correlated: true };

    Object.assign(alert.raw, { action: 'BLOCKED', resolution_status: 'STATUS_060_RESOLVED_FALSE_POSITIVE' });
    vi.setSystemTime(NOW + HOUR);
    await svc.syncAll();
    expect(store.get(docId('1'))).toMatchObject({ prevention_action: 'blocked', action_raw: 'BLOCKED', status: 'resolved', f0rtika: { achilles_correlated: true } });
    for (const [req] of mockBulk.mock.calls) {
      for (const op of req.operations) expect(op.doc ?? {}).not.toHaveProperty('f0rtika');
    }

    // And back: an action that no longer blocks clears the prevention.
    alert.raw.action = 'REPORTED';
    vi.setSystemTime(NOW + 2 * HOUR);
    await svc.syncAll();
    expect(store.get(docId('1'))?.prevention_action).toBeNull();
  });

  it('a one-minute window at the cap is an error and leaves no checkpoint', async () => {
    for (let i = 0; i < 9_999; i++) addAlert(`a${i}`, NOW - DAY);
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.alerts?.errors).toEqual(['Too many alerts in one minute to read completely']);
    expect(state).toEqual(ONLY_POSTURE);
    expect(svc.getSyncStatus().lastError?.message).toMatch(/Too many alerts/);
  });

  it('a failure on a later page keeps the checkpoint and the re-read time', async () => {
    for (let i = 0; i < 150; i++) addAlert(`a${i}`, NOW - DAY + i);
    state = synced(2 * HOUR);
    const before = { ...state };
    onSearch = (q) => { if (q.offset === 100) throw httpError(500); };
    const result = await new CortexSyncService().syncAll();
    expect(result.alerts?.errors).toEqual(['HTTP 500']);
    expect(state).toEqual(before);
  });

  /** The next bulk request refuses the named documents and stores the rest. */
  const refuseOnce = (status: number | undefined, ids: string[]) => mockBulk.mockImplementationOnce(async ({ operations }) => {
    const items: unknown[] = [];
    for (let i = 0; i < operations.length; i += 2) {
      const { _id } = operations[i].update as { _id: string };
      if (ids.includes(_id)) {
        items.push({ update: { _id, status, error: { reason: 'refused' } } });
      } else {
        applyBulk({ operations: operations.slice(i, i + 2) });
        items.push({ update: { _id, status: 200 } });
      }
    }
    return { errors: true, items };
  });

  it.each([403, 404, 429, 503, undefined])('alerts refused with status %s keep the checkpoint: nothing saved or judged, and a backfill again', async (status) => {
    addAlert('1', NOW - DAY);
    addAlert('2', NOW - DAY);
    refuseOnce(status, [docId('1'), docId('2')]);
    const svc = new CortexSyncService();
    expect((await svc.syncAll()).alerts).toMatchObject({ synced: 0 });
    expect(state).toEqual(ONLY_POSTURE);
    expect(order).toEqual(['posture']);
    expect(svc.getSyncStatus().lastError?.message).toContain('refused');

    calls = [];
    expect((await svc.syncAll()).alerts).toMatchObject({ synced: 2, errors: [] });
    expect(earliestRead()).toBe(NOW - 30 * DAY);
    expect(svc.getSyncStatus().lastError).toBeNull();
  });

  it('a page with some alerts refused with 403 stores the others and keeps the checkpoint', async () => {
    addAlert('1', NOW - DAY);
    addAlert('2', NOW - DAY);
    state = synced(2 * HOUR);
    const before = { ...state };
    refuseOnce(403, [docId('2')]);
    expect((await new CortexSyncService().syncAll()).alerts).toMatchObject({ synced: 1, errors: [`${docId('2')}: refused`] });
    expect([...store.keys()]).toEqual([docId('1')]);
    expect(state).toEqual(before);
  });

  it('one alert refused with 400 is reported and does not hold the checkpoint', async () => {
    addAlert('1', NOW - DAY);
    addAlert('2', NOW - DAY);
    refuseOnce(400, [docId('2')]);
    const svc = new CortexSyncService();
    expect((await svc.syncAll()).alerts).toMatchObject({ synced: 1, errors: [`${docId('2')}: refused`] });
    expect(state.last_alert_sync).toBe(iso(NOW));
    expect(svc.getSyncStatus().lastError?.message).toBe(`${docId('2')}: refused`);
  });

  it('every alert of a run refused with 400 is an error that keeps the checkpoint', async () => {
    addAlert('1', NOW - DAY);
    addAlert('2', NOW - DAY);
    addAlert('fw', NOW - DAY, { host_name: null });
    refuseOnce(400, [docId('1'), docId('2')]);
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.alerts?.errors[0]).toMatch(/refused all 2 alerts/);
    expect(result.alerts?.errors).toContain(`${docId('1')}: refused`);
    expect(state).toEqual(ONLY_POSTURE);
    expect(order).toEqual(['posture']);
  });

  it('a repeated page is counted, warned about once with counts only, and is no error', async () => {
    for (let i = 0; i < 250; i++) addAlert(`a${i}`, NOW - DAY + i);
    let shifted = false;
    onSearch = (q) => {
      // Alerts created earlier than those already read push the list back.
      if (q.offset !== 100 || shifted) return;
      shifted = true;
      for (let i = 0; i < 40; i++) addAlert(`b${i}`, NOW - 2 * DAY + i);
    };
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.alerts).toMatchObject({ fetched: 290, duplicates: 40, errors: [] });
    expect(svc.getSyncStatus()).toMatchObject({ duplicateAlerts: 40, lastError: null });
    expect(state.last_alert_sync).toBe(iso(NOW));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/40 of 290/);

    onSearch = () => {};
    vi.setSystemTime(NOW + HOUR);
    await svc.syncAll();
    expect(store.size).toBe(290);
    // The next clean poll says nothing about an alert the shifted read left out.
    expect(svc.getSyncStatus().lastSyncResult?.alerts?.duplicates).toBe(0);
    expect(svc.getSyncStatus()).toMatchObject({ duplicateAlerts: 40, duplicateAlertsAt: iso(NOW) });
    // Nor does a restart.
    expect(new CortexSyncService().getSyncStatus()).toMatchObject({ duplicateAlerts: 40, duplicateAlertsAt: iso(NOW) });
  });

  it('repeated alerts are shown until a reset, or until the tenant changes', async () => {
    state = synced(5 * MIN, { duplicate_alerts: 40, duplicate_alerts_at: iso(NOW - DAY) });
    const svc = new CortexSyncService();
    await svc.syncAll();
    expect(svc.getSyncStatus()).toMatchObject({ duplicateAlerts: 40, duplicateAlertsAt: iso(NOW - DAY) });

    settings = { ...settings, api_url: URL_B };
    expect(svc.getSyncStatus()).toMatchObject({ duplicateAlerts: 0, duplicateAlertsAt: null });
    await svc.syncAll();
    expect(svc.getSyncStatus()).toMatchObject({ duplicateAlerts: 0, duplicateAlertsAt: null });

    state = synced(5 * MIN, { synced_api_url: URL_B, duplicate_alerts: 3, duplicate_alerts_at: iso(NOW - DAY) });
    svc.resetCheckpoints();
    await svc.syncAll();
    expect(svc.getSyncStatus()).toMatchObject({ duplicateAlerts: 0, duplicateAlertsAt: null });
  });

  it('the same alert id from two tenants is two documents; a re-read of one tenant updates its own', async () => {
    const alert = addAlert('1', NOW - HOUR, { name: 'First tenant' });
    const svc = new CortexSyncService();
    await svc.syncAll();
    settings = { ...settings, api_url: URL_B };
    alert.raw.name = 'Second tenant';
    await svc.syncAll();
    expect([...store.keys()]).toEqual([docId('1', URL_A), docId('1', URL_B)]);
    expect(store.size).toBe(2);
    expect([...store.values()].map((d) => [d.alert_id, d.alert_title])).toEqual([['1', 'First tenant'], ['1', 'Second tenant']]);

    alert.raw.name = 'Second tenant, changed';
    vi.setSystemTime(NOW + HOUR);
    await svc.syncAll();
    expect(store.size).toBe(2);
    expect(store.get(docId('1', URL_B))?.alert_title).toBe('Second tenant, changed');
    expect(store.get(docId('1', URL_A))?.alert_title).toBe('First tenant');
  });

  it('an alert it cannot use is counted and skipped', async () => {
    addAlert('1', NOW - DAY);
    addAlert('2', NOW - DAY, { host_name: null });
    const result = await new CortexSyncService().syncAll();
    expect(result.alerts).toEqual({ fetched: 2, synced: 1, filtered: 1, duplicates: 0, errors: [] });
    expect(state.last_alert_sync).toBe(iso(NOW));
  });

  it('a read with no alert id at all is an error and keeps the checkpoint', async () => {
    for (let i = 0; i < 3; i++) tenant.push({ arrived: NOW - DAY, created: NOW - DAY, raw: { alertId: i, host_name: 'WIN-HOST-01' } });
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.alerts).toMatchObject({ fetched: 3, synced: 0, filtered: 3 });
    expect(result.alerts?.errors[0]).toMatch(/None of the 3 alerts/);
    expect(state).toEqual(ONLY_POSTURE);
    expect(mockEnrichment).not.toHaveBeenCalled();
  });

  it('a read with only firewall alerts is clean: skipped, counted, one warning without alert content', async () => {
    for (let i = 0; i < 3; i++) addAlert(`fw-${i}`, NOW - DAY, { host_name: null, source: 'PAN NGFW', name: 'Example firewall alert' });
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.alerts).toEqual({ fetched: 3, synced: 0, filtered: 3, duplicates: 0, errors: [] });
    expect(state.last_alert_sync).toBe(iso(NOW));
    expect(svc.getSyncStatus()).toMatchObject({ lastError: null, skippedAlerts: 3 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/3 alert/);
    expect(warn.mock.calls[0][0]).not.toMatch(/fw-|firewall|NGFW/);
    expect(mockEnrichment).toHaveBeenCalledTimes(1);
  });

  it('one alert id is enough to know the shape, also inside v1 events', async () => {
    tenant.push({ arrived: NOW - DAY, created: NOW - DAY, raw: { alertId: 1 } });
    tenant.push({ arrived: NOW - DAY, created: NOW - DAY, raw: { events: [{ alert_id: '7' }] } });
    expect((await new CortexSyncService().syncAll()).alerts).toMatchObject({ filtered: 2, errors: [] });
    expect(state.last_alert_sync).toBe(iso(NOW));
  });

  it('an empty read gives no warning', async () => {
    const svc = new CortexSyncService();
    await svc.syncAll();
    expect(warn).not.toHaveBeenCalled();
    expect(svc.getSyncStatus().skippedAlerts).toBe(0);
  });

  it('warns once per unknown action value', async () => {
    addAlert('1', NOW - DAY, { action: 'EXAMPLE_NEW_ACTION' });
    addAlert('2', NOW - DAY, { action: 'EXAMPLE_NEW_ACTION' });
    addAlert('3', NOW - DAY, { action: 'BLOCKED' });
    await new CortexSyncService().syncAll();
    await new CortexSyncService().syncAll();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('EXAMPLE_NEW_ACTION');
  });
});

describe('CortexSyncService: time field and API version', () => {
  const rejectServerClock = (status: number) => {
    onSearch = (q) => { if (q.field === 'server_creation_time') throw httpError(status); };
  };

  it.each([400, 500])('HTTP %i on the server clock repeats the request with creation_time and shows the limit', async (status) => {
    rejectServerClock(status);
    addAlert('1', NOW - DAY);
    const svc = new CortexSyncService();
    expect(svc.getSyncStatus().late_alerts_limited).toBe(false);
    const result = await svc.syncAll();
    expect(result.alerts).toMatchObject({ synced: 1, errors: [] });
    expect(calls[1]).toEqual({ ...calls[0], field: 'creation_time' });
    expect(state.time_field).toBe('creation_time');
    expect(svc.getSyncStatus()).toMatchObject({ late_alerts_limited: true, lastError: null });
  });

  it('when creation_time fails too, it is an ordinary error: checkpoint and time field stay', async () => {
    state = synced(5 * MIN);
    const before = { ...state };
    onSearch = () => { throw httpError(500); };
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.alerts?.errors).toEqual(['HTTP 500']);
    expect(state).toEqual(before);
    expect(svc.getSyncStatus().late_alerts_limited).toBe(false);
  });

  it.each([401, 403, 429, 503])('HTTP %i does not switch the time field', async (status) => {
    state = synced(5 * MIN);
    rejectServerClock(status);
    await new CortexSyncService().syncAll();
    expect(calls.every((c) => c.field === 'server_creation_time')).toBe(true);
    expect(state).toEqual(synced(5 * MIN));
  });

  it('switching during an incremental sync reads 14 days, so alerts created before the checkpoint are not lost', async () => {
    state = synced(5 * MIN);
    rejectServerClock(400);
    addAlert('late', NOW - 10 * DAY, {}, NOW - MIN);
    await new CortexSyncService().syncAll();
    expect(store.has(docId('late'))).toBe(true);
    expect(state).toMatchObject({ time_field: 'creation_time', last_long_reread: iso(NOW) });
  });

  it('on creation_time, stays on it between the daily 14-day re-reads', async () => {
    state = synced(5 * MIN, { time_field: 'creation_time', last_long_reread: iso(NOW - 23 * HOUR) });
    await new CortexSyncService().syncAll();
    expect(calls.every((c) => c.field === 'creation_time')).toBe(true);
    expect(earliestRead()).toBe(NOW - 35 * MIN);
  });

  it('the daily re-read goes back to the server clock when it works', async () => {
    state = synced(5 * MIN, { time_field: 'creation_time', last_long_reread: iso(NOW - DAY) });
    const svc = new CortexSyncService();
    expect(svc.getSyncStatus().late_alerts_limited).toBe(true);
    addAlert('late', NOW - 20 * DAY, {}, NOW - 5 * DAY);
    await svc.syncAll();
    expect(calls.every((c) => c.field === 'server_creation_time' && c.from === NOW - 15 * DAY)).toBe(true);
    expect(store.has(docId('late'))).toBe(true);
    expect(state.time_field).toBe('server_creation_time');
    expect(svc.getSyncStatus().late_alerts_limited).toBe(false);
  });

  it('the daily re-read stays on creation_time while the server clock is refused', async () => {
    state = synced(5 * MIN, { time_field: 'creation_time', last_long_reread: iso(NOW - DAY) });
    rejectServerClock(400);
    await new CortexSyncService().syncAll();
    expect(calls.at(-1)).toMatchObject({ field: 'creation_time', from: NOW - 15 * DAY });
    expect(state).toMatchObject({ time_field: 'creation_time', last_long_reread: iso(NOW), last_reread: iso(NOW) });
  });

  it('after an outage, the 14-day re-read starts 14 days before the last one', async () => {
    state = synced(10 * DAY, { time_field: 'creation_time', last_long_reread: iso(NOW - 10 * DAY) });
    rejectServerClock(400);
    addAlert('late', NOW - 23 * DAY, {}, NOW - 9 * DAY - 12 * HOUR);
    await new CortexSyncService().syncAll();
    expect(store.has(docId('late'))).toBe(true);
    expect(earliestRead()).toBe(NOW - 24 * DAY);
  });

  it('switching after an outage reads the 14 days before the checkpoint', async () => {
    state = synced(10 * DAY);
    rejectServerClock(400);
    addAlert('late', NOW - 23 * DAY, {}, NOW - 9 * DAY - 12 * HOUR);
    await new CortexSyncService().syncAll();
    expect(store.has(docId('late'))).toBe(true);
  });

  it('v2 answering 404 falls back to v1, which is stored and used next time', async () => {
    onSearch = (_q, api) => { if (api === 'v2') throw httpError(404); };
    addAlert('1', NOW - DAY);
    const svc = new CortexSyncService();
    expect((await svc.syncAll()).alerts).toMatchObject({ synced: 1, errors: [] });
    expect(state.alerts_api).toBe('v1');
    calls = [];
    await svc.syncAll();
    expect(calls.every((c) => c.api === 'v1')).toBe(true);
  });

  it('404 from both versions says that the tenant has no Alerts API, as Test Connection does', async () => {
    onSearch = () => { throw httpError(404); };
    const svc = new CortexSyncService();
    expect((await svc.syncAll()).alerts?.errors).toEqual(['This tenant does not offer the Alerts API.']);
    expect(svc.getSyncStatus().lastError?.message).toBe('This tenant does not offer the Alerts API.');
    expect(state).toEqual(ONLY_POSTURE);
  });

  it('a tenant with only v1 that also refuses the server clock is read', async () => {
    onSearch = (q, api) => {
      if (api === 'v2') throw httpError(404);
      if (q.field === 'server_creation_time') throw httpError(400);
    };
    addAlert('1', NOW - DAY);
    expect((await new CortexSyncService().syncAll()).alerts).toMatchObject({ synced: 1, errors: [] });
    expect(state).toMatchObject({ alerts_api: 'v1', time_field: 'creation_time' });
  });
});

describe('CortexSyncService: credentials and tenant', () => {
  it('401 keeps the checkpoint and shows the hint; the run after a new key starts from the old checkpoint', async () => {
    state = synced(3 * HOUR, { last_reread: iso(NOW) });
    const before = { ...state };
    onSearch = () => { throw httpError(401, 'HTTP 401. Check the API key, its ID and its type'); };
    const svc = new CortexSyncService();
    await svc.syncAll();
    expect(state).toEqual(before);
    expect(svc.getSyncStatus().lastError).toMatchObject({ stage: 'alerts', message: expect.stringContaining('Check the API key') });

    onSearch = () => {};
    settings = { ...settings, api_key: 'another-example-key' };
    calls = [];
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 3 * HOUR - 30 * MIN);
    expect(svc.getSyncStatus().lastError).toBeNull();
  });

  it('state of another tenant is ignored: a fresh backfill, and only the auto-resolve mode is kept', async () => {
    state = synced(5 * MIN, { time_field: 'creation_time', alerts_api: 'v1', last_long_reread: iso(NOW - HOUR), auto_resolve_mode: 'dry_run' });
    settings = { ...settings, api_url: URL_B, backfill_days: 7 };
    expect(new CortexSyncService().getSyncStatus()).toMatchObject({ lastAlertSync: null, late_alerts_limited: false });
    await new CortexSyncService().syncAll();
    expect(calls[0]).toMatchObject({ from: NOW - 7 * DAY, field: 'server_creation_time', api: 'v2' });
    expect(state).toEqual({
      last_alert_sync: iso(NOW), last_reread: iso(NOW), sync_version: CORTEX_SYNC_VERSION,
      time_field: 'server_creation_time', alerts_api: 'v2', synced_api_url: URL_B, auto_resolve_mode: 'dry_run',
      last_posture_sync: iso(NOW),
    });
  });

  it('a failed first read of a new tenant is a backfill again next time, and judges nothing', async () => {
    state = synced(5 * MIN);
    settings = { ...settings, api_url: URL_B };
    onSearch = () => { throw httpError(401); };
    const svc = new CortexSyncService();
    await svc.syncAll();
    expect(mockEnrichment).not.toHaveBeenCalled();
    onSearch = () => {};
    calls = [];
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 30 * DAY);
    expect(mockEnrichment).toHaveBeenCalledTimes(1);
  });

  it('a URL changed while the sync runs discards the checkpoint and is due at once', async () => {
    onSearch = () => { settings = { ...settings, api_url: URL_B }; };
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.tenantChanged).toBe(true);
    expect(state).toEqual({});
    expect(mockEnrichment).not.toHaveBeenCalled();
    expect(svc.isDue()).toBe(true);
  });

  describe('the status shows nothing of a run for another tenant', () => {
    const NOTHING = { lastSyncResult: null, lastError: null, skippedAlerts: 0 };
    const skipped = () => addAlert('1', NOW - HOUR, { host_name: undefined });

    it('after a change of tenant, also while the first run of the new one goes on', async () => {
      skipped();
      const svc = new CortexSyncService();
      await svc.syncAll();
      expect(svc.getSyncStatus()).toMatchObject({ skippedAlerts: 1, lastSyncResult: { autoResolve: { mode: 'disabled' } } });
      settings = { ...settings, api_url: URL_B };
      expect(svc.getSyncStatus()).toMatchObject(NOTHING);
      let during: unknown;
      onSearch = () => { during = svc.getSyncStatus(); };
      await svc.syncAll();
      expect(during).toMatchObject({ ...NOTHING, inProgress: true });
      expect(svc.getSyncStatus()).toMatchObject({ skippedAlerts: 1 });
    });

    it('nor its error, and nothing after a disconnect', async () => {
      onSearch = () => { throw httpError(401); };
      const svc = new CortexSyncService();
      await svc.syncAll();
      expect(svc.getSyncStatus().lastError).not.toBeNull();
      const before = settings;
      settings = { ...settings, api_url: URL_B };
      expect(svc.getSyncStatus()).toMatchObject(NOTHING);
      settings = null;
      expect(svc.getSyncStatus()).toMatchObject(NOTHING);
      settings = before;
      expect(svc.getSyncStatus().lastError).not.toBeNull();
    });

    it.each([
      ['while the alerts are read', () => { onSearch = () => { settings = { ...settings, api_url: URL_B }; }; }],
      ['during a later pass', () => { mockEnrichment.mockImplementationOnce(async () => { settings = { ...settings, api_url: URL_B }; return { scanned: 1, errors: [] }; }); }],
      ['before it fails', () => { mockEnsureIndex.mockImplementationOnce(async () => { settings = { ...settings, api_url: URL_B }; throw new Error('es unreachable'); }); }],
    ])('when the tenant changed %s, and the run ends after it', async (_when, change) => {
      skipped();
      change();
      const svc = new CortexSyncService();
      await svc.syncAll();
      expect(svc.getSyncStatus()).toMatchObject({ ...NOTHING, inProgress: false });
    });
  });

  it('a disconnect while the sync runs saves nothing', async () => {
    onSearch = () => { settings = null; };
    await new CortexSyncService().syncAll();
    expect(state).toEqual({});
  });
});

describe('CortexSyncService: version and the passes after the alerts', () => {
  it('runs enrichment, auto-resolve, killed agents, launch blocks and posture in that order after the alerts', async () => {
    const result = await new CortexSyncService().syncAll();
    expect(order).toEqual(['enrichment', 'autoResolve', 'agentKill', 'launchBlock', 'posture']);
    expect(enrichmentCtor).toHaveBeenCalledWith(expect.anything(), 'achilles-results-*');
    expect(mockEnrichment).toHaveBeenCalledWith({ lookbackDays: 90 });
    expect(result).toMatchObject({ enrichment: { scanned: 1 }, agentKill: { errors: [] }, launchBlock: { errors: [] } });
  });

  it('a failing pass never fails the sync or the other passes', async () => {
    mockEnrichment.mockRejectedValueOnce(new Error('a'));
    mockAgentKill.mockRejectedValueOnce(new Error('b'));
    mockLaunchBlock.mockRejectedValueOnce(new Error('c'));
    const result = await new CortexSyncService().syncAll();
    expect(result.enrichment?.errors).toEqual(['a']);
    expect(result.agentKill?.errors).toEqual(['b']);
    expect(result.launchBlock?.errors).toEqual(['c']);
    expect(result.alerts?.errors).toEqual([]);
  });

  it('a version change re-reads from the oldest stored alert; until that is clean nothing is judged', async () => {
    state = synced(5 * MIN, { sync_version: CORTEX_SYNC_VERSION - 1 });
    store.set(docId('1'), { created_at: iso(NOW - 50 * DAY) });
    onSearch = () => { throw httpError(503); };
    const svc = new CortexSyncService();
    const failed = await svc.syncAll();
    expect(failed.enrichment).toBeUndefined();
    expect(order).toEqual([]);
    expect((await svc.runEnrichmentPass()).scanned).toBe(0);
    expect(mockEnrichment).not.toHaveBeenCalled();
    expect(state.sync_version).toBe(CORTEX_SYNC_VERSION - 1);

    onSearch = () => {};
    calls = [];
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 50 * DAY - 30 * MIN);
    expect(state.sync_version).toBe(CORTEX_SYNC_VERSION);
    expect(mockEnrichment).toHaveBeenCalledTimes(1);
  });

  // Raising the rule revision re-judges every flagged result from the stored
  // alerts, so those must have been read again first (`edr-shared.md`, "Rule
  // revision"). Append a pair for every change; never edit an old one.
  it('the rule revision is raised only together with the sync version', () => {
    const released: Array<{ rule: number; sync: number }> = [{ rule: 1, sync: 1 }, { rule: 1, sync: 2 }];
    expect(
      { rule: CORTEX_RULE_REVISION, sync: CORTEX_SYNC_VERSION },
      'CORTEX_RULE_REVISION or CORTEX_SYNC_VERSION changed. A new rule revision needs a higher CORTEX_SYNC_VERSION '
      + '(sync.service.ts) in the same change, or results are re-judged from alerts parsed the old way. Raise it, then append the new pair to `released`.',
    ).toEqual(released.at(-1));
    released.slice(1).forEach((pair, i) => {
      expect(pair.sync, `pair ${i + 2}: raise CORTEX_SYNC_VERSION (sync.service.ts) too`).toBeGreaterThan(released[i].sync);
    });
  });

  it('a version re-read goes back 90 days at most, and never starts after the checkpoint', async () => {
    state = synced(5 * MIN, { sync_version: 0 });
    store.set(docId('1'), { created_at: iso(NOW - 200 * DAY) });
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 90 * DAY);

    state = synced(2 * DAY, { sync_version: 0, last_reread: iso(NOW) });
    store = new Map([[docId('1'), { created_at: iso(NOW - HOUR) }]]);
    calls = [];
    await new CortexSyncService().syncAll();
    expect(earliestRead()).toBe(NOW - 2 * DAY - 30 * MIN);
  });

  it('still judges stored alerts when an incremental read fails', async () => {
    state = synced(5 * MIN);
    onSearch = () => { throw httpError(503); };
    await new CortexSyncService().syncAll();
    expect(order).toEqual(['enrichment', 'autoResolve', 'agentKill', 'launchBlock']);
  });
});

describe('CortexSyncService: auto-resolve', () => {
  it('the sync stores the tenant on each alert, on documents of an earlier version too', async () => {
    addAlert('1', NOW - DAY);
    addAlert('2', NOW - DAY);
    state = synced(5 * MIN, { sync_version: 1 });
    store.set(docId('1'), { alert_id: '1', created_at: iso(NOW - DAY) });
    await new CortexSyncService().syncAll();
    expect([...store.values()].map((d) => [d.alert_id, d.tenant])).toEqual([['1', cortexTenantKey(URL_A)], ['2', cortexTenantKey(URL_A)]]);
  });

  it('runs with the client and tenant of the run, and the API version the tenant accepts', async () => {
    onSearch = (_q, api) => { if (api === 'v2') throw httpError(404); };
    const result = await new CortexSyncService().syncAll();
    expect(autoResolveCtor).toHaveBeenCalledTimes(1);
    expect(clients).toHaveLength(1);
    expect(autoResolveCtor.mock.calls[0][1]).toBe(clients[0]);
    expect(autoResolveCtor.mock.calls[0].slice(2)).toEqual(['disabled', URL_A, 'v1']);
    expect(result.autoResolve).toEqual(autoResolved('disabled'));
  });

  it('the mode set during a run is the one used', async () => {
    autoResolveMode = 'enabled';
    mockEnrichment.mockImplementationOnce(async () => { autoResolveMode = 'disabled'; return { scanned: 1, errors: [] }; });
    const result = await new CortexSyncService().syncAll();
    expect(mockAutoResolve.mock.calls).toEqual([['disabled']]);
    expect(result.autoResolve?.mode).toBe('disabled');
  });

  it.each<[string, Partial<CortexIntegrationSettings>]>([
    ['tenant', { api_url: URL_B }],
    ['key', { api_key: 'another-cortex-api-key' }],
    ['permission mode', { permission_mode: 'read_only' }],
  ])('is skipped when the %s changed since the run began', async (_name, change) => {
    settings = { ...settings, permission_mode: 'response' };
    autoResolveMode = 'enabled';
    mockEnrichment.mockImplementationOnce(async () => { settings = { ...settings, ...change }; return { scanned: 1, errors: [] }; });
    const result = await new CortexSyncService().syncAll();
    expect(autoResolveCtor).not.toHaveBeenCalled();
    expect(result.autoResolve).toBeUndefined();
    expect(result.agentKill).toBeDefined();
  });

  it('is skipped after a disconnect or a reset during the enrichment', async () => {
    const svc = new CortexSyncService();
    mockEnrichment.mockImplementationOnce(async () => { svc.resetCheckpoints(); return { scanned: 1, errors: [] }; });
    await svc.syncAll();
    mockEnrichment.mockImplementationOnce(async () => { settings = null; return { scanned: 1, errors: [] }; });
    await svc.syncAll();
    expect(mockEnrichment).toHaveBeenCalledTimes(2);
    expect(autoResolveCtor).not.toHaveBeenCalled();
  });

  it.each<[string, (svc: InstanceType<typeof CortexSyncService>) => void]>([
    ['switched off', () => { autoResolveMode = 'disabled'; }],
    ['set to dry run', () => { autoResolveMode = 'dry_run'; }],
    ['disconnected', () => { settings = null; }],
    ['moved to another tenant', () => { settings = { ...settings, api_url: URL_B }; }],
    ['given another key', () => { settings = { ...settings, api_key: 'another-cortex-api-key' }; }],
    ['set to read-only', () => { settings = { ...settings, permission_mode: 'read_only' }; }],
    ['reset', (svc) => { svc.resetCheckpoints(); }],
  ])('a running pass may no longer write once the integration is %s', async (_name, change) => {
    settings = { ...settings, permission_mode: 'response' };
    autoResolveMode = 'enabled';
    const svc = new CortexSyncService();
    const seen: boolean[] = [];
    mockAutoResolve.mockImplementationOnce(async (mode) => {
      seen.push(mayWriteNow());
      change(svc);
      seen.push(mayWriteNow());
      return autoResolved(mode);
    });
    await svc.syncAll();
    expect(seen).toEqual([true, false]);
  });

  it('a running dry run ends when its mode does', async () => {
    autoResolveMode = 'dry_run';
    const seen: boolean[] = [];
    mockAutoResolve.mockImplementationOnce(async (mode) => {
      seen.push(mayWriteNow());
      autoResolveMode = 'enabled';
      seen.push(mayWriteNow());
      return autoResolved(mode);
    });
    await new CortexSyncService().syncAll();
    expect(seen).toEqual([true, false]);
  });

  it('does not run until every alert was read by this version', async () => {
    state = synced(5 * MIN, { sync_version: 1 });
    autoResolveMode = 'enabled';
    onSearch = () => { throw httpError(503); };
    expect((await new CortexSyncService().syncAll()).autoResolve).toBeUndefined();
    expect(autoResolveCtor).not.toHaveBeenCalled();
  });

  it('a failure of it fails neither the run nor the passes after it', async () => {
    autoResolveMode = 'enabled';
    mockAutoResolve.mockRejectedValueOnce(new Error('boom'));
    const result = await new CortexSyncService().syncAll();
    expect(result.autoResolve).toMatchObject({ mode: 'enabled', patched: 0, errors: ['boom'] });
    expect(order).toEqual(['enrichment', 'agentKill', 'launchBlock', 'posture']);
    expect(state.last_alert_sync).toBe(iso(NOW));
  });

  it('a re-read keeps the receipts, and the status is always the one Cortex has', async () => {
    const alert = addAlert('1', NOW - DAY, { resolution_status: 'STATUS_010_NEW' });
    const svc = new CortexSyncService();
    await svc.syncAll();
    const receipt = { achilles_correlated: true, auto_resolved: true, auto_resolved_at: iso(NOW), auto_resolve_mode: 'enabled' };
    Object.assign(store.get(docId('1'))!, { status: 'resolved', resolved_at: iso(NOW), f0rtika: receipt });
    alert.raw.resolution_status = 'STATUS_220_RESOLVED_SECURITY_TESTING';
    alert.raw.last_modified_ts = NOW;
    vi.setSystemTime(NOW + HOUR);
    await svc.syncAll();
    expect(store.get(docId('1'))).toMatchObject({ status: 'resolved', resolved_at: iso(NOW), f0rtika: receipt });

    // Reopened by an analyst: shown as open, and the receipt keeps auto-resolve away.
    alert.raw.resolution_status = 'STATUS_010_NEW';
    vi.setSystemTime(NOW + 2 * HOUR);
    await svc.syncAll();
    expect(store.get(docId('1'))).toMatchObject({ status: 'new', f0rtika: receipt });
  });
});

describe('CortexSyncService: posture', () => {
  it('posture runs every 6 hours and not in between', async () => {
    const svc = new CortexSyncService();
    const first = await svc.syncAll();
    expect(first.posture).toEqual(posturePass('ok'));
    expect(postureCtor).toHaveBeenCalledWith(expect.anything(), expect.anything(), URL_A);
    expect(state.last_posture_sync).toBe(iso(NOW));

    vi.setSystemTime(NOW + 6 * HOUR - MIN);
    expect((await svc.syncAll()).posture).toBeUndefined();
    expect(mockPosture).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW + 6 * HOUR);
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(2);
    expect(state.last_posture_sync).toBe(iso(NOW + 6 * HOUR));
  });

  it('posture runs while the first alert read is still failing, and its time does not end the backfill', async () => {
    onSearch = () => { throw httpError(503); };
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    expect(result.posture).toBeDefined();
    expect(result.enrichment).toBeUndefined();
    expect(state).toEqual(ONLY_POSTURE);
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(1);

    onSearch = () => {};
    calls = [];
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 30 * DAY);
    expect(state.last_posture_sync).toBe(iso(NOW));
  });

  it('the time of another tenant does not count, and its state is not kept', async () => {
    state = synced(5 * MIN);
    settings = { ...settings, api_url: URL_B };
    onSearch = () => { throw httpError(503); };
    await new CortexSyncService().syncAll();
    expect(postureCtor).toHaveBeenCalledWith(expect.anything(), expect.anything(), URL_B);
    expect(state).toEqual({ last_posture_sync: iso(NOW), synced_api_url: URL_B });
  });

  it('a tenant change during posture saves no time', async () => {
    mockPosture.mockImplementationOnce(async () => { settings = { ...settings, api_url: URL_B }; return posturePass('ok'); });
    await new CortexSyncService().syncAll();
    expect(state.last_posture_sync).toBeUndefined();
    expect(state.synced_api_url).toBe(URL_A);
  });

  it('a reset during posture saves no time', async () => {
    const svc = new CortexSyncService();
    mockPosture.mockImplementationOnce(async () => { svc.resetCheckpoints(); return posturePass('ok'); });
    await svc.syncAll();
    expect(state).toEqual({});
  });

  it('the pass is told at once of a tenant change and of a reset', async () => {
    const svc = new CortexSyncService();
    const asked: boolean[] = [];
    mockPosture.mockImplementation(async (stillWanted) => {
      asked.push(stillWanted());
      if (asked.length === 1) svc.resetCheckpoints();
      else settings = { ...settings, api_url: URL_B };
      asked.push(stillWanted());
      return posturePass('ok', { parts: null, error: 'ended' });
    });
    await svc.syncAll();
    await svc.syncAll();
    expect(asked).toEqual([true, false, true, false]);
    expect(state.last_posture_sync).toBeUndefined();
  });

  it('posture does not run after a tenant change or a reset in the same run', async () => {
    const svc = new CortexSyncService();
    onSearch = () => { svc.resetCheckpoints(); };
    await svc.syncAll();
    onSearch = () => {};
    // Also when it came during the passes in between.
    mockEnrichment.mockImplementationOnce(async () => { settings = { ...settings, api_url: URL_B }; return { scanned: 0, errors: [] }; });
    await svc.syncAll();
    expect(mockPosture).not.toHaveBeenCalled();
  });

  it.each([
    ['the index failed', posturePass('ok', { parts: null, error: 'es unreachable' }), false],
    ['the status could not be stored', posturePass('ok', { error: 'es unreachable' }), false],
    ['every part failed', posturePass('error'), false],
    ['every part was refused', posturePass('refused'), false],
    ['the tenant offers no part', posturePass('not_available'), true],
  ])('when %s, the time is saved only if there is nothing to try again', async (_name, result, saved) => {
    mockPosture.mockResolvedValueOnce(result);
    await new CortexSyncService().syncAll();
    expect(state.last_posture_sync).toBe(saved ? iso(NOW) : undefined);
  });

  it('after an all-failed pass, posture waits an hour', async () => {
    mockPosture.mockResolvedValue(posturePass('error'));
    const svc = new CortexSyncService();
    await svc.syncAll();
    vi.setSystemTime(NOW + HOUR - MIN);
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + HOUR);
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(2);
  });

  it('a reset, another tenant or a restart ends that wait', async () => {
    mockPosture.mockResolvedValue(posturePass('error'));
    const svc = new CortexSyncService();
    await svc.syncAll();
    svc.resetCheckpoints();
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(2);
    settings = { ...settings, api_url: URL_B };
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(3);
    settings = { ...settings, api_url: URL_A };
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(4);
    await new CortexSyncService().syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(5);
  });

  it('a pass that could not start is tried again at the next poll', async () => {
    mockPosture.mockResolvedValue(posturePass('ok', { parts: null, error: 'es unreachable' }));
    const svc = new CortexSyncService();
    await svc.syncAll();
    await svc.syncAll();
    expect(mockPosture).toHaveBeenCalledTimes(2);
  });

  it('one part that worked is enough to save the time', async () => {
    const result = posturePass('error');
    result.parts!.profiles = { state: 'ok', count: 1, at: iso(NOW) };
    mockPosture.mockResolvedValueOnce(result);
    await new CortexSyncService().syncAll();
    expect(state.last_posture_sync).toBe(iso(NOW));
  });
});

describe('CortexSyncService: running', () => {
  it('two concurrent calls run once', async () => {
    const svc = new CortexSyncService();
    const [a, b] = await Promise.all([svc.syncAll(), svc.syncAll()]);
    expect(usedCreds).toHaveLength(1);
    expect(a.alerts).toBeDefined();
    expect(b).toEqual({ timestamp: iso(NOW) });
  });

  it('isDue follows the poll interval and needs the integration', async () => {
    const svc = new CortexSyncService();
    expect(svc.isDue()).toBe(true);
    await svc.syncAll();
    expect(svc.isDue(NOW + 4 * MIN)).toBe(false);
    expect(svc.isDue(NOW + 5 * MIN)).toBe(true);
    settings = null;
    expect(svc.isDue(NOW + DAY)).toBe(false);
  });

  it('a failure before the read is reported, and cleared by the next clean run', async () => {
    mockEnsureIndex.mockRejectedValueOnce(new Error('es unreachable'));
    const svc = new CortexSyncService();
    expect((await svc.syncAll()).alerts?.errors).toEqual(['es unreachable']);
    expect(svc.getSyncStatus()).toMatchObject({ inProgress: false, lastError: { stage: 'setup', message: 'es unreachable' } });
    await svc.syncAll();
    expect(svc.getSyncStatus()).toMatchObject({ lastError: null, lastAlertSync: iso(NOW) });
  });

  it('resetCheckpoints makes the next run a backfill', async () => {
    state = synced(5 * MIN);
    const svc = new CortexSyncService();
    svc.resetCheckpoints();
    await svc.syncAll();
    expect(earliestRead()).toBe(NOW - 30 * DAY);
  });

  it.each([['backfill', {}], ['incremental sync', synced(5 * MIN)]])('a reset during a %s wins: nothing is saved, and the next run starts afresh', async (_name, before) => {
    state = { ...before, auto_resolve_mode: 'dry_run' };
    const svc = new CortexSyncService();
    let reset = false;
    onSearch = () => { if (!reset) { reset = true; svc.resetCheckpoints(); } };
    const result = await svc.syncAll();
    expect(result.checkpointsReset).toBe(true);
    expect(state).toEqual({ auto_resolve_mode: 'dry_run' });
    expect(order).toEqual([]);
    expect(svc.isDue()).toBe(true);

    calls = [];
    const next = await svc.syncAll();
    expect(next.checkpointsReset).toBeUndefined();
    expect(earliestRead()).toBe(NOW - 30 * DAY);
    expect(state.last_alert_sync).toBe(iso(NOW));
  });

  it('the API key appears in no log and no status', async () => {
    onSearch = () => { throw httpError(401); };
    const svc = new CortexSyncService();
    const result = await svc.syncAll();
    const seen = JSON.stringify([result, svc.getSyncStatus(), log.mock.calls, warn.mock.calls, error.mock.calls]);
    expect(seen).toContain('HTTP 401');
    expect(seen).not.toContain('example-cortex-api-key');
  });
});
