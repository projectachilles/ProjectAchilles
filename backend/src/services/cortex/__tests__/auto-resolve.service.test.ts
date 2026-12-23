import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CortexAutoResolveService } from '../auto-resolve.service.js';
import { CortexClient, __resetCortexRateLimitersForTests } from '../cortex-client.js';
import { cortexDocId, cortexTenantKey } from '../normalize.js';
import { field, matchesQuery } from '../../../__tests__/helpers/esQuery.js';
import type { AutoResolveMode, AutoResolvePassOptions } from '../../../types/edr.js';
import type { CortexAlertsApi, CortexPermissionMode, CortexRawAlert } from '../../../types/cortex.js';

// The real client against a simulated Cortex (fetch), and an in-memory index
// that evaluates the query: what is checked is what was sent and stored.

const URL_A = 'https://api-example.xdr.us.paloaltonetworks.com';
const URL_B = 'https://api-example.xdr.eu.paloaltonetworks.com';
const UPDATE = '/public_api/v1/alerts/update_alerts';
const READ_V2 = '/public_api/v2/alerts/get_alerts_multi_events';
const NOW = '2026-12-22T12:00:00.000Z';
const uuid = (n: number) => `${String(n).padStart(8, '0')}-2222-3333-4444-555555555555`;
const commentFor = (id: string) =>
  `Achilles test ${id}: authorized continuous validation. Resolved automatically by ProjectAchilles.`;

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

// ── Cortex ──
/** Raw status per alert id. */
let live: Map<string, string>;
let onRead: (ids: string[]) => Response | null;
/** Before the write is applied; a Response or an error replaces the answer. */
let onWrite: (id: string) => Response | null;
let reads: Array<{ path: string; ids: string[] }>;
let writes: Array<{ host: string; body: unknown; id: string }>;

const NEW = 'STATUS_010_NEW';
const RESOLVED = 'STATUS_220_RESOLVED_SECURITY_TESTING';
const rawAlert = (id: string, status: string): CortexRawAlert => ({
  alert_id: id, host_name: 'WIN-HOST-01', resolution_status: status, detection_timestamp: Date.parse(NOW) - 60_000,
});

async function cortex(url: string, init: { body: string }): Promise<Response> {
  const { hostname, pathname } = new URL(url);
  const data = JSON.parse(init.body).request_data;
  if (pathname === UPDATE) {
    const [id] = data.alert_id_list as string[];
    writes.push({ host: hostname, body: data, id });
    const instead = onWrite(id);
    if (instead) return instead;
    live.set(id, RESOLVED);
    return json({ reply: data.alert_id_list });
  }
  const ids = data.filters[0].value as string[];
  reads.push({ path: pathname, ids });
  const instead = onRead(ids);
  if (instead) return instead;
  const alerts = ids.filter((id) => live.has(id)).map((id) => rawAlert(id, live.get(id)!));
  return json({ reply: { total_count: alerts.length, alerts } });
}

// ── Elasticsearch ──
type Doc = Record<string, unknown>;
let store: Map<string, Doc>;
const merge = (into: Doc, from: Doc): Doc => {
  const out = { ...into };
  for (const [k, v] of Object.entries(from)) {
    out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) ? merge((out[k] ?? {}) as Doc, v as Doc) : v;
  }
  return out;
};
const es = {
  search: vi.fn(async (req: { index: string; size: number; query: Doc; sort: Array<Record<string, { order: string }>> }) => {
    expect(req.index).toBe('achilles-cortex');
    const [path, { order }] = Object.entries(req.sort[0])[0];
    expect(order).toBe('asc');
    const hits = [...store].filter(([, doc]) => matchesQuery(doc, req.query))
      .sort(([, a], [, b]) => String(field(a, path)).localeCompare(String(field(b, path))))
      .slice(0, req.size).map(([_id, _source]) => ({ _id, _index: 'achilles-cortex', _source }));
    return { hits: { hits } };
  }),
  update: vi.fn(async ({ id, doc }: { index: string; id: string; doc: Doc }) => {
    store.set(id, merge(store.get(id)!, doc));
  }),
};

