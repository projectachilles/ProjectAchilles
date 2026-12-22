// What the normalizer writes against what the shared correlation asks for: a
// provisional fixture, the real query builders and crediting rules, and the
// real enrichment pass. Only Elasticsearch is replaced, by a small evaluator
// that reads the index mapping, so a field stored in another form or under
// another name fails here.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CORTEX_INDEX_MAPPING } from '../index-management.js';
import { transformCortexAlert, type CortexAlertDoc } from '../normalize.js';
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

/** The exact terms a field path is indexed as. A text field has none without `.keyword`: its tokens are not the value. */
function terms(doc: Doc, path: string): string[] {
  const [name, sub] = path.split('.');
  const field = sub ? mapping[name]?.fields?.[sub] : mapping[name];
  if (field?.type !== 'keyword') return [];
  return [doc[name]].flat().filter((v) => v !== null && v !== undefined).map(String).filter((v) => v.length <= (field.ignore_above ?? Infinity));
}
const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.\\+?^${}()|[\]]/g, '\\$&')).join('.*')}$`, 's');

function matches(doc: Doc, query: Clause): boolean {
  const [[kind, body]] = Object.entries(query);
  const [field, arg] = Object.entries(body as Clause)[0];
  switch (kind) {
    case 'term': return terms(doc, field).includes(String(arg));
    case 'terms': return terms(doc, field).some((t) => (arg as string[]).includes(t));
    case 'wildcard': return terms(doc, field).some((t) => glob(arg.value).test(t));
    case 'range': {
      if (mapping[field]?.type !== 'date') throw new Error(`${field} is not mapped as a date`);
      const at = Date.parse(String(doc[field]));
      return at >= Date.parse(arg.gte) && at <= Date.parse(arg.lte);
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
