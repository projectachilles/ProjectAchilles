import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EnrichmentVendorTarget } from '../alert-enrichment.service.js';

// A vendor's rule revision (EnrichmentVendorTarget.ruleRevision) lets its
// stored results be re-judged once after its alert parsing changed, without
// touching another vendor's. Revision 1 (the default) must change nothing.

const { EdrAlertEnrichmentService } = await import('../alert-enrichment.service.js');
const { buildCrowdStrikeEvidenceQuery, buildStageCrowdStrikeEvidenceQuery } = await import('../evidence-correlation.js');
const { buildDefenderEvidenceQuery, buildStageDefenderEvidenceQuery } = await import('../../defender/evidence-correlation.js');

const EVENT_TIME = '2026-10-20T10:00:00Z';
/** A 20-minute run. */
const RUN_START = '2026-10-20T09:40:00Z';
const BEFORE = Date.parse('2026-10-01T00:00:00Z');
const AFTER = Date.parse('2026-10-25T00:00:00Z');

/** Already judged under every current one-time rule, so only the revision can re-arm a check. */
const MARKERS = {
  crowdstrike_stage_rule: 'single_test',
  crowdstrike_evidence_rule: 'file_verdict',
  crowdstrike_prevention_rule: 'in_run',
};
const DETECTED = { crowdstrike_detected: true, crowdstrike_stage_detected: true, crowdstrike_stage_prevented: false, ...MARKERS };
const PREVENTED = {
  ...DETECTED, crowdstrike_prevented: true, crowdstrike_stage_prevented: true, crowdstrike_prevention_action: 'quarantined',
};

const resultDoc = (flags: Record<string, unknown> = {}, exit = 999, routing: Record<string, unknown> = {}) => ({
  _id: 'r1',
  _index: 'achilles-results-org',
  _source: {
    f0rtika: { test_uuid: 'b1::T1003', control_id: 'T1003', ...flags },
    routing: { event_time: EVENT_TIME, hostname: 'win-host-01', run_started_at: RUN_START, ...routing },
    event: { ERROR: exit },
  },
  sort: [EVENT_TIME],
});
const hits = (action?: string) => ({
  hits: { total: { value: 1 }, hits: [{ _id: 'alert-1', _source: { f0rtika: { achilles_correlated: true }, ...(action ? { prevention_action: action } : {}) } }] },
});
const none = { hits: { total: { value: 0 }, hits: [] } };
const failed = { error: { type: 'search_phase_execution_exception' } };

