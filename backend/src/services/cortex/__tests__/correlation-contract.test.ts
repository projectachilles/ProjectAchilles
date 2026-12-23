// What the normalizer writes against what the shared correlation asks for: a
// provisional fixture, the real query builders and crediting rules, and the
// real enrichment pass. Only Elasticsearch is replaced, by a small evaluator
// that reads the index mapping, so a field stored in another form or under
// another name fails here.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CORTEX_INDEX_MAPPING } from '../index-management.js';
import { cortexDocId, cortexTenantKey, transformCortexAlert, type CortexAlertDoc } from '../normalize.js';
import { CortexAutoResolveService } from '../auto-resolve.service.js';
import { CortexEnrichmentService } from '../enrichment.service.js';
import { buildCrowdStrikeEvidenceQuery, buildStageCrowdStrikeEvidenceQuery } from '../../edr/evidence-correlation.js';
import { alertCredit, isStageFile, isTestFile } from '../../edr/multiTestEvidence.js';
import { buildHostTechniqueQuery, CORTEX_ADAPTER } from '../../reports/alertCorrelation.js';

const UUID = '11111111-2222-4333-8444-555555555555';
const DETECTED_AT = 1_798_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

const raw = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...JSON.parse(readFileSync(new URL('./fixtures/alert-v2-blocked_provisional.json', import.meta.url), 'utf8')) as object, ...over,
});
const stored = (over: Record<string, unknown> = {}): CortexAlertDoc => transformCortexAlert(raw(over))!;

// ── The evaluator: the query clauses the builders use, and nothing else ──
type Clause = Record<string, any>;
type Doc = Record<string, unknown>;
const mapping: Record<string, any> = CORTEX_INDEX_MAPPING.mappings.properties;

