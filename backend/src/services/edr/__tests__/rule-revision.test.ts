import { describe, it, expect, vi, beforeEach } from 'vitest';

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

  const pass = (ruleRevision?: number) =>
    new EdrAlertEnrichmentService(client, 'achilles-results-*', { alertIndex: 'achilles-crowdstrike', flagPrefix: 'crowdstrike', ruleRevision })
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
    search.mockImplementation(async (req: any) => (req.index === 'achilles-crowdstrike'
      ? { hits: { hits: [] }, aggregations: { oldest: { value: oldest() } } }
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

  it('an oldest alert created exactly at the result time covers it', async () => {
    docs = [resultDoc(DETECTED)];
    oldest = () => Date.parse(EVENT_TIME);
    msearch.mockResolvedValueOnce({ responses: [none, none] });
    await pass(2);
    expect(update()).toMatchObject({ crowdstrike_detected: false });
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
