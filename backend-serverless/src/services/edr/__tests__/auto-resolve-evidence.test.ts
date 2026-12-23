import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CrowdStrikeAutoResolveService } from '../../crowdstrike/auto-resolve.service.js';
import { DefenderAutoResolveService } from '../../defender/auto-resolve.service.js';
import { alertNamesTest, EVIDENCE_HOLDS_UUID } from '../auto-resolve-evidence.js';

// Auto-resolve closes an alert only when the alert's own evidence names its
// test. Mirrors backend/'s auto-resolve-evidence.vendors.test.ts.

type Mode = 'enabled' | 'dry_run';
interface Evidence { evidence_filenames?: string[]; evidence_filepaths?: string[] }
type Doc = Evidence & { alert_id: string; f0rtika: { achilles_test_uuid: string } };
type Clause = { bool?: { should?: Array<{ regexp?: Record<string, { value: string }> }> } };

const uuid = (n: number) => `${String(n).padStart(8, '0')}-2222-3333-4444-555555555555`;

const VENDORS = [
  {
    name: 'defender',
    async pass(es: never, mode: Mode) {
      const updateAlert = vi.fn(async (_id: string) => undefined);
      const client = { updateAlert, addAlertComment: vi.fn(async () => undefined) };
      const result = await new DefenderAutoResolveService(es, client as never, mode).runAutoResolvePass();
      return { result, closed: updateAlert.mock.calls.map(([id]) => id) };
    },
  },
  {
    name: 'crowdstrike',
    async pass(es: never, mode: Mode) {
      const updateAlerts = vi.fn(async (_ids: string[]) => ({ resourcesAffected: 1, errors: [] }));
      const result = await new CrowdStrikeAutoResolveService(es, { updateAlerts } as never, mode).runAutoResolvePass();
      return { result, closed: updateAlerts.mock.calls.flatMap(([ids]) => ids) };
    },
  },
];

describe.each(VENDORS)('auto-resolve closes only an alert that names its test: $name', (vendor) => {
  /** In the order of their match, oldest first. */
  let store: Doc[];
  /** Only the fields the search asked for; `f0rtika.*` is always asked for whole here. */
  const returned = (doc: Doc, fields?: string[]) =>
    Object.fromEntries(Object.entries(doc).filter(([key]) => fields === undefined || fields.some((f) => f.split('.')[0] === key)));
  /** Applies the evidence clause of the query as Elasticsearch does: a whole-value match on `.keyword`. */
  const search = vi.fn(async (req: { size: number; query: { bool: { filter: Clause[] } }; _source?: string[] }) => {
    const patterns = req.query.bool.filter.flatMap((c) => c.bool?.should ?? []).flatMap((c) => Object.entries(c.regexp ?? {}))
      .filter(([path]) => path.endsWith('.keyword'));
    const selected = (doc: Doc) => patterns.length === 0 || patterns.some(([path, { value }]) =>
      (doc[path.slice(0, -'.keyword'.length) as keyof Evidence] ?? []).some((v) => new RegExp(`^(?:${value})$`).test(v)));
    return { hits: { hits: store.filter(selected).slice(0, req.size).map((d) => ({ _id: `doc-${d.alert_id}`, _index: 'alerts', _source: returned(d, req._source) })) } };
  });
  const update = vi.fn(async (_req: { id: string }) => ({}));
  const add = (n: number, evidence: Evidence) => {
    store.push({ alert_id: `a${n}`, f0rtika: { achilles_test_uuid: uuid(n) }, ...evidence });
  };
  const run = async (mode: Mode) => {
    const { result, closed } = await vendor.pass({ search, update } as never, mode);
    return { result, closed, receipts: update.mock.calls.map(([u]) => u.id) };
  };
  const byNameOnly: Evidence = { evidence_filenames: ['tailscaled.exe'], evidence_filepaths: ['c:\\program files\\tailscale\\tailscaled.exe'] };
  const otherUuid: Evidence = { evidence_filenames: ['tailscale.exe'], evidence_filepaths: [`c:\\package cache\\{${uuid(9999)}}\\tailscale.exe`] };

  beforeEach(() => {
    store = [];
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each<Mode>(['enabled', 'dry_run'])('%s: a match by name only stays open, without an error or a receipt', async (mode) => {
    add(1, byNameOnly);
    add(2, otherUuid);
    add(3, {});
    const { result, closed, receipts } = await run(mode);
    expect(result).toMatchObject({ candidates: 0, patched: 0, wouldPatch: 0, skipped: 0, errors: [] });
    expect(closed).toEqual([]);
    expect(receipts).toEqual([]);
  });

  it.each<[string, Evidence]>([
    ['a file name', { evidence_filenames: ['cmd.exe', `${uuid(1)}-t1059.001.exe`] }],
    ['a path', { evidence_filenames: ['tool.exe'], evidence_filepaths: [`c:\\f0\\${uuid(1)}\\tool.exe`] }],
  ])('an alert that names its test in %s is closed, and listed in a dry run', async (_name, evidence) => {
    add(1, evidence);
    expect(await run('dry_run')).toMatchObject({ result: { candidates: 1, wouldPatch: 1 }, closed: [] });
    expect(await run('enabled')).toMatchObject({ result: { candidates: 1, patched: 1 }, closed: ['a1'] });
  });

  it.each<Mode>(['enabled', 'dry_run'])('%s: older matches by name only take no place in the queue', async (mode) => {
    for (let n = 1; n <= 600; n++) add(n, byNameOnly);
    for (let n = 601; n <= 660; n++) add(n, otherUuid);
    add(700, { evidence_filenames: [`${uuid(700)}.exe`] });
    const { result, receipts } = await run(mode);
    expect(result).toMatchObject({ candidates: 1, errors: [] });
    expect(receipts).toEqual(['doc-a700']);
  });
});

describe('the rule', () => {
  const ID = 'abcdefab-2222-4333-8444-555555555555';

  it('the search covers a field mapped as text with .keyword, and one mapped as a keyword itself', () => {
    const should = (EVIDENCE_HOLDS_UUID.bool?.should ?? []) as Array<{ regexp: Record<string, { value: string }> }>;
    expect(should.map((c) => Object.keys(c.regexp)[0]).sort()).toEqual([
      'evidence_filenames', 'evidence_filenames.keyword', 'evidence_filepaths', 'evidence_filepaths.keyword',
    ]);
    for (const { regexp } of should) {
      const whole = new RegExp(`^(?:${Object.values(regexp)[0].value})$`);
      expect(whole.test(`c:\\f0\\${ID}-t1059.exe`)).toBe(true);
      expect(whole.test('c:\\program files\\tailscale\\tailscaled.exe')).toBe(false);
    }
    expect(EVIDENCE_HOLDS_UUID.bool?.minimum_should_match).toBe(1);
  });

  it('only a whole UUID can be named, in any case', () => {
    const source = { evidence_filenames: [`${ID}.exe`], evidence_filepaths: ['c:\\f0\\bundle-a.exe'] };
    expect(alertNamesTest(source, ID)).toBe(true);
    expect(alertNamesTest(source, ID.toUpperCase())).toBe(true);
    for (const id of ['', 'a', 'bundle-a', ID.slice(0, 13), `${ID}.exe`, ID.replaceAll('-', '')]) expect(alertNamesTest(source, id)).toBe(false);
  });
});