/** A stored alert matched to a test, new in Cortex too. */
function addAlert(n: number, over: Doc = {}, f0rtika: Doc = {}, url = URL_A): string {
  const id = String(n);
  const docId = cortexDocId(url, id);
  store.set(docId, {
    doc_type: 'alert', tenant: cortexTenantKey(url), alert_id: id, status: 'new', resolved_at: null,
    f0rtika: {
      achilles_correlated: true, achilles_test_uuid: uuid(n),
      achilles_matched_at: new Date(Date.parse('2026-12-01T00:00:00Z') + n * 1000).toISOString(), ...f0rtika,
    },
    ...over,
  });
  if (!live.has(id)) live.set(id, NEW);
  return docId;
}

async function pass(
  mode: AutoResolveMode,
  { permission = 'response', opts, api = 'v2' }: { permission?: CortexPermissionMode; opts?: AutoResolvePassOptions; api?: CortexAlertsApi } = {},
) {
  __resetCortexRateLimitersForTests();
  const client = new CortexClient({ api_url: URL_A, api_key_id: '7', api_key: 'example-cortex-api-key', key_type: 'advanced', permission_mode: permission });
  const running = new CortexAutoResolveService(es as never, client, mode, URL_A, api).runAutoResolvePass(opts);
  await vi.runAllTimersAsync();
  return running;
}
const f0 = (docId: string) => store.get(docId)!.f0rtika as Doc;
const RECEIPT_FIELDS = ['auto_resolved', 'auto_resolved_at', 'auto_resolve_mode', 'auto_resolve_error', 'auto_resolve_dry_run_at'];
const expectNoReceipt = (docId: string) => {
  for (const name of RECEIPT_FIELDS) expect(f0(docId), name).not.toHaveProperty(name);
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) });
  vi.clearAllMocks();
  mockFetch.mockImplementation(cortex);
  live = new Map();
  store = new Map();
  reads = [];
  writes = [];
  onRead = () => null;
  onWrite = () => null;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CortexAutoResolveService: modes', () => {
  it('disabled does nothing', async () => {
    addAlert(1);
    expect(await pass('disabled')).toMatchObject({ mode: 'disabled', candidates: 0, patched: 0, errors: [] });
    expect(es.search).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('enabled resolves each alert with the comment for its own test, and stores the receipt', async () => {
    const docs = [addAlert(1), addAlert(2)];
    expect(await pass('enabled')).toMatchObject({ mode: 'enabled', candidates: 2, patched: 2, wouldPatch: 0, skipped: 0, errors: [] });
    expect(reads).toEqual([{ path: READ_V2, ids: ['1', '2'] }]);
    expect(writes.map((w) => w.body)).toEqual([1, 2].map((n) => ({
      alert_id_list: [String(n)], update_data: { status: 'resolved_security_testing', comment: commentFor(uuid(n)) },
    })));
    for (const docId of docs) {
      expect(store.get(docId)).toMatchObject({ status: 'resolved' });
      expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_mode: 'enabled', achilles_correlated: true });
      expect(f0(docId).auto_resolved_at).toBe(store.get(docId)!.resolved_at);
    }
    expect(await pass('enabled')).toMatchObject({ candidates: 0, patched: 0 });
    expect(writes).toHaveLength(2);
  });

  it('dry run sends nothing and leaves no auto_resolved', async () => {
    const docId = addAlert(1);
    const before = f0(docId);
    expect(await pass('dry_run', { permission: 'read_only' })).toMatchObject({ mode: 'dry_run', candidates: 1, patched: 0, wouldPatch: 1, errors: [] });
    expect(writes).toEqual([]);
    expect(f0(docId)).toEqual({ ...before, auto_resolve_dry_run_at: expect.any(String), auto_resolve_mode: 'dry_run' });
    expect(store.get(docId)).toMatchObject({ status: 'new', resolved_at: null });
    // Not again in the next dry run.
    expect(await pass('dry_run')).toMatchObject({ candidates: 0 });
  });

  it('a dry-run receipt does not block a later real run, and its error does not outlive it', async () => {
    const docId = addAlert(1, {}, { auto_resolve_dry_run_at: NOW, auto_resolve_mode: 'dry_run', auto_resolve_error: 'not_found' });
    expect(await pass('enabled')).toMatchObject({ patched: 1 });
    expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_mode: 'enabled', auto_resolve_error: null });
  });

  it('a real receipt also satisfies a dry run', async () => {
    addAlert(1, {}, { auto_resolved: true, auto_resolve_mode: 'enabled' });
    expect(await pass('dry_run')).toMatchObject({ candidates: 0 });
  });

  it('read-only with enabled sends nothing', async () => {
    const docId = addAlert(1);
    const result = await pass('enabled', { permission: 'read_only' });
    expect(result).toMatchObject({ candidates: 0, patched: 0, errors: [expect.stringMatching(/read-only/)] });
    expect(mockFetch).not.toHaveBeenCalled();
    expectNoReceipt(docId);
  });
});

