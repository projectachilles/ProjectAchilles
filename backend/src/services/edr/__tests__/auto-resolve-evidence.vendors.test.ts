import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CrowdStrikeAutoResolveService } from '../../crowdstrike/auto-resolve.service.js';
import { DefenderAutoResolveService } from '../../defender/auto-resolve.service.js';
import { SentinelOneAutoResolveService } from '../../sentinelone/auto-resolve.service.js';
import { SophosAutoResolveService } from '../../sophos/auto-resolve.service.js';
import { field, matchesQuery, pickSource } from '../../../__tests__/helpers/esQuery.js';
import type { AutoResolvePassResult } from '../../../types/edr.js';

// One rule for every vendor: auto-resolve closes an alert only when the alert's
// own evidence names its test. Run against an in-memory index that evaluates
// the query. Cortex has the same checks in its own test file.

type Doc = Record<string, unknown>;
type Mode = 'enabled' | 'dry_run';
interface Vendor {
  name: string;
  /** What makes a stored alert of this vendor open. */
  open: Doc;
  /** Runs one pass and returns the ids of the alerts closed in the EDR. */
  pass(es: never, mode: Mode): Promise<{ result: AutoResolvePassResult; closed: string[] }>;
}

const alertId = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const uuid = (n: number) => `${String(n).padStart(8, '0')}-2222-3333-4444-555555555555`;

const VENDORS: Vendor[] = [
  {
    name: 'defender',
    open: { status: 'new' },
    async pass(es, mode) {
      const updateAlert = vi.fn(async (_id: string) => undefined);
      const client = { updateAlert, addAlertComment: vi.fn(async () => undefined) };
      const result = await new DefenderAutoResolveService(es, client as never, mode).runAutoResolvePass();
      return { result: result as AutoResolvePassResult, closed: updateAlert.mock.calls.map(([id]) => id) };
    },
  },
  {
    name: 'crowdstrike',
    open: { status: 'new' },
    async pass(es, mode) {
      const updateAlerts = vi.fn(async (_ids: string[]) => ({ resourcesAffected: 1, errors: [] }));
      const result = await new CrowdStrikeAutoResolveService(es, { updateAlerts } as never, mode).runAutoResolvePass();
      return { result: result as AutoResolvePassResult, closed: updateAlerts.mock.calls.flatMap(([ids]) => ids) };
    },
  },
  ...(['threats', 'cloud_detection_alerts'] as const).map((source): Vendor => ({
    name: `sentinelone (${source})`,
    open: { status: 'unresolved', source_type: source },
    async pass(es, mode) {
      const resolve = vi.fn(async (_ids: string[]) => ({ affected: 1 }));
      const client = {
        permissionMode: 'response',
        updateThreatIncidentStatus: resolve,
        updateAlertIncidentStatus: resolve,
        addThreatNote: vi.fn(async () => ({ affected: 1 })),
        listThreats: vi.fn(async (p: { ids: string[] }) => ({ data: p.ids.map((id) => ({ id, threatInfo: { incidentStatus: 'unresolved' } })) })),
        listCloudDetectionAlerts: vi.fn(async (p: { ids: string[] }) => ({ data: p.ids.map((id) => ({ alertInfo: { alertId: id, incidentStatus: 'unresolved' } })) })),
      };
      const result = await new SentinelOneAutoResolveService(es, client as never, mode, {}).runAutoResolvePass();
      return { result, closed: resolve.mock.calls.flatMap(([ids]) => ids) };
    },
  })),
  ...(['alert', 'xdr_detection'] as const).map((source): Vendor => ({
    name: `sophos (${source})`,
    open: { status: 'open', source_type: source },
    async pass(es, mode) {
      const acknowledgeAlert = vi.fn(async (_id: string) => ({}));
      const resolveDetections = vi.fn(async (_ids: string[]) => ({ updated: 1 }));
      const client = {
        permissionMode: 'response',
        getAlert: vi.fn(async () => ({ allowedActions: ['acknowledge'] })),
        acknowledgeAlert,
        graphql: vi.fn(async (_q: string, v: { in: { iDs: string[] } }) => ({ detectionRetrieveById: { alerts: { list: [{ id: v.in.iDs[0], status: 'OPEN' }] } } })),
        resolveDetections,
      };
      const result = await new SophosAutoResolveService(es, client as never, mode).runAutoResolvePass();
      return { result, closed: [...acknowledgeAlert.mock.calls.map(([id]) => id), ...resolveDetections.mock.calls.flatMap(([ids]) => ids)] };
    },
  })),
];

const MODES: Mode[] = ['enabled', 'dry_run'];
/** SentinelOne ids are numbers, Sophos' Common Alert ids are UUIDs; no other vendor minds. */
const idFor = (vendor: Vendor, n: number) => (vendor.name.startsWith('sentinelone') ? String(n) : alertId(n));