/** A field path's mapping and its values. */
function lookup(doc: Doc, path: string): { field: Record<string, any> | undefined; values: unknown[] } {
  let field: Record<string, any> | undefined = { properties: mapping };
  let value: unknown = doc;
  for (const name of path.split('.')) {
    if (field?.properties) value = (value as Doc | null | undefined)?.[name];
    field = field?.properties?.[name] ?? field?.fields?.[name];
  }
  return { field, values: [value].flat().filter((v) => v !== null && v !== undefined) };
}
/** The exact terms a field path is indexed as. A text field has none without `.keyword`: its tokens are not the value. */
function terms(doc: Doc, path: string): string[] {
  const { field, values } = lookup(doc, path);
  if (field?.type !== 'keyword' && field?.type !== 'boolean') return [];
  return values.map(String).filter((v) => v.length <= (field.ignore_above ?? Infinity));
}
const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.\\+?^${}()|[\]]/g, '\\$&')).join('.*')}$`, 's');

function matches(doc: Doc, query: Clause): boolean {
  const [[kind, body]] = Object.entries(query);
  const [field, arg] = Object.entries(body as Clause)[0];
  switch (kind) {
    case 'term': return terms(doc, field).includes(String(arg));
    case 'terms': return terms(doc, field).some((t) => (arg as string[]).includes(t));
    case 'wildcard': return terms(doc, field).some((t) => glob(arg.value).test(t));
    case 'regexp': return terms(doc, field).some((t) => new RegExp(`^(?:${arg.value})$`, 's').test(t));
    case 'exists': return lookup(doc, arg).values.length > 0;
    case 'range': {
      if (mapping[field]?.type !== 'date') throw new Error(`${field} is not mapped as a date`);
      const at = Date.parse(String(doc[field]));
      const days = /^now-(\d+)d$/.exec(arg.gte);
      return at >= (days ? Date.now() - Number(days[1]) * DAY : Date.parse(arg.gte)) && (arg.lte === undefined || at <= Date.parse(arg.lte));
    }
    case 'bool': {
      const { must = [], filter = [], must_not = [], should = [], minimum_should_match = 0, ...other } = body as Record<string, any>;
      if (Object.keys(other).length > 0) throw new Error(`bool: ${Object.keys(other).join()} is not supported here`);
      return [...must, ...filter].every((c) => matches(doc, c)) && !must_not.some((c: Clause) => matches(doc, c))
        && should.filter((c: Clause) => matches(doc, c)).length >= minimum_should_match;
    }
    default: throw new Error(`${kind} is not supported here`);
  }
}

const result = (control: string, endedAt: number, exit = 999) => ({
  _id: `result-${control}`, _index: 'achilles-results-org', sort: [endedAt],
  _source: {
    f0rtika: { test_uuid: `${UUID}::${control}`, control_id: control },
    routing: { event_time: iso(endedAt), hostname: 'win-host-01', run_started_at: iso(endedAt - 5 * MIN) },
    event: { ERROR: exit },
  },
});

/** The f0rtika.cortex_* flags the pass writes on each result, from these stored alerts. */
async function judge(alerts: CortexAlertDoc[], results: ReturnType<typeof result>[]): Promise<Record<string, Doc>> {
  const written: Record<string, Doc> = {};
  const client = {
    search: vi.fn(async () => ({ hits: { hits: results } })),
    msearch: vi.fn(async ({ searches }: { searches: Clause[] }) => ({
      responses: searches.filter((_s, i) => i % 2 === 1).map(({ query }) => {
        const hits = alerts.filter((a) => matches({ ...a }, query)).map((a) => ({ _id: a.alert_id, _source: a }));
        return { hits: { total: { value: hits.length }, hits } };
      }),
    })),
    bulk: vi.fn(async ({ operations }: { operations: Clause[] }) => {
      for (let i = 0; i < operations.length; i += 2) {
        if (operations[i].update._index !== 'achilles-cortex') written[operations[i].update._id] = operations[i + 1].doc.f0rtika;
      }
      return { items: [] };
    }),
  };
  const pass = await new CortexEnrichmentService(client as never, 'achilles-results-*').runEnrichmentPass();
  expect(pass.errors).toEqual([]);
  expect(client.msearch).toHaveBeenCalled();
  return written;
}

describe('a Cortex alert and the shared evidence queries', () => {
  const at = { test_uuid: `${UUID}::T1059.001`, routing_event_time: iso(DETECTED_AT + MIN), routing_hostname: 'win-host-01' };
  const stage = (control_id: string, over = {}) => matches({ ...stored() }, buildStageCrowdStrikeEvidenceQuery({ ...at, control_id, ...over })!);
  const wide = (over = {}) => matches({ ...stored() }, buildCrowdStrikeEvidenceQuery({ ...at, ...over })!);

  it('match the stage it names, not a sibling or a parent technique', () => {
    expect(stage('T1059.001')).toBe(true);
    expect(stage('T1055')).toBe(false);
    expect(stage('T1059')).toBe(false);
  });

  it('match the test it names, on its host and at its time only', () => {
    expect(wide()).toBe(true);
    for (const other of [
      { test_uuid: 'aaaaaaaa-2222-4333-8444-555555555555' }, { routing_hostname: 'win-host-02' }, { routing_event_time: iso(DETECTED_AT + DAY) },
    ]) {
      expect(wide(other), JSON.stringify(other)).toBe(false);
      expect(stage('T1059.001', other), JSON.stringify(other)).toBe(false);
    }
  });

  it('credit the block to its own stage and test', () => {
    const doc = stored();
    expect(doc.evidence_filenames.filter((f) => isStageFile(f, UUID, 'T1059.001'))).toHaveLength(1);
    expect(doc.evidence_filenames.some((f) => isStageFile(f, UUID, 'T1055'))).toBe(false);
    // No actions of its own per file, so the alert's `prevention_action` is used.
    expect(alertCredit({ ...doc }, (f) => isStageFile(f, UUID, 'T1059.001'), { ownActionsOnly: true })).toEqual({ counts: true, actions: null });
    expect(alertCredit({ ...doc }, (f) => isTestFile(f, UUID))).toEqual({ counts: true, actions: null });
    expect(doc.prevention_action).toBe('blocked');
  });
});

describe('what the enrichment pass makes of it', () => {
  it('a blocked stage is prevented; its sibling gets no stage flag', async () => {
    const flags = await judge([stored()], [result('T1059.001', DETECTED_AT + MIN), result('T1055', DETECTED_AT + 2 * MIN)]);
    expect(flags['result-T1059.001']).toMatchObject({ cortex_detected: true, cortex_stage_detected: true, cortex_stage_prevented: true, cortex_prevention_action: 'blocked' });
    expect(flags['result-T1055'].cortex_stage_detected).not.toBe(true);
    expect(flags['result-T1055'].cortex_stage_prevented).not.toBe(true);
  });

  it('a stage that ran to completion is detected, not prevented', async () => {
    const flags = (await judge([stored()], [result('T1059.001', DETECTED_AT + MIN, 101)]))['result-T1059.001'];
    expect(flags).toMatchObject({ cortex_detected: true, cortex_stage_detected: true });
    expect(flags.cortex_prevented).not.toBe(true);
    expect(flags.cortex_stage_prevented).not.toBe(true);
  });

  it('an old alert touched during a later run gives that run nothing', async () => {
    const laterRun = DETECTED_AT + 3 * DAY;
    // Still open, changed two minutes before the later run of the same test ended.
    const touched = stored({ last_modified_ts: laterRun - 2 * MIN });
    expect(touched).toMatchObject({ status: 'new', updated_at: iso(laterRun - 2 * MIN) });
    expect(await judge([touched], [result('T1059.001', laterRun)])).toEqual({});
    // Nor is it listed with that run in the report, by technique and host.
    const run = { key: 'k', testKey: UUID, hostname: 'win-host-01', completedAt: iso(laterRun), techniques: ['T1059.001'] };
    expect(matches({ ...touched }, buildHostTechniqueQuery(CORTEX_ADAPTER, run))).toBe(false);
    // The run it belongs to keeps it.
    expect(matches({ ...touched }, buildHostTechniqueQuery(CORTEX_ADAPTER, { ...run, completedAt: iso(DETECTED_AT + MIN) }))).toBe(true);
    expect((await judge([touched], [result('T1059.001', DETECTED_AT + MIN)]))['result-T1059.001']).toMatchObject({ cortex_stage_prevented: true });
  });
});

describe('from the alert to auto-resolve', () => {
  const URL = 'https://api-example.xdr.us.paloaltonetworks.com';
  const TOOL = 'C:\\Program Files\\Tailscale\\tailscaled.exe';
  const NO_FILES = Object.fromEntries(Object.keys(raw()).filter((k) => /_(?:image_)?(?:name|path)$/.test(k) && /process|file/.test(k)).map((k) => [k, null]));
  const nameOnly = (id: string) => raw({ ...NO_FILES, alert_id: id, actor_process_image_name: ['tailscaled.exe'], actor_process_image_path: [TOOL] });
  const inPath = (id: string) => raw({
    ...NO_FILES, alert_id: id, actor_process_image_name: ['tool.exe'], actor_process_image_path: [`C:\\F0\\${UUID.toUpperCase()}\\tool.exe`],
  });

  /** Stores the alerts, matches them to one result of a bundle named after a tool, and runs auto-resolve. */
  async function run(mode: 'enabled' | 'dry_run', alerts: Array<Record<string, unknown>>) {
    const store = new Map<string, Doc>(alerts.map((a) => (
      [cortexDocId(URL, String(a.alert_id)), { ...transformCortexAlert(a)!, tenant: cortexTenantKey(URL) }])));
    const update = (id: string, { f0rtika, ...rest }: Doc) => {
      const doc = store.get(id)!;
      store.set(id, { ...doc, ...rest, f0rtika: { ...(doc.f0rtika as Doc | undefined), ...(f0rtika as Doc) } });
    };
    const find = (query: Clause) => [...store].filter(([, doc]) => matches(doc, query)).map(([_id, _source]) => ({ _id, _source }));
    const base = result('T1059.001', DETECTED_AT + MIN);
    const es = {
      search: async ({ index, query, size }: Clause) => ({ hits: { hits: index === 'achilles-cortex'
        ? find(query).slice(0, size)
        : [{ ...base, _source: { ...base._source, f0rtika: { ...base._source.f0rtika, bundle_name: 'Tailscale Remote Access' } } }] } }),
      msearch: async ({ searches }: { searches: Clause[] }) => ({
        responses: searches.filter((_s, i) => i % 2 === 1).map(({ query }) => {
          const hits = find(query);
          return { hits: { total: { value: hits.length }, hits } };
        }),
      }),
      bulk: async ({ operations }: { operations: Clause[] }) => {
        for (let i = 0; i < operations.length; i += 2) {
          if (operations[i].update._index === 'achilles-cortex') update(operations[i].update._id, operations[i + 1].doc);
        }
        return { items: [] };
      },
      get: async ({ id }: Clause) => ({ _id: id, _source: store.get(id), _seq_no: 1, _primary_term: 1 }),
      update: async ({ id, doc }: Clause) => update(id, doc),
    };
    const sent: string[] = [];
    const client = {
      permissionMode: 'response' as const,
      getAlertsByIds: async (ids: string[]) => alerts.filter((a) => ids.includes(String(a.alert_id))),
      resolveAlertsAsSecurityTesting: async (ids: string[]) => { sent.push(...ids); return ids; },
    };
    const enrichment = await new CortexEnrichmentService(es as never, 'achilles-results-*').runEnrichmentPass();
    expect(enrichment.errors).toEqual([]);
    const tagged = [...store.values()].filter((d) => (d.f0rtika as Doc | undefined)?.achilles_test_uuid === UUID).map((d) => d.alert_id);
    const pass = await new CortexAutoResolveService(es as never, client, mode, URL, 'v2', () => true).runAutoResolvePass();
    expect(pass.errors).toEqual([]);
    const receipts = [...store.values()].filter((d) => {
      const f0 = d.f0rtika as Doc | undefined;
      return f0?.auto_resolved === true || f0?.auto_resolve_dry_run_at;
    }).map((d) => d.alert_id);
    return { tagged, sent, receipts };
  }

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each(['enabled', 'dry_run'] as const)('%s: an alert matched only by the bundle name is tagged, and never closed', async (mode) => {
    vi.useFakeTimers({ toFake: ['Date'], now: DETECTED_AT + 10 * MIN });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const older = Array.from({ length: 30 }, (_v, i) => String(i + 1));
    const { tagged, sent, receipts } = await run(mode, [...older.map(nameOnly), inPath('101'), raw({ alert_id: '102' })]);
    expect(tagged).toEqual([...older, '101', '102']);
    expect(sent).toEqual(mode === 'enabled' ? ['101', '102'] : []);
    expect(receipts).toEqual(['101', '102']);
  });
});