describe('EDR alert enrichment — rule revision', () => {
  const search = vi.fn();
  const msearch = vi.fn();
  const bulk = vi.fn();
  const client = { search, msearch, bulk } as any;
  let docs: unknown[];
  let oldest: () => unknown;
  /** Added to the oldest-alert answer (a partial one). */
  let oldestAnswer: Record<string, unknown>;

  const pass = (ruleRevision?: number, target: Partial<EnrichmentVendorTarget> = {}) =>
    new EdrAlertEnrichmentService(client, 'achilles-results-*', { alertIndex: 'achilles-crowdstrike', flagPrefix: 'crowdstrike', ruleRevision, ...target })
      .runEnrichmentPass({ batchSize: 200 });
  /** The searches that read the results index / the alert index. */
  const searchesOf = (index: string) => search.mock.calls.map((c) => c[0]).filter((s) => s.index === index);
  /** The flags written on the result; undefined when it got no update. */
  const update = (): Record<string, unknown> | undefined => {
    const ops = (bulk.mock.calls[0]?.[0].operations ?? []) as any[];
    const at = ops.findIndex((o) => o.update?._id === 'r1');
    return at < 0 ? undefined : ops[at + 1].doc.f0rtika;
  };

  /** The time clause (created_at range, then the last-update clause) of each alert query sent. */
  const timeClauses = (): any[][] =>
    (msearch.mock.calls[0][0].searches as any[]).filter((_, i) => i % 2 === 1).map((b) => b.query.bool.must[1].bool.should);
  const TODAY = { gte: '2026-10-20T09:55:00.000Z', lte: '2026-10-20T10:30:00.000Z' };
  const lastUpdateClause = {
    bool: { filter: [{ range: { timestamp: TODAY } }], must_not: [{ terms: { status: ['resolved', 'closed'] } }] },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    docs = [];
    oldest = () => BEFORE;
    oldestAnswer = {};
    search.mockImplementation(async (req: any) => (req.index === 'achilles-crowdstrike'
      ? { hits: { hits: [] }, aggregations: { oldest: { value: oldest() } }, ...oldestAnswer }
      : { hits: { hits: docs } }));
    bulk.mockResolvedValue({ items: [{ update: { result: 'updated' } }] });
  });

  it.each([undefined, 1])('revision 1 leaves the eligibility query and the update free of rule_revision (%s)', async (revision) => {
    docs = [resultDoc()];
    msearch.mockResolvedValueOnce({ responses: [hits('quarantined'), hits('quarantined')] });
    await pass(revision);
    expect(JSON.stringify(searchesOf('achilles-results-*')[0].query)).not.toContain('rule_revision');
    expect(update()).toMatchObject({ crowdstrike_detected: true });
    expect(update()).not.toHaveProperty('crowdstrike_rule_revision');
    expect(searchesOf('achilles-crowdstrike')).toHaveLength(0);
  });

  it('revision 1 keeps the flags of a result whose alerts are gone', async () => {
    docs = [resultDoc(PREVENTED)];
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass();
    expect(update()).toBeUndefined();
  });

  it('a flagged result of an older revision is selected', async () => {
    await pass(2);
    const filter = searchesOf('achilles-results-*')[0].query.bool.filter;
    expect(filter[filter.length - 1].bool.should).toContainEqual({
      bool: {
        should: [
          { term: { 'f0rtika.crowdstrike_detected': true } },
          { term: { 'f0rtika.crowdstrike_stage_detected': true } },
        ],
        minimum_should_match: 1,
        must_not: [{ term: { 'f0rtika.crowdstrike_rule_revision': 2 } }],
      },
    });
  });

  it('drops the prevention when its alert no longer has an action', async () => {
    docs = [resultDoc(PREVENTED)];
    msearch.mockResolvedValueOnce({ responses: [hits(), hits()] });
    const result = await pass(2);
    expect(update()).toEqual({
      crowdstrike_prevented: false,
      crowdstrike_stage_prevented: false,
      crowdstrike_prevention_action: null,
      crowdstrike_rule_revision: 2,
    });
    expect(result).toMatchObject({ preventionsRemoved: 1, detectionsRemoved: 0, stageDetectionsRemoved: 0, removedFlagDocs: ['r1'] });
  });

  it.each([999, 126])('drops every flag when no alert matches and the index covers the time (exit %i)', async (exit) => {
    docs = [resultDoc(PREVENTED, exit)];
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2);
    expect(update()).toEqual({
      crowdstrike_detected: false,
      crowdstrike_stage_detected: false,
      crowdstrike_prevented: false,
      crowdstrike_stage_prevented: false,
      crowdstrike_prevention_action: null,
      crowdstrike_rule_revision: 2,
    });
  });

  it('drops only the stage flag when just the test-level query still matches', async () => {
    docs = [resultDoc(DETECTED)];
    msearch.mockResolvedValueOnce({ responses: [hits(), none] });
    await pass(2);
    expect(update()).toEqual({ crowdstrike_stage_detected: false, crowdstrike_stage_prevented: false, crowdstrike_rule_revision: 2 });
  });

  // The index covers a result from the start of the created_at window searched:
  // a minute before the run start, or 5 minutes before the end if earlier.
  it.each([
    ['long run, exactly at the start', RUN_START, '2026-10-20T09:39:00Z', true],
    ['long run, just after the start', RUN_START, '2026-10-20T09:39:01Z', false],
    ['long run, oldest alert during the run', RUN_START, '2026-10-20T09:55:00Z', false],
    ['short run, exactly at the start', '2026-10-20T09:59:00Z', '2026-10-20T09:55:00Z', true],
    ['short run, just after the start', '2026-10-20T09:59:00Z', '2026-10-20T09:55:01Z', false],
  ])('the oldest alert must be as old as the window searched: %s', async (_name, run_started_at, oldestAt, covered) => {
    docs = [resultDoc(DETECTED, 999, { run_started_at })];
    oldest = () => Date.parse(oldestAt);
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2);
    expect(update()).toEqual({
      ...(covered && { crowdstrike_detected: false, crowdstrike_stage_detected: false, crowdstrike_stage_prevented: false, crowdstrike_prevented: false, crowdstrike_prevention_action: null }),
      crowdstrike_rule_revision: 2,
    });
  });

  it.each([
    ['no run start', { run_started_at: undefined }, BEFORE, { crowdstrike_rule_revision: 2 }],
    ['the oldest alert is too recent', {}, AFTER, { crowdstrike_rule_revision: 2 }],
    ['the oldest alert is unknown', {}, null, undefined],
  ])('keeps the prevention of a stage that could not be judged when a test-level alert has no action: %s', async (_name, routing, oldestAt, expected) => {
    docs = [resultDoc(PREVENTED, 999, routing)];
    oldest = () => oldestAt;
    msearch.mockResolvedValueOnce({ responses: [hits(), none] });
    await pass(2);
    expect(update()).toEqual(expected);
  });

  it('keeps the stored action of such a stage when the test-level alert has another one', async () => {
    docs = [resultDoc(PREVENTED)];
    oldest = () => AFTER;
    msearch.mockResolvedValueOnce({ responses: [hits('blocked'), none] });
    await pass(2);
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });
  });

  describe('a test-level query that finds only multi-test listings', () => {
    const uuid = '11111111-2222-4333-8444-555555555555';
    const flags = { ...PREVENTED, test_uuid: `${uuid}::T1003` };
    const listing = {
      hits: {
        total: { value: 1 },
        hits: [{
          _id: 'alert-1',
          _source: {
            evidence_filenames: [`${uuid}-t1003.exe`, '99999999-2222-4333-8444-555555555555-t1059.exe'],
            f0rtika: { achilles_correlated: true },
          },
        }],
      },
    };

    it.each([
      ['no run start', { run_started_at: undefined }, BEFORE, { crowdstrike_rule_revision: 2 }],
      ['the oldest alert is too recent', {}, AFTER, { crowdstrike_rule_revision: 2 }],
      ['the oldest alert is unknown', {}, null, undefined],
    ])('keeps the detection of a stage that could not be judged: %s', async (_name, routing, oldestAt, expected) => {
      docs = [resultDoc(flags, 999, routing)];
      oldest = () => oldestAt;
      msearch.mockResolvedValueOnce({ responses: [listing, none] });
      await pass(2);
      expect(update()).toEqual(expected);
    });

    it('drops both detections when the stage was judged and has nothing', async () => {
      docs = [resultDoc(flags)];
      msearch.mockResolvedValueOnce({ responses: [listing, none] });
      await pass(2);
      expect(update()).toEqual({
        crowdstrike_detected: false,
        crowdstrike_stage_detected: false,
        crowdstrike_prevented: false,
        crowdstrike_stage_prevented: false,
        crowdstrike_prevention_action: null,
        crowdstrike_rule_revision: 2,
      });
    });
  });

  describe.each([
    ['a failed shard', { _shards: { total: 2, successful: 1, failed: 1 } }],
    ['a timeout', { timed_out: true }],
  ])('a partial answer (%s)', (_name, partial) => {
    it.each([
      ['stage', [hits(), { ...none, ...partial }]],
      ['wide', [{ ...none, ...partial }, hits()]],
    ])('holds the result back: %s sub-query', async (kind, responses) => {
      docs = [resultDoc(PREVENTED)];
      msearch.mockResolvedValueOnce({ responses });
      const result = await pass(2);
      expect(update()).toBeUndefined();
      expect(result.errors).toEqual([expect.stringContaining(`/${kind}]: partial answer`)]);
    });

    it('leaves the oldest alert unknown', async () => {
      docs = [resultDoc(PREVENTED)];
      oldestAnswer = partial;
      msearch.mockResolvedValueOnce({ responses: [none, none] });
      const result = await pass(2);
      expect(update()).toBeUndefined();
      expect(result.errors).toEqual([expect.stringContaining('oldest alert: partial answer')]);
    });

    it('is read as before at revision 1', async () => {
      docs = [resultDoc()];
      msearch.mockResolvedValueOnce({ responses: [{ ...hits(), ...partial }, { ...none, ...partial }] });
      const result = await pass(1);
      expect(update()).toEqual({ crowdstrike_detected: true, crowdstrike_evidence_rule: 'file_verdict' });
      expect(result.errors).toEqual([]);
    });
  });

  it('zero hits remove nothing when the vendor\'s own builders do not search the whole run', async () => {
    docs = [resultDoc(PREVENTED)];
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2, { evidenceQueries: { wide: buildDefenderEvidenceQuery, stage: buildStageDefenderEvidenceQuery } });
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });
  });

  it('with crediting by run, re-judges a result already under the run rule from its own run\'s evidence', async () => {
    // Crediting by run reads the test off the file name, so the id must be a real uuid.
    const uuid = '11111111-2222-4333-8444-555555555555';
    docs = [resultDoc({ ...PREVENTED, test_uuid: `${uuid}::T1003`, crowdstrike_run_rule: 'run_own_evidence' })];
    const item = (at: string) => ({
      file: `${uuid}-t1003.exe`, path: 'c:\\f0', parent: null, parent_path: null, kind: 'process', verdict: 'malicious',
      action: 'quarantined', started_at: at, added_at: at,
    });
    const alert = (at: string) => ({
      hits: {
        total: { value: 1 },
        hits: [{ _id: 'alert-1', _source: { prevention_action: 'quarantined', evidence_filenames: [`${uuid}-t1003.exe`], evidence_items: [item(at)], f0rtika: { achilles_correlated: true } } }],
      },
    });
    const ownRun = alert('2026-10-20T09:50:00Z');
    const earlierRun = alert('2026-10-14T09:50:00Z');

    msearch.mockResolvedValueOnce({ responses: [ownRun, ownRun] });
    await pass(2, { runScopedEvidence: true });
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });

    bulk.mockClear();
    msearch.mockResolvedValueOnce({ responses: [earlierRun, earlierRun] });
    await pass(2, { runScopedEvidence: true });
    expect(update()).toEqual({
      crowdstrike_detected: false,
      crowdstrike_stage_detected: false,
      crowdstrike_prevented: false,
      crowdstrike_stage_prevented: false,
      crowdstrike_prevention_action: null,
      crowdstrike_rule_revision: 2,
    });
  });

  it('finds an alert created 15 minutes before the end of a 20-minute run and resolved since', async () => {
    docs = [resultDoc(PREVENTED)];
    // Answers as the index would: the alert is resolved, so only its creation time can find it.
    const createdAt = Date.parse('2026-10-20T09:45:00Z');
    msearch.mockImplementation(async ({ searches }: any) => ({
      responses: (searches as any[]).filter((_, i) => i % 2 === 1).map((b) => {
        const range = b.query.bool.must[1].bool.should[0].range.created_at;
        return Date.parse(range.gte) <= createdAt && createdAt <= Date.parse(range.lte) ? hits('quarantined') : none;
      }),
    }));
    await pass(2);
    expect(timeClauses()).toHaveLength(2);
    for (const clause of timeClauses()) {
      expect(clause).toEqual([{ range: { created_at: { gte: '2026-10-20T09:39:00.000Z', lte: TODAY.lte } } }, lastUpdateClause]);
    }
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });
  });

  it('a short run never narrows the window', async () => {
    docs = [resultDoc(DETECTED, 999, { run_started_at: '2026-10-20T09:59:00Z' })];
    msearch.mockResolvedValueOnce({ responses: [hits(), hits()] });
    await pass(2);
    for (const clause of timeClauses()) expect(clause).toEqual([{ range: { created_at: TODAY } }, lastUpdateClause]);
  });

  it.each([
    ['revision 1', DETECTED, 1],
    ['an unflagged result at revision 2', {}, 2],
    ['a result already at revision 2', { ...DETECTED, crowdstrike_rule_revision: 2 }, 2],
  ])('the alert queries keep today\'s bounds: %s', async (_name, flags, revision) => {
    docs = [resultDoc(flags)];
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(revision);
    const bodies = (msearch.mock.calls[0][0].searches as any[]).filter((_, i) => i % 2 === 1);
    const input = { test_uuid: 'b1::T1003', routing_event_time: EVENT_TIME, routing_hostname: 'win-host-01' };
    expect(bodies.map((b) => b.query)).toEqual([
      buildCrowdStrikeEvidenceQuery(input),
      buildStageCrowdStrikeEvidenceQuery({ ...input, control_id: 'T1003' }),
    ]);
    for (const clause of timeClauses()) expect(clause).toEqual([{ range: { created_at: TODAY } }, lastUpdateClause]);
  });

  it.each([
    ['missing', undefined],
    ['not a date', 'soon'],
    ['after the end', '2026-10-20T10:00:01Z'],
  ])('zero hits remove nothing without a usable run start (%s), and the result is stamped', async (_name, run_started_at) => {
    docs = [resultDoc(PREVENTED, 999, { run_started_at })];
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2);
    for (const clause of timeClauses()) expect(clause).toEqual([{ range: { created_at: TODAY } }, lastUpdateClause]);
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });
  });

  it('without a run start the revision is stamped even when the oldest alert could not be read', async () => {
    docs = [resultDoc(PREVENTED, 999, { run_started_at: undefined })];
    oldest = () => null;
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2);
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });
  });

  it('Defender\'s own query builders ignore the widened bound', () => {
    const input = { test_uuid: 'b1::T1003', routing_event_time: EVENT_TIME, routing_hostname: 'win-host-01', control_id: 'T1003' };
    const widened = { ...input, created_from: '2026-10-20T09:39:00.000Z' };
    expect(buildDefenderEvidenceQuery(widened)).toEqual(buildDefenderEvidenceQuery(input));
    expect(buildStageDefenderEvidenceQuery(widened)).toEqual(buildStageDefenderEvidenceQuery(input));
  });

  it('keeps the flags when the oldest alert is newer than the result', async () => {
    docs = [resultDoc(PREVENTED)];
    oldest = () => AFTER;
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2);
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });
  });

  it.each([
    ['the read fails', () => { throw new Error('unavailable'); }, 1],
    ['the index is empty', () => null, 0],
  ])('keeps the flags and the old revision when the oldest alert could not be read: %s', async (_name, value, errors) => {
    docs = [resultDoc(PREVENTED)];
    oldest = value;
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    const result = await pass(2);
    expect(result.scanned).toBe(1);
    expect(result.errors).toHaveLength(errors);
    expect(update()).toBeUndefined();
  });

  it.each([
    ['stage', [none, failed]],
    ['wide', [failed, none]],
  ])('holds back a result when one sub-query errored (%s)', async (_kind, responses) => {
    docs = [resultDoc(PREVENTED)];
    msearch.mockResolvedValueOnce({ responses });
    await pass(2);
    expect(update()).toBeUndefined();
  });

  it('stamps a newly flagged result', async () => {
    docs = [resultDoc()];
    msearch.mockResolvedValueOnce({ responses: [hits(), none] });
    await pass(2);
    expect(update()).toEqual({ crowdstrike_detected: true, crowdstrike_evidence_rule: 'file_verdict', crowdstrike_rule_revision: 2 });
  });

  it('does not stamp a result no alert flags', async () => {
    docs = [resultDoc()];
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2);
    expect(update()).toBeUndefined();
  });

  it('stamps a flagged result no alert query can be built for, so it is not selected forever', async () => {
    docs = [resultDoc(DETECTED, 999, { hostname: '' })];
    await pass(2);
    expect(msearch).not.toHaveBeenCalled();
    expect(update()).toEqual({ crowdstrike_rule_revision: 2 });
  });

  it('does not select a result already at the current revision', async () => {
    // Not selected by the revision clause (its must_not names the revision) ...
    await pass(3);
    const query = JSON.stringify(searchesOf('achilles-results-*')[0].query);
    expect(query).toContain('"must_not":[{"term":{"f0rtika.crowdstrike_rule_revision":3}}]');
    // ... and when another clause selects it, nothing is re-judged.
    docs = [resultDoc({ ...PREVENTED, crowdstrike_rule_revision: 3 })];
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(3);
    expect(update()).toBeUndefined();
  });

  it('reads the oldest alert once per pass, whatever the number of batches', async () => {
    docs = [resultDoc({ ...DETECTED, crowdstrike_rule_revision: 2 })];
    let page = 0;
    const byIndex = search.getMockImplementation()!;
    search.mockImplementation(async (req: any) => {
      if (req.index === 'achilles-results-*' && ++page > 2) return { hits: { hits: [] } };
      return byIndex(req);
    });
    msearch.mockResolvedValue({ responses: [none, none] });
    await new EdrAlertEnrichmentService(client, 'achilles-results-*', { alertIndex: 'achilles-crowdstrike', flagPrefix: 'crowdstrike', ruleRevision: 2 })
      .runEnrichmentPass({ batchSize: 1 });
    expect(page).toBe(3);
    expect(searchesOf('achilles-crowdstrike')).toEqual([{
      index: 'achilles-crowdstrike',
      size: 0,
      query: { term: { doc_type: 'alert' } },
      aggs: { oldest: { min: { field: 'created_at' } } },
    }]);
  });
});
