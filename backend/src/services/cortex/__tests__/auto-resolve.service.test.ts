import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CortexAutoResolveService } from '../auto-resolve.service.js';
import { CortexClient, __resetCortexRateLimitersForTests } from '../cortex-client.js';
import { cortexDocId, cortexTenantKey } from '../normalize.js';
import { field, matchesQuery, pickSource } from '../../../__tests__/helpers/esQuery.js';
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
  search: vi.fn(async (req: { index: string; size: number; query: Doc; sort: Array<Record<string, { order: string }>>; _source?: string[] }) => {
    expect(req.index).toBe('achilles-cortex');
    const [path, { order }] = Object.entries(req.sort[0])[0];
    expect(order).toBe('asc');
    const hits = [...store].filter(([, doc]) => matchesQuery(doc, req.query))
      .sort(([, a], [, b]) => String(field(a, path)).localeCompare(String(field(b, path))))
      .slice(0, req.size).map(([_id, doc]) => ({ _id, _index: 'achilles-cortex', _source: pickSource(doc, req._source) }));
    return { hits: { hits } };
  }),
  get: vi.fn(async ({ id }: { index: string; id: string }) => (
    { _id: id, _source: store.get(id), _seq_no: seq.get(id) ?? 0, _primary_term: 1 }
  )),
  update: vi.fn(async ({ id, doc, if_seq_no }: { index: string; id: string; doc: Doc; if_seq_no?: number }) => {
    const current = seq.get(id) ?? 0;
    if (if_seq_no !== undefined && if_seq_no !== current) throw new Error('version_conflict_engine_exception');
    seq.set(id, current + 1);
    store.set(id, merge(store.get(id)!, doc));
  }),
};
/** Change number per document, as Elasticsearch counts them. */
let seq: Map<string, number>;
let allowed: () => boolean;

/** A stored alert matched to a test, new in Cortex too. */
function addAlert(n: number, over: Doc = {}, f0rtika: Doc = {}, url = URL_A): string {
  const id = String(n);
  const docId = cortexDocId(url, id);
  store.set(docId, {
    doc_type: 'alert', tenant: cortexTenantKey(url), alert_id: id, status: 'new', resolved_at: null, created_at: '2026-12-01T00:00:00.000Z',
    evidence_filenames: ['powershell.exe', `${uuid(n)}-t1059.001.exe`], evidence_filepaths: [],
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
  const running = new CortexAutoResolveService(es as never, client, mode, URL_A, api, () => allowed()).runAutoResolvePass(opts);
  await vi.runAllTimersAsync();
  return running;
}
const f0 = (docId: string) => store.get(docId)!.f0rtika as Doc;
const RECEIPT_FIELDS = ['auto_resolved', 'auto_resolved_at', 'auto_resolve_mode', 'auto_resolve_error', 'auto_resolve_dry_run_at', 'auto_resolve_attempted_at'];
const expectNoReceipt = (docId: string) => {
  for (const name of RECEIPT_FIELDS) expect(f0(docId), name).not.toHaveProperty(name);
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) });
  vi.clearAllMocks();
  mockFetch.mockImplementation(cortex);
  live = new Map();
  store = new Map();
  seq = new Map();
  allowed = () => true;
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

const unclear = (): Response => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
const MARK = 'auto_resolve_attempted_at';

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
    ['older than 30 days', { created_at: '2026-11-22T11:00:00.000Z' }, {}],
    ['without a time', { created_at: null }, {}],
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
    addAlert(2, {}, { achilles_test_uuid: bad });
    const result = await pass('enabled');
    expect(result).toMatchObject({ candidates: 2, skipped: 2, patched: 0, errors: [expect.stringMatching(/^2 alert\(s\) skipped: .*not a UUID/)] });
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
    expect(await pass('enabled')).toMatchObject({ patched: 1, leftForNextPass: 1, errors: [] });
    expect(writes).toHaveLength(1);
    expectNoReceipt(docs[1]);
  });
});