describe('CortexAutoResolveService: candidates', () => {
  it.each<[string, Doc, Doc]>([
    ['not matched to a test', {}, { achilles_correlated: false }],
    ['without a test', {}, { achilles_test_uuid: null }],
    ['without a tenant', { tenant: undefined }, {}],
    ['no longer new', { status: 'in_progress' }, {}],
    ['of another document type', { doc_type: 'other' }, {}],
    ['already resolved by us', {}, { auto_resolved: true }],
  ])('an alert %s is no candidate', async (_name, over, f0rtika) => {
    addAlert(1, over, f0rtika);
    expect(await pass('enabled')).toMatchObject({ candidates: 0 });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('an alert of another tenant with the same number is never sent', async () => {
    const other = addAlert(1, {}, {}, URL_B);
    const before = store.get(other);
    // Its `tenant` alone is not trusted either: the _id has to be this tenant's.
    const relabelled = addAlert(2, { tenant: cortexTenantKey(URL_A) }, {}, URL_B);
    expect(await pass('enabled')).toMatchObject({ candidates: 1, skipped: 1, patched: 0 });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(store.get(other)).toEqual(before);
    expectNoReceipt(relabelled);

    addAlert(1);
    expect(await pass('enabled')).toMatchObject({ patched: 1 });
    expect(writes.map((w) => [w.host, w.id])).toEqual([[new URL(URL_A).hostname, '1']]);
    expect(store.get(other)).toEqual(before);
  });

  it.each(['not-a-uuid', `${uuid(1)}\nmore`, `${uuid(1)} `])('a test id that is no UUID (%j) is skipped before any request', async (bad) => {
    const docId = addAlert(1, {}, { achilles_test_uuid: bad });
    expect(await pass('enabled')).toMatchObject({ candidates: 1, skipped: 1, patched: 0 });
    expect(mockFetch).not.toHaveBeenCalled();
    expectNoReceipt(docId);
  });

  it('an alert id Cortex would refuse is shelved, and does not spoil the read of the others', async () => {
    const odd = cortexDocId(URL_A, 'x1');
    const docId = addAlert(1);
    store.set(odd, { ...store.get(docId), alert_id: 'x1' });
    expect(await pass('enabled')).toMatchObject({ candidates: 2, patched: 1, skipped: 1 });
    expect(reads.map((r) => r.ids)).toEqual([['1']]);
    expect(f0(odd)).toMatchObject({ auto_resolved: true, auto_resolve_error: 'invalid_id' });
    expect(store.get(odd)!.status).toBe('new');
  });

  it('takes the 30 oldest matches', async () => {
    for (let n = 35; n >= 1; n--) addAlert(n);
    expect(await pass('dry_run')).toMatchObject({ candidates: 30, wouldPatch: 30 });
    expect(reads.map((r) => r.ids)).toEqual([Array.from({ length: 30 }, (_v, i) => String(i + 1))]);
  });

  it('stops when its time is up; the rest waits for the next pass', async () => {
    const docs = [addAlert(1), addAlert(2)];
    onWrite = () => { vi.setSystemTime(Date.now() + 31_000); return null; };
    expect(await pass('enabled')).toMatchObject({ patched: 1 });
    expect(writes).toHaveLength(1);
    expectNoReceipt(docs[1]);
  });
});

describe('CortexAutoResolveService: the live status decides', () => {
  it('reads with the API version the tenant accepts', async () => {
    addAlert(1);
    await pass('dry_run', { api: 'v1' });
    expect(reads[0].path).toBe('/public_api/v1/alerts/get_alerts_multi_events');
  });

  it.each<AutoResolveMode>(['enabled', 'dry_run'])('%s: an alert under investigation stays, and its status is mirrored', async (mode) => {
    const docId = addAlert(1);
    live.set('1', 'STATUS_020_UNDER_INVESTIGATION');
    expect(await pass(mode)).toMatchObject({ candidates: 1, skipped: 1, patched: 0, wouldPatch: 0, errors: [] });
    expect(writes).toEqual([]);
    expect(store.get(docId)).toMatchObject({ status: 'in_progress', resolved_at: null });
    expectNoReceipt(docId);
    expect(await pass(mode)).toMatchObject({ candidates: 0 });
  });

  it('an alert sent twice with two statuses is not new', async () => {
    addAlert(1);
    onRead = () => json({ reply: { total_count: 2, alerts: [rawAlert('1', NEW), rawAlert('1', RESOLVED)] } });
    expect(await pass('enabled')).toMatchObject({ skipped: 1, patched: 0 });
    expect(writes).toEqual([]);
  });

  it('an alert whose answer has no status is not new', async () => {
    addAlert(1);
    onRead = () => json({ reply: { total_count: 1, alerts: [{ alert_id: '1', host_name: 'WIN-HOST-01' }] } });
    expect(await pass('enabled')).toMatchObject({ skipped: 1, patched: 0 });
    expect(writes).toEqual([]);
  });

  it('an answer without any of the candidates shelves nothing', async () => {
    const docs = [addAlert(1), addAlert(2)];
    onRead = () => json({ reply: { total_count: 1, alerts: [rawAlert('99', NEW)] } });
    const result = await pass('enabled');
    expect(result).toMatchObject({ candidates: 2, patched: 0, skipped: 2 });
    expect(result.errors).toEqual([expect.stringMatching(/none of the 2/)]);
    expect(writes).toEqual([]);
    docs.forEach(expectNoReceipt);
  });

  it('one missing among others is shelved as not_found, and not marked resolved', async () => {
    const [gone, other] = [addAlert(1), addAlert(2)];
    live.delete('1');
    expect(await pass('enabled')).toMatchObject({ candidates: 2, skipped: 1, patched: 1 });
    expect(writes.map((w) => w.id)).toEqual(['2']);
    expect(f0(gone)).toMatchObject({ auto_resolved: true, auto_resolve_mode: 'enabled', auto_resolve_error: 'not_found' });
    expect(store.get(gone)).toMatchObject({ status: 'new', resolved_at: null });
    expect(f0(other).auto_resolve_error).toBeNull();
  });

  it('not_found in a dry run is a dry-run receipt', async () => {
    const gone = addAlert(1);
    addAlert(2);
    live.delete('1');
    await pass('dry_run');
    expect(f0(gone)).toMatchObject({ auto_resolve_dry_run_at: expect.any(String), auto_resolve_mode: 'dry_run', auto_resolve_error: 'not_found' });
    expect(f0(gone)).not.toHaveProperty('auto_resolved');
  });

  it.each([
    ['a 403', () => json({}, 403)],
    ['a 500', () => json({}, 500)],
    ['a reply of another shape', () => json({ reply: {} })],
  ])('after %s to the re-read nothing is acted on', async (_name, answer) => {
    const docId = addAlert(1);
    onRead = answer;
    const result = await pass('enabled');
    expect(result).toMatchObject({ candidates: 1, patched: 0, errors: [expect.stringMatching(/live status/)] });
    expect(writes).toEqual([]);
    expect(store.get(docId)!.status).toBe('new');
    expectNoReceipt(docId);
  });
});

describe('CortexAutoResolveService: the write', () => {
  it.each([
    [403, /may not change alerts/],
    [401, /Check the API key/],
    [404, /HTTP 404/],
  ])('a %i stops the pass after one request', async (status, hint) => {
    const docs = [addAlert(1), addAlert(2)];
    onWrite = () => json({}, status);
    const result = await pass('enabled');
    expect(writes).toHaveLength(1);
    expect(result).toMatchObject({ patched: 0, errors: [expect.stringMatching(hint)] });
    for (const docId of docs) {
      expect(store.get(docId)!.status).toBe('new');
      expectNoReceipt(docId);
    }
  });

  it('an id not in the reply is not_applied, not resolved', async () => {
    const [first, second] = [addAlert(1), addAlert(2)];
    onWrite = (id) => (id === '1' ? json({ reply: [] }) : null);
    const result = await pass('enabled');
    expect(result).toMatchObject({ patched: 1, errors: ['1: not_applied'] });
    expect(f0(first)).toMatchObject({ auto_resolved: true, auto_resolve_error: 'not_applied' });
    expect(store.get(first)).toMatchObject({ status: 'new', resolved_at: null });
    expect(store.get(second)!.status).toBe('resolved');
  });

  it('after a timeout there is no receipt, and the next pass mirrors resolved without a second write', async () => {
    const docId = addAlert(1);
    onWrite = (id) => {
      live.set(id, RESOLVED);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const result = await pass('enabled');
    expect(result).toMatchObject({ patched: 0, errors: [expect.stringMatching(/^1: .*no complete answer/)] });
    expect(store.get(docId)!.status).toBe('new');
    expectNoReceipt(docId);

    expect(await pass('enabled')).toMatchObject({ candidates: 1, patched: 0, skipped: 1, errors: [] });
    expect(writes).toHaveLength(1);
    expect(store.get(docId)).toMatchObject({ status: 'resolved', resolved_at: expect.any(String) });
    expectNoReceipt(docId);
  });

  it('a reply of another shape resolves nothing here, and the next alert still goes', async () => {
    const docId = addAlert(1);
    addAlert(2);
    onWrite = (id) => (id === '1' ? json({ reply: true }) : null);
    expect(await pass('enabled')).toMatchObject({ patched: 1, errors: [expect.stringMatching(/unexpected reply/)] });
    expectNoReceipt(docId);
  });

  it('a receipt that could not be stored is reported, and the alert is not sent again', async () => {
    addAlert(1);
    es.update.mockRejectedValueOnce(new Error('es unreachable'));
    expect(await pass('enabled')).toMatchObject({ patched: 1, errors: [expect.stringMatching(/^1: .*es unreachable/)] });
    expect(await pass('enabled')).toMatchObject({ patched: 0, skipped: 1, errors: [] });
    expect(writes).toHaveLength(1);
  });

  it('never throws: a failing search is an error in the result', async () => {
    es.search.mockRejectedValueOnce(new Error('es unreachable'));
    expect(await pass('enabled')).toMatchObject({ candidates: 0, errors: [expect.stringMatching(/es unreachable/)] });
  });

  it('only alert documents of the Cortex index are changed', async () => {
    addAlert(1);
    await pass('enabled');
    for (const [req] of es.update.mock.calls) expect(req.index).toBe('achilles-cortex');
  });
});