describe.each(VENDORS)('auto-resolve closes only an alert that names its test: $name', (vendor) => {
  let store: Map<string, Doc>;
  const es = {
    search: vi.fn(async (req: { size: number; query: Doc; sort: Array<Record<string, unknown>>; _source?: string[] }) => {
      const [path] = Object.keys(req.sort[0]);
      const hits = [...store].filter(([, doc]) => matchesQuery(doc, req.query))
        .sort(([, a], [, b]) => String(field(a, path)).localeCompare(String(field(b, path))))
        .slice(0, req.size).map(([_id, doc]) => ({ _id, _index: 'alerts', _source: pickSource(doc, req._source) }));
      return { hits: { hits } };
    }),
    update: vi.fn(async (_req: { id: string }) => ({})),
  };
  /** An open alert matched to test `n`; a higher number was matched later. */
  const add = (n: number, evidence: Doc, f0rtika: Doc = {}) => {
    store.set(`doc-${n}`, {
      doc_type: 'alert', alert_id: idFor(vendor, n), ...vendor.open, ...evidence,
      f0rtika: {
        achilles_correlated: true, achilles_test_uuid: uuid(n),
        achilles_matched_at: new Date(Date.parse('2026-12-01T00:00:00Z') + n * 1000).toISOString(), ...f0rtika,
      },
    });
  };
  const run = async (mode: Mode) => {
    const { result, closed } = await vendor.pass(es as never, mode);
    return { result, closed, receipts: es.update.mock.calls.map(([u]) => u.id) };
  };
  const acted = (mode: Mode, n: number) => ({ candidates: n, patched: mode === 'enabled' ? n : 0, wouldPatch: mode === 'dry_run' ? n : 0, skipped: 0, errors: [] });

  const byNameOnly: Doc = { evidence_filenames: ['tailscaled.exe'], evidence_filepaths: ['c:\\program files\\tailscale\\tailscaled.exe'] };

  beforeEach(() => {
    store = new Map();
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(MODES)('%s: a match by name only stays open, without an error or a receipt', async (mode) => {
    add(1, byNameOnly);
    add(2, { evidence_filenames: ['tool.exe'], evidence_filepaths: ['c:\\f0\\tool.exe'] });
    add(3, {});
    // The UUID of another test, and of an installer.
    add(4, { evidence_filenames: [`${uuid(99)}.exe`], evidence_filepaths: [`c:\\package cache\\{${uuid(98)}}\\tailscale.exe`] });
    const { result, closed, receipts } = await run(mode);
    expect(result).toMatchObject(acted(mode, 0));
    expect(closed).toEqual([]);
    expect(receipts).toEqual([]);
  });

  it.each<[string, Doc]>([
    ['the orchestrator', { evidence_filenames: [`${uuid(1)}.exe`], evidence_filepaths: [] }],
    ['a stage that started another program', { evidence_filenames: ['cmd.exe', `${uuid(1)}-t1059.001.exe`], evidence_filepaths: ['c:\\windows\\system32\\cmd.exe'] }],
    ['a path', { evidence_filenames: ['tool.exe'], evidence_filepaths: [`c:\\f0\\${uuid(1)}\\tool.exe`] }],
    ['a single value, no list', { evidence_filenames: `${uuid(1)}.exe` }],
  ])('the test is named by %s', async (_name, evidence) => {
    for (const mode of ['dry_run', 'enabled'] as const) {
      add(1, evidence);
      vi.clearAllMocks();
      const { result, closed, receipts } = await run(mode);
      expect(result).toMatchObject(acted(mode, 1));
      expect(closed).toEqual(mode === 'enabled' ? [idFor(vendor, 1)] : []);
      expect(receipts).toEqual(['doc-1']);
    }
  });

  it('a test id that is not a UUID is never proof, however it is stored', async () => {
    for (const [i, id] of ['e', 'tailscale', uuid(1).slice(0, 13), `${uuid(1)}::T1059`].entries()) {
      add(i + 1, { evidence_filenames: [`${uuid(1)}.exe`, `${id}.exe`], evidence_filepaths: ['c:\\program files\\tailscale\\tailscaled.exe'] }, { achilles_test_uuid: id });
    }
    const { result, closed, receipts } = await run('enabled');
    expect(result).toMatchObject(acted('enabled', 0));
    expect(closed).toEqual([]);
    expect(receipts).toEqual([]);
  });

  it('the case of the stored test id does not matter', async () => {
    const id = 'abcdefab-2222-3333-4444-555555555555';
    add(1, { evidence_filenames: [`${id}.exe`] }, { achilles_test_uuid: id.toUpperCase() });
    expect((await run('enabled')).result).toMatchObject(acted('enabled', 1));
  });

  it.each(MODES)('%s: older matches by name only take no place in the queue', async (mode) => {
    // More than are read at once: these the search itself must leave out.
    for (let n = 1; n <= 600; n++) add(n, byNameOnly);
    // With some other UUID, which only the exact check can tell apart.
    for (let n = 601; n <= 660; n++) add(n, { evidence_filenames: ['tailscale.exe'], evidence_filepaths: [`c:\\package cache\\{${uuid(9999)}}\\tailscale.exe`] });
    add(700, { evidence_filenames: [`${uuid(700)}.exe`] });
    const { result, receipts } = await run(mode);
    expect(result).toMatchObject(acted(mode, 1));
    expect(receipts).toEqual(['doc-700']);
  });

  it('still takes at most 30 alerts a pass, the oldest match first', async () => {
    for (let n = 40; n >= 1; n--) add(n, { evidence_filenames: [`${uuid(n)}.exe`] });
    const { result, receipts } = await run('dry_run');
    expect(result).toMatchObject(acted('dry_run', 30));
    expect(receipts).toEqual(Array.from({ length: 30 }, (_, i) => `doc-${i + 1}`));
  });
});