describe('CortexAutoResolveService: only an alert that names its test', () => {
  const TOOL = 'c:\\program files\\tailscale\\tailscaled.exe';
  const byNameOnly: Doc = { evidence_filenames: ['tailscaled.exe'], evidence_filepaths: [TOOL] };
  const MODES: AutoResolveMode[] = ['enabled', 'dry_run'];
  const acted = (mode: AutoResolveMode, n: number) => (mode === 'enabled' ? { patched: n } : { wouldPatch: n });

  it.each(MODES)('%s: a match by the name of the bundle, or by a folder, is left alone', async (mode) => {
    const docs = [
      addAlert(1, byNameOnly),
      addAlert(2, { evidence_filenames: ['tool.exe'], evidence_filepaths: ['c:\\f0\\tool.exe'] }),
      addAlert(3, { evidence_filenames: undefined, evidence_filepaths: null }),
      // Another UUID: of another test, or of an installer.
      addAlert(4, { evidence_filenames: [`${uuid(99)}.exe`], evidence_filepaths: [`c:\\package cache\\{${uuid(98)}}\\tailscale.exe`] }),
    ];
    const before = docs.map((d) => store.get(d));
    expect(await pass(mode)).toMatchObject({ candidates: 0, patched: 0, wouldPatch: 0, errors: [] });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(docs.map((d) => store.get(d))).toEqual(before);
  });

  it.each<[string, Doc]>([
    ['the orchestrator', { evidence_filenames: [`${uuid(1)}.exe`], evidence_filepaths: [] }],
    ['a stage', { evidence_filenames: [`${uuid(1)}-t1059.001.exe`], evidence_filepaths: [] }],
    ['a folder in a path', { evidence_filenames: ['tool.exe'], evidence_filepaths: [`c:\\f0\\${uuid(1)}\\tool.exe`] }],
    ['a single value, no list', { evidence_filenames: `${uuid(1)}.exe`, evidence_filepaths: null }],
  ])('the test is named by %s', async (_name, evidence) => {
    addAlert(1, evidence);
    expect(await pass('dry_run')).toMatchObject({ candidates: 1, wouldPatch: 1 });
    addAlert(1, evidence);
    expect(await pass('enabled')).toMatchObject({ candidates: 1, patched: 1 });
  });

  it('upper and lower case are the same', async () => {
    const id = 'abcdefab-2222-3333-4444-555555555555';
    addAlert(1, { evidence_filenames: [`${id}.exe`] }, { achilles_test_uuid: id.toUpperCase() });
    expect(await pass('enabled')).toMatchObject({ patched: 1 });
  });

  it.each(MODES)('%s: older matches that do not name their test take no place in the queue', async (mode) => {
    for (let n = 1; n <= 40; n++) addAlert(n, byNameOnly);
    for (let n = 41; n <= 80; n++) addAlert(n, { evidence_filenames: ['tailscale.exe'], evidence_filepaths: [`c:\\package cache\\{${uuid(99)}}\\tailscale.exe`] });
    addAlert(81);
    expect(await pass(mode)).toMatchObject({ candidates: 1, ...acted(mode, 1) });
    expect(reads.map((r) => r.ids)).toEqual([['81']]);
  });

  it('evidence that changed since the search is looked at again before the write', async () => {
    const docId = addAlert(1);
    const stale = structuredClone(store.get(docId)!);
    Object.assign(store.get(docId)!, byNameOnly);
    es.search.mockResolvedValueOnce({ hits: { hits: [] } })
      .mockResolvedValueOnce({ hits: { hits: [{ _id: docId, _index: 'achilles-cortex', _source: stale }] } });
    expect(await pass('enabled')).toMatchObject({ candidates: 1, skipped: 1, patched: 0, errors: [] });
    expect(writes).toEqual([]);
    expectNoReceipt(docId);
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
    ['a reply that says it is not complete', () => json({ reply: { total_count: 2, alerts: [rawAlert('1', NEW)] } })],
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
    [429, /HTTP 429/],
  ])('a %i stops the pass after one request', async (status, hint) => {
    const docs = [addAlert(1), addAlert(2)];
    onWrite = () => json({}, status);
    const result = await pass('enabled');
    expect(writes).toHaveLength(1);
    expect(result).toMatchObject({ patched: 0, leftForNextPass: 2, errors: [expect.stringMatching(hint)] });
    for (const docId of docs) {
      expect(store.get(docId)!.status).toBe('new');
      expect(f0(docId)).not.toHaveProperty('auto_resolved');
      expect(f0(docId).auto_resolve_attempted_at ?? null).toBeNull();
    }
    // Nothing was applied, so the next pass may try again.
    onWrite = () => null;
    expect(await pass('enabled')).toMatchObject({ candidates: 2, patched: 2 });
  });

  it('a 400 clears the mark, stops the pass and shelves nothing', async () => {
    const docs = [addAlert(1), addAlert(2)];
    onWrite = () => json({ reply: { err_msg: 'bad request' } }, 400);
    expect(await pass('enabled')).toMatchObject({ patched: 0, leftForNextPass: 2, errors: [expect.stringMatching(/^1: .*HTTP 400/)] });
    expect(writes).toHaveLength(1);
    expect(f0(docs[0]).auto_resolve_attempted_at).toBeNull();
    for (const docId of docs) {
      expect(store.get(docId)!.status).toBe('new');
      expect(f0(docId)).not.toHaveProperty('auto_resolved');
      expect(f0(docId)).not.toHaveProperty('auto_resolve_error');
    }
    onWrite = () => null;
    expect(await pass('enabled')).toMatchObject({ candidates: 2, patched: 2, errors: [] });
  });

  it('an id not in the reply is not_applied, not resolved', async () => {
    const [first, second] = [addAlert(1), addAlert(2)];
    onWrite = (id) => (id === '1' ? json({ reply: [] }) : null);
    const result = await pass('enabled');
    expect(result).toMatchObject({ patched: 1, errors: ['1: not_applied'] });
    expect(f0(first)).toMatchObject({ auto_resolved: true, auto_resolve_error: 'not_applied', auto_resolve_attempted_at: null });
    expect(store.get(first)).toMatchObject({ status: 'new', resolved_at: null });
    expect(store.get(second)!.status).toBe('resolved');
  });

  it('takes the ids from reply.alerts_ids too', async () => {
    const docId = addAlert(1);
    onWrite = (id) => json({ reply: { alerts_ids: [Number(id)] } });
    expect(await pass('enabled')).toMatchObject({ patched: 1, errors: [] });
    expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_error: null, [MARK]: null });
  });

  it('logs each real resolve with the alert id and the test, and nothing else of the alert', async () => {
    addAlert(1, { alert_title: 'Example title' });
    await pass('enabled');
    expect(vi.mocked(console.log).mock.calls).toEqual([[`[Cortex-AutoResolve] resolved id=1 test_uuid=${uuid(1)}`]]);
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

describe('CortexAutoResolveService: the opt-in ends during a pass', () => {
  it('switching off during the first write stops the second', async () => {
    const docs = [addAlert(1), addAlert(2)];
    onWrite = () => { allowed = () => false; return null; };
    expect(await pass('enabled')).toMatchObject({ patched: 1, leftForNextPass: 1, errors: [] });
    expect(writes.map((w) => w.id)).toEqual(['1']);
    expect(f0(docs[0])).toMatchObject({ auto_resolved: true, auto_resolve_error: null });
    expectNoReceipt(docs[1]);
  });

  it('switching off after the mark was stored sends nothing and clears the mark', async () => {
    const docId = addAlert(1);
    allowed = () => !f0(docId)[MARK];
    expect(await pass('enabled')).toMatchObject({ patched: 0, leftForNextPass: 1, errors: [] });
    expect(writes).toEqual([]);
    expect(f0(docId)[MARK]).toBeNull();
    expect(f0(docId)).not.toHaveProperty('auto_resolved');
  });

  it('a mark that could not be cleared stays, and keeps the alert from being sent', async () => {
    const docId = addAlert(1);
    allowed = () => {
      if (!f0(docId)[MARK]) return true;
      es.update.mockRejectedValueOnce(new Error('es unreachable'));
      return false;
    };
    expect(await pass('enabled')).toMatchObject({ errors: [expect.stringMatching(/es unreachable/)] });
    expect(f0(docId)[MARK]).toEqual(expect.any(String));
    allowed = () => true;
    await pass('enabled');
    expect(writes).toEqual([]);
  });

  it('a check that throws counts as no', async () => {
    addAlert(1);
    allowed = () => { throw new Error('settings unreadable'); };
    expect(await pass('enabled')).toMatchObject({ patched: 0, leftForNextPass: 1 });
    expect(writes).toEqual([]);
  });

  it('a dry run stops too, without a receipt', async () => {
    const docs = [addAlert(1), addAlert(2)];
    allowed = () => !f0(docs[0]).auto_resolve_dry_run_at;
    expect(await pass('dry_run')).toMatchObject({ wouldPatch: 1, leftForNextPass: 1 });
    expectNoReceipt(docs[1]);
  });
});

describe('CortexAutoResolveService: never twice', () => {
  it('the mark is stored before the write', async () => {
    const docId = addAlert(1);
    let atWrite: unknown;
    onWrite = () => { atWrite = f0(docId)[MARK]; return null; };
    await pass('enabled');
    expect(atWrite).toEqual(expect.any(String));
    expect(f0(docId)[MARK]).toBeNull();
  });

  it('without a stored mark nothing is sent', async () => {
    const docId = addAlert(1);
    es.update.mockRejectedValueOnce(new Error('es unreachable'));
    expect(await pass('enabled')).toMatchObject({ patched: 0, skipped: 1, errors: [expect.stringMatching(/^1: .*es unreachable/)] });
    expect(writes).toEqual([]);
    expectNoReceipt(docId);
  });

  it.each([
    ['a mark', { [MARK]: NOW }],
    ['a receipt', { auto_resolved: true }],
  ])('%s the search did not show yet is found before the write', async (_name, f0rtika) => {
    const docId = addAlert(1);
    const stale = structuredClone(store.get(docId)!);
    store.set(docId, merge(stale, { f0rtika }));
    // The search for marked alerts comes first, then the one for candidates.
    es.search.mockResolvedValueOnce({ hits: { hits: [] } })
      .mockResolvedValueOnce({ hits: { hits: [{ _id: docId, _index: 'achilles-cortex', _source: stale }] } });
    expect(await pass('enabled')).toMatchObject({ candidates: 1, skipped: 1, patched: 0 });
    expect(writes).toEqual([]);
  });

  it('an alert whose stored status changed since the search is not sent', async () => {
    const docId = addAlert(1);
    const stale = structuredClone(store.get(docId)!);
    store.get(docId)!.status = 'in_progress';
    es.search.mockResolvedValueOnce({ hits: { hits: [] } })
      .mockResolvedValueOnce({ hits: { hits: [{ _id: docId, _index: 'achilles-cortex', _source: stale }] } });
    expect(await pass('enabled')).toMatchObject({ candidates: 1, skipped: 1, patched: 0, errors: [] });
    expect(writes).toEqual([]);
    expect(store.get(docId)!.status).toBe('in_progress');
    expectNoReceipt(docId);
  });

  it('a slow mark past the deadline sends nothing and clears the mark', async () => {
    const docs = [addAlert(1), addAlert(2)];
    es.get.mockImplementationOnce(async ({ id }) => {
      vi.setSystemTime(Date.now() + 31_000);
      return { _id: id, _source: store.get(id), _seq_no: 0, _primary_term: 1 };
    });
    expect(await pass('enabled')).toMatchObject({ patched: 0, leftForNextPass: 2, errors: [] });
    expect(writes).toEqual([]);
    expect(f0(docs[0]).auto_resolve_attempted_at).toBeNull();
    expect(f0(docs[0])).not.toHaveProperty('auto_resolved');
    expectNoReceipt(docs[1]);
  });

  it('a document changed between the look and the mark is not sent', async () => {
    const docId = addAlert(1);
    es.get.mockImplementationOnce(async ({ id }) => {
      const seen = { _id: id, _source: store.get(id), _seq_no: 0, _primary_term: 1 };
      seq.set(id, 1);
      return seen;
    });
    expect(await pass('enabled')).toMatchObject({ patched: 0, skipped: 1, errors: [expect.stringMatching(/version_conflict/)] });
    expect(writes).toEqual([]);
    expectNoReceipt(docId);
  });

  it.each([
    ['a timeout', unclear],
    ['a network error', () => { throw new TypeError('fetch failed'); }],
    ['a body that breaks off', () => new Response(new ReadableStream({ start(c) { c.error(new TypeError('terminated')); } }))],
    ['a 503', () => json({}, 503)],
    ['a redirect', () => new Response(null, { status: 302 })],
    ['a reply of another shape', () => json({ reply: true })],
  ])('an unclear outcome stops the pass: %s', async (_name, answer) => {
    const docs = [addAlert(1), addAlert(2)];
    onWrite = answer;
    expect(await pass('enabled')).toMatchObject({ patched: 0, leftForNextPass: 1, errors: [expect.stringMatching(/^1: /)] });
    expect(writes).toHaveLength(1);
    expect(f0(docs[0])).toMatchObject({ [MARK]: expect.any(String) });
    expect(f0(docs[0])).not.toHaveProperty('auto_resolved');
    expect(store.get(docs[0])!.status).toBe('new');
    expectNoReceipt(docs[1]);
  });

  it('an unclear write that did apply gets its receipt at the next pass', async () => {
    const docId = addAlert(1);
    onWrite = (id) => { live.set(id, RESOLVED); return unclear(); };
    await pass('enabled');
    addAlert(2);
    reads = [];
    onWrite = () => null;
    expect(await pass('enabled')).toMatchObject({ candidates: 1, patched: 1, errors: [] });
    // One read for both.
    expect(reads.map((r) => r.ids)).toEqual([['1', '2']]);
    expect(writes.map((w) => w.id)).toEqual(['1', '2']);
    expect(store.get(docId)).toMatchObject({ status: 'resolved', resolved_at: expect.any(String) });
    expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_mode: 'enabled', auto_resolve_error: null, [MARK]: null });
  });

  it('it gets the receipt as well when the sync stored the new status first', async () => {
    const docId = addAlert(1, { status: 'resolved' }, { [MARK]: NOW });
    live.set('1', RESOLVED);
    await pass('enabled');
    expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_error: null });
  });

  it.each([
    ['new again', NEW, 'new'],
    ['under investigation', 'STATUS_020_UNDER_INVESTIGATION', 'in_progress'],
    ['resolved in another way', 'STATUS_060_RESOLVED_FALSE_POSITIVE', 'resolved'],
  ])('an unclear write is never sent again, even when the alert is %s', async (_name, status, mirrored) => {
    const docId = addAlert(1);
    onWrite = unclear;
    await pass('enabled');
    live.set('1', status);
    onWrite = () => null;
    expect(await pass('enabled')).toMatchObject({ candidates: 0, patched: 0, errors: ['1: unconfirmed'] });
    expect(store.get(docId)!.status).toBe(mirrored);
    expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_error: 'unconfirmed', [MARK]: null });

    live.set('1', NEW);
    store.get(docId)!.status = 'new';
    expect(await pass('enabled')).toMatchObject({ candidates: 0, errors: [] });
    expect(writes).toHaveLength(1);
  });

  it('a receipt that failed after a good write is settled by the next pass, without a second write', async () => {
    const docId = addAlert(1);
    onWrite = () => { es.update.mockRejectedValueOnce(new Error('es unreachable')); return null; };
    expect(await pass('enabled')).toMatchObject({ patched: 1, errors: [expect.stringMatching(/^1: .*es unreachable/)] });
    expect(f0(docId)[MARK]).toEqual(expect.any(String));
    expect(await pass('enabled')).toMatchObject({ candidates: 0, patched: 0, errors: [] });
    expect(writes).toHaveLength(1);
    expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_error: null, [MARK]: null });
  });

  it('a marked alert missing from the answer follows the not_found rule', async () => {
    const docId = addAlert(1, {}, { [MARK]: NOW });
    live.delete('1');
    expect(await pass('enabled')).toMatchObject({ errors: [expect.stringMatching(/none of the 1/)] });
    expect(f0(docId)[MARK]).toBe(NOW);
    addAlert(2);
    await pass('enabled');
    expect(f0(docId)).toMatchObject({ auto_resolved: true, auto_resolve_error: 'not_found', [MARK]: null });
  });

  it('a failed re-read, a dry run and another tenant leave a marked alert as it is', async () => {
    const docs = [addAlert(1, {}, { [MARK]: NOW }), addAlert(1, {}, { [MARK]: NOW }, URL_B)];
    const before = docs.map((d) => store.get(d));
    onRead = () => json({}, 403);
    await pass('enabled');
    onRead = () => null;
    expect(await pass('dry_run')).toMatchObject({ candidates: 0 });
    expect(docs.map((d) => store.get(d))).toEqual(before);
    await pass('enabled');
    expect(store.get(docs[1])).toEqual(before[1]);
  });

  it('settles the 30 oldest marks, beside 30 candidates', async () => {
    for (let n = 1; n <= 35; n++) addAlert(n, {}, { [MARK]: new Date(Date.parse(NOW) - n * 1000).toISOString() });
    for (let n = 101; n <= 135; n++) addAlert(n);
    onWrite = () => { allowed = () => false; return null; };
    await pass('enabled');
    expect(reads).toHaveLength(1);
    expect(new Set(reads[0].ids)).toEqual(new Set([...Array.from({ length: 30 }, (_v, i) => String(i + 6)), ...Array.from({ length: 30 }, (_v, i) => String(i + 101))]));
  });
});
