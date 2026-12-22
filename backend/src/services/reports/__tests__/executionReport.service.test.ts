import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type MockInstance } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../analytics/client.js', () => ({ createEsClient: vi.fn() }));

import { createEsClient } from '../../analytics/client.js';
import { STAGE_OUTCOMES } from '../stageOutcome.js';
import { ExecutionReportService, ORG_NAME_MAX, deploymentOrgName } from '../executionReport.service.js';
import { VERSION_READ_BUDGET_MS, currentFingerprintMap } from '../../browser/currentFingerprints.js';
import { setTestVersionsService } from '../../browser/testVersions.service.js';
import type { TestVersionsService } from '../../browser/testVersions.service.js';
import type { TestVersionIdentity } from '../../../types/testVersion.js';
import { ConsoleIdentityService } from '../../consoleIdentity/consoleIdentity.service.js';
import type { OutcomeCounts } from '../../../types/reports.js';
import type { AnalyticsSettings } from '../../../types/analytics.js';

const BUNDLE = '298cc137-ea39-4cf0-9b2d-b1c59a3cbacb';
const TASK = '4c28f408-1676-40ff-a2e6-60ea5bdd6076';
const NOW = new Date('2026-10-13T23:40:00.000Z');
const T_RUN = Date.parse('2026-10-12T12:47:49.000Z');
// Console identity lives here, never in the real ~/.projectachilles.
const IDENTITY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'report-identity-'));
afterAll(() => fs.rmSync(IDENTITY_DIR, { recursive: true, force: true }));
const settings: AnalyticsSettings = { connectionType: 'direct', node: 'http://localhost:9200', indexPattern: 'achilles-results-*', configured: true };

const agg = (c: Partial<OutcomeCounts>) => ({ buckets: Object.fromEntries(STAGE_OUTCOMES.map((k) => [k, { doc_count: c[k] ?? 0 }])) });

function scopeResponse(over: { outcomes?: Partial<OutcomeCounts>; runs?: number; otherHostDocs?: number } = {}) {
  return { aggregations: {
    outcomes: agg(over.outcomes ?? { protected: 1, unprotected: 1 }),
    runs: { value: over.runs ?? 1 }, endpoints: { value: 1 }, tests: { value: 1 }, tactics: { distinct: { value: 2 } },
    first: { value: T_RUN }, last: { value: T_RUN }, high_impact: { doc_count: 1 },
    hosts: {
      sum_other_doc_count: over.otherHostDocs ?? 0,
      buckets: [{ key: 'WS-FIN-014', runs: { value: 1 }, outcomes: agg({ protected: 1, unprotected: 1 }) }],
    },
    techniques: { by_technique: { buckets: [
      { key: 'T1567.002', tactics: { buckets: [{ key: 'exfiltration' }] }, tests: { buckets: [{ key: BUNDLE }] }, outcomes: agg({ unprotected: 4 }) },
      { key: 'T1486', tactics: { buckets: [{ key: 'impact' }] }, tests: { buckets: [{ key: BUNDLE }] }, outcomes: agg({ protected: 4 }) },
    ] } },
    actors: { buckets: [{ key: 'LockBit 3.0 (S1202)', runs: { value: 1 }, tests: { buckets: [{ key: BUNDLE }] }, outcomes: agg({ protected: 1, unprotected: 1 }) }] },
  } };
}

const stageBucket = (controlId: string, validator: string, name: string, tactic: string, c: Partial<OutcomeCounts>) => ({
  key: controlId, outcomes: agg(c),
  meta: { hits: { hits: [{ _source: { f0rtika: { test_name: name, control_validator: validator, techniques: [controlId], tactics: [tactic] } } }] } },
});

function testsResponse() {
  return { aggregations: { tests: { buckets: [{
    key: BUNDLE, runs: { value: 1 }, endpoints: { value: 1 }, last_run: { value: T_RUN }, outcomes: agg({ protected: 1, unprotected: 1 }),
    controls: { doc_count: 2 },
    meta: { hits: { hits: [{ _source: { f0rtika: {
      is_bundle_control: true, bundle_name: 'LockBit 3.0 Double Extortion Kill Chain', test_name: 'Impact',
      category: 'intel-driven', severity: 'critical', threat_actor: 'LockBit 3.0 (S1202)',
    } } }] } },
    stages: { buckets: [
      stageBucket('T1486', 'Stage 5', 'Impact', 'impact', { protected: 1 }),
      stageBucket('T1567.002', 'Stage 4', 'Pre-encryption exfiltration', 'exfiltration', { unprotected: 1 }),
    ] },
  }] } } };
}

const memberHit = (controlId: string, validator: string, exit: number, tactic: string, testVersion?: Record<string, unknown>) => ({
  _id: `${TASK}::${controlId}`,
  _source: {
    event: { ERROR: exit }, routing: { hostname: 'WS-FIN-014' },
    f0rtika: {
      is_bundle_control: true, bundle_id: BUNDLE, bundle_name: 'LockBit 3.0 Double Extortion Kill Chain', control_id: controlId,
      control_validator: validator, test_name: controlId, techniques: [controlId], tactics: [tactic],
      ...(testVersion ? { test_version: testVersion } : {}),
    },
  },
});

/** `testVersion`: the f0rtika.test_version stamped on the second member only (the first lacks it). */
function runsResponse(testVersion?: Record<string, unknown>) {
  return { aggregations: { runs: { buckets: [{
    key: `bundle::${BUNDLE}::WS-FIN-014::${T_RUN}`, doc_count: 2, completed: { value: T_RUN },
    members: { hits: { hits: [memberHit('T1486', 'Stage 5', 126, 'impact'), memberHit('T1567.002', 'Stage 4', 101, 'exfiltration', testVersion)] } },
  }] } } };
}

function timelineResponse() {
  return { aggregations: { timeline: { buckets: [{
    key: Date.parse('2026-10-12T04:00:00.000Z'),
    lanes: { buckets: { [BUNDLE]: { doc_count: 2, runs: { value: 1 }, outcomes: agg({ protected: 1, unprotected: 1 }) }, __other__: { doc_count: 0 } } },
  }] } } };
}

function routeSearch(scope: object = scopeResponse()) {
  return async (req: { aggs: Record<string, any> }) => {
    if (req.aggs.hosts) return scope;
    if (req.aggs.timeline) return timelineResponse();
    if (req.aggs.runs?.terms) return runsResponse();
    return testsResponse();
  };
}

const alertHit = (title: string) => ({ hits: { hits: [{ _source: {
  alert_title: title, severity: 'high', status: 'new', created_at: '2026-10-12T12:48:51Z',
  evidence_filenames: [`${BUNDLE}-T1567.002.exe`],
} }] } });

/** msearch stub: one hit per sub-search, answering for whichever vendor index it targets. */
const msearchHits = (titleByIndex: Record<string, string>) => async ({ searches }: { searches: { index?: string }[] }) => ({
  responses: Array.from({ length: searches.length / 2 }, (_, i) => alertHit(titleByIndex[searches[i * 2].index ?? ''] ?? 'Alert')),
});

const GROUP = { count: 0, bundleNames: [] as string[] };
const STAGE_COVERAGE = {
  chains: 2, chainsProtected: 1, stagesRan: 6, blocked: 1, detected: 0, through: 5, coverage: 16.67,
  singleStage: { count: 1, bundleNames: ['Chain A'] }, depthNotTested: GROUP, layered: GROUP,
  noneCaught: { count: 1, bundleNames: ['Chain B'] },
};

/** A run's reading as readings/view.ts gives it. */
const EXPLANATION = {
  state: 'read' as const,
  text: 'Stage 3 lost its connection while Defender raised an alert on WS-014 [E4].',
  cause_established: false,
  unsupported: true,
  cited: [
    { id: 'E4', kind: 'alert', title: 'Defender alert on WS-014', in_run: true, own_mitigation: true as const },
    { id: 'E2', kind: 'stage', title: 'Stage 3: Exfiltration' },
    { id: 'E6', kind: 'alert', title: 'Defender alert on WS-014, a day later', in_run: false },
  ],
  model: 'claude-opus-5-5',
  read_at: '2026-10-12T13:10:00.000Z',
};

function makeDeps(over: Record<string, unknown> = {}): any {
  return {
    client: {
      search: vi.fn(routeSearch()),
      msearch: vi.fn(msearchHits({ 'achilles-defender': 'RcloneExfiltration' })),
      count: vi.fn(async () => ({ count: 0 })),
    },
    es: {
      buildExtendedFilters: vi.fn(() => [{ match_all: {} }]),
      getDefenseScore: vi.fn(async () => ({
        score: 61.5, rawScore: 58, riskAcceptedCount: 3, totalExecutions: 40,
        protectedCount: 20, detectedCount: 4, unprotectedCount: 16, realScore: 50,
      })),
      getStageCoverage: vi.fn(async () => STAGE_COVERAGE),
    },
    vendors: { defender: true, crowdstrike: false },
    getTestMetadata: vi.fn(() => ({
      uuid: BUNDLE, name: 'LockBit', description: 'Emulates the LockBit 3.0 playbook.', techniques: [],
      isMultiStage: true, stages: [], threatActor: 'LockBit 3.0 (S1202)', score: 8.8,
    })),
    readGuidance: vi.fn(() => '| [T1567.002](x) — Exfiltration to Cloud Storage | Exfiltration | [M1021](y) Restrict Web-Based Content |'),
    getRunStartTimes: vi.fn(async () => new Map([[TASK, '2026-10-12T12:41:06.000Z']])),
    getAcceptances: vi.fn(async () => ({})),
    getRunExplanations: vi.fn(() => new Map([[TASK, EXPLANATION]])),
    getCurrentFingerprints: vi.fn(async (): Promise<Map<string, string> | undefined> => undefined),
    budgetMs: 5_000,
    vendorBudgetMs: 5_000,
    // A fresh service per report, so env stubs made before generate() are read.
    getDeploymentName: () => new ConsoleIdentityService(IDENTITY_DIR).get().name,
    ...over,
  };
}

const params = (over: Record<string, unknown> = {}) =>
  ({ from: 'now-30d', tz: 'America/Santo_Domingo', includeAcceptedRisks: false, ...over }) as any;

// Raw enrichment errors go to the server log; keep the test output clean and let tests assert on it.
let warn: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  setTestVersionsService(undefined);
});

describe('ExecutionReportService.generate', () => {
  it('resolves the window once and passes absolute bounds to every query', async () => {
    const deps = makeDeps();
    await new ExecutionReportService(settings, deps).generate(params({ hostnames: 'WS-FIN-014' }), NOW);
    const scope = { hostnames: 'WS-FIN-014', from: '2026-09-13T23:40:00.000Z', to: '2026-10-13T23:40:00.000Z' };
    expect(deps.es.buildExtendedFilters).toHaveBeenCalledWith(scope);
    expect(deps.es.getDefenseScore).toHaveBeenCalledWith({ ...scope, scoringMode: 'any-stage' });
    for (const [req] of deps.client.search.mock.calls) expect(req.index).toBe('achilles-results-*');
  });

  it('adds the stage coverage of the same filters and window', async () => {
    const deps = makeDeps();
    const report = await new ExecutionReportService(settings, deps).generate(params({ hostnames: 'WS-FIN-014' }), NOW);
    expect(deps.es.getStageCoverage).toHaveBeenCalledWith({
      hostnames: 'WS-FIN-014', from: '2026-09-13T23:40:00.000Z', to: '2026-10-13T23:40:00.000Z',
    });
    expect(report.stageCoverage).toEqual(STAGE_COVERAGE);
    expect(report.meta.unavailable).toEqual([]);
  });

  it('keeps the report when stage coverage fails, and says the section is unavailable', async () => {
    const deps = makeDeps();
    deps.es.getStageCoverage.mockRejectedValue(new Error('cluster busy'));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.stageCoverage).toBeNull();
    expect(report.meta.unavailable).toEqual(['stageCoverage']);
    expect(report.meta.warnings.some((w: string) => w.startsWith('Stage coverage'))).toBe(true);
    expect(report.defenseScore).not.toBeNull();
  });

  it('assembles the report', async () => {
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);

    expect(report.meta.window).toMatchObject({ preset: '30d', label: 'Last 30 days', bucket: 'day', firstExecution: '2026-10-12T12:47:49.000Z' });
    expect(report.meta.tz).toBe('America/Santo_Domingo');
    expect(report.meta.reportId).toMatch(/^RPT-20261013-[0-9A-F]{4}$/);
    expect(report.totals).toMatchObject({ runs: 1, stageResults: 2, techniques: 2, actors: 1, highImpactUnprotected: 1 });
    expect(report.defenseScore).toEqual({ score: 61.5, rawScore: 58, riskAcceptedCount: 3 });

    const test = report.tests[0];
    expect(test).toMatchObject({ name: 'LockBit 3.0 Double Extortion Kill Chain', description: 'Emulates the LockBit 3.0 playbook.', score: 8.8 });
    expect(test.stages.map((s) => s.controlId)).toEqual(['T1567.002', 'T1486']);
    expect(test.stages[0].alerts).toEqual({ defender: 1, crowdstrike: 0, sentinelone: 0, sophos: 0, cortex: 0 });

    expect(report.timeline.lanes).toEqual([{ testKey: BUNDLE, name: 'LockBit 3.0 Double Extortion Kill Chain', runs: 1 }]);
    expect(report.timeline.buckets[0].lanes[0]).toMatchObject({ testKey: BUNDLE, runs: 1 });

    const run = report.runs[0];
    expect(run).toMatchObject({ taskId: TASK, startedAt: '2026-10-12T12:41:06.000Z', hostname: 'WS-FIN-014', moreStages: 0 });
    expect(run.stages.map((s) => [s.controlId, s.outcome, s.highImpact])).toEqual([['T1567.002', 'unprotected', true], ['T1486', 'protected', false]]);
    expect(run.alerts[0]).toMatchObject({ vendor: 'defender', title: 'RcloneExfiltration', stageControlId: 't1567.002' });
    expect(run.alertsChecked).toBe(true);
    expect(report.meta.edrVendors).toEqual(['defender']);
    // At or below RUN_STRIP_MAX_RUNS the run stages keep their names, techniques and tactics.
    expect(run.stages[0]).toMatchObject({ name: 'T1567.002', techniques: ['T1567.002'], tactics: ['exfiltration'] });

    expect(report.findings[0]).toMatchObject({
      techniqueId: 'T1567.002', highImpact: true,
      guidance: { testKey: BUNDLE, excerpt: 'Exfiltration · M1021 Restrict Web-Based Content' },
    });
    expect(report.acceptedRisks).toBeNull();
    expect(report.meta.warnings).toEqual([]);
    expect(report.meta.unavailable).toEqual([]);
    expect(report.meta.partial).toBeNull();
  });

  it('keeps the raw score and accepted count when risk acceptance excludes every conclusive result', async () => {
    const deps = makeDeps();
    deps.es.getDefenseScore.mockResolvedValue({
      score: 0, rawScore: 42.5, riskAcceptedCount: 12, totalExecutions: 0,
      protectedCount: 0, detectedCount: 0, unprotectedCount: 0, realScore: 0, realTotalExecutions: 12,
    });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.defenseScore).toEqual({ score: null, rawScore: 42.5, riskAcceptedCount: 12 });
  });

  it('has no score at all when nothing in scope is conclusive', async () => {
    const deps = makeDeps();
    deps.es.getDefenseScore.mockResolvedValue({
      score: 0, rawScore: 0, riskAcceptedCount: 0, totalExecutions: 0, protectedCount: 0, detectedCount: 0, unprotectedCount: 0,
    });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.defenseScore).toEqual({ score: null, rawScore: null, riskAcceptedCount: 0 });
  });

  it('returns an empty report without the timeline query or any enrichment', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(async (req: { aggs: Record<string, unknown> }) =>
      (req.aggs.hosts ? scopeResponse({ outcomes: {}, runs: 0 }) : { aggregations: {} }));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.totals.runs).toBe(0);
    expect(report.runs).toEqual([]);
    expect(deps.client.search).toHaveBeenCalledTimes(3);
    expect(deps.es.getDefenseScore).not.toHaveBeenCalled();
    expect(deps.es.getStageCoverage).not.toHaveBeenCalled();
    expect(report.stageCoverage).toBeNull();
    expect(deps.client.msearch).not.toHaveBeenCalled();
  });

  it('turns optional failures into warnings', async () => {
    const deps = makeDeps();
    deps.es.getDefenseScore.mockRejectedValue(new Error('cluster busy'));
    deps.client.msearch.mockRejectedValue(new Error('index_not_found'));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.defenseScore).toBeNull();
    expect(report.runs[0].alerts).toEqual([]);
    expect(report.meta.warnings).toHaveLength(2);
    expect(report.meta.warnings).toEqual(expect.arrayContaining([
      'Defense Score unavailable',
      'Microsoft Defender alerts unavailable',
    ]));
    expect(report.meta.unavailable).toEqual(['defenseScore', 'alerts']);
  });

  it('keeps raw enrichment errors out of the report and logs them instead', async () => {
    const deps = makeDeps();
    deps.es.getDefenseScore.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.4.17:9200'));
    deps.client.msearch.mockRejectedValue(new Error('getaddrinfo ENOTFOUND es-internal.corp'));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.warnings).toEqual(['Defense Score unavailable', 'Microsoft Defender alerts unavailable']);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Defense Score unavailable.*10\.0\.4\.17/));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Microsoft Defender alerts unavailable.*es-internal\.corp/));
  });

  it('flags only the Defense Score when it alone fails', async () => {
    const deps = makeDeps();
    deps.es.getDefenseScore.mockRejectedValue(new Error('cluster busy'));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.defenseScore).toBeNull();
    expect(report.meta.unavailable).toEqual(['defenseScore']);
    expect(report.runs[0].alerts).toHaveLength(1);
  });

  it('flags run start times that fail while they were attempted', async () => {
    const deps = makeDeps();
    deps.getRunStartTimes.mockRejectedValue(new Error('db locked'));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].startedAt).toBeNull();
    expect(report.meta.warnings).toEqual(['Run start times unavailable']);
    expect(report.meta.unavailable).toEqual(['startTimes']);
  });

  it('drops enrichments that outlive the time budget', async () => {
    const deps = makeDeps({ budgetMs: 30 });
    deps.es.getDefenseScore.mockImplementation(() => new Promise(() => {}));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.defenseScore).toBeNull();
    expect(report.meta.warnings).toContain('Defense Score unavailable: time budget reached');
  });

  it('flags alerts unavailable when the overall budget ends while a vendor hangs', async () => {
    const deps = makeDeps({ budgetMs: 40, vendorBudgetMs: 5_000 });
    deps.client.msearch.mockImplementation(() => new Promise(() => {}));
    const started = Date.now();
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(report.runs[0].alerts).toEqual([]);
    expect(report.meta.warnings).toEqual([expect.stringMatching(/alerts unavailable: time budget reached$/)]);
    expect(report.meta.unavailable).toEqual(['alerts']);
  });

  it('credits a single-stage bundle only with alerts its evidence names', async () => {
    const deps = makeDeps();
    const oneStage = testsResponse();
    oneStage.aggregations.tests.buckets[0].stages.buckets = oneStage.aggregations.tests.buckets[0].stages.buckets
      .filter((b: { key: string }) => b.key === 'T1486');
    deps.client.search.mockImplementation(async (req: { aggs: Record<string, any> }) =>
      (req.aggs.tests?.terms ? oneStage : routeSearch()(req)));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.tests[0].isBundle).toBe(true);
    expect(report.tests[0].stages.map((s) => s.controlId)).toEqual(['T1486']);
    // The alert's evidence binary names T1567.002, a stage outside this report's filter.
    expect(report.runs[0].alerts[0].stageControlId).toBe('t1567.002');
    expect(report.tests[0].stages[0].alerts).toEqual({ defender: 0, crowdstrike: 0, sentinelone: 0, sophos: 0, cortex: 0 });
  });

  it('credits an alert to every stage it names', async () => {
    const deps = makeDeps();
    deps.client.msearch.mockImplementation(async ({ searches }: { searches: unknown[] }) => ({
      responses: Array.from({ length: searches.length / 2 }, () => ({ hits: { hits: [{ _source: {
        alert_title: 'Two stages', severity: 'high', status: 'new', created_at: '2026-10-12T12:48:51Z',
        evidence_filenames: [`${BUNDLE}-T1567.002.exe`, `${BUNDLE}.exe`, `${BUNDLE}-T1486.exe`],
      } }] } })),
    }));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].alerts[0]).toMatchObject({ stageControlId: 't1567.002', stageControlIds: ['t1567.002', 't1486'] });
    expect(report.tests[0].stages.map((s) => [s.controlId, s.alerts.defender])).toEqual([['T1567.002', 1], ['T1486', 1]]);
  });

  describe('when the run\'s docs record its start (routing.run_started_at)', () => {
    const STARTED = '2026-10-12T12:41:00.000Z';
    const withStart = () => {
      const res = runsResponse() as any;
      res.aggregations.runs.buckets[0].started = { value: Date.parse(STARTED) };
      return res;
    };
    const evidence = (file: string, startedAt: string) => ({
      file, path: 'c:\\f0', parent: `${BUNDLE}.exe`, parent_path: 'c:\\f0', kind: 'process',
      verdict: 'malicious', action: null, started_at: startedAt, added_at: startedAt,
    });
    // Open since an earlier run of T1486; this run adds T1567.002.
    const spanning = { _source: {
      alert_title: 'Spans two runs', severity: 'high', status: 'new', created_at: '2026-10-10T08:01:00Z',
      evidence_filenames: [`${BUNDLE}-T1486.exe`, `${BUNDLE}.exe`, `${BUNDLE}-T1567.002.exe`],
      evidence_items: [
        evidence(`${BUNDLE}-t1486.exe`, '2026-10-10T08:00:00Z'),
        evidence(`${BUNDLE}-t1567.002.exe`, '2026-10-12T12:45:00Z'),
      ],
    } };

    it('reads each alert through the run window: only this run\'s stages are credited', async () => {
      const deps = makeDeps();
      deps.client.search.mockImplementation(async (req: { aggs: Record<string, any> }) =>
        (req.aggs.runs?.terms ? withStart() : routeSearch()(req)));
      deps.client.msearch.mockImplementation(async ({ searches }: { searches: unknown[] }) => ({
        responses: Array.from({ length: searches.length / 2 }, () => ({ hits: { hits: [spanning] } })),
      }));
      const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
      expect(report.runs[0].alerts[0]).toMatchObject({ title: 'Spans two runs', stageControlIds: ['t1567.002'] });
      expect(report.tests[0].stages.map((s) => [s.controlId, s.alerts.defender])).toEqual([['T1567.002', 1], ['T1486', 0]]);
    });

    it('keeps the recorded start over the agent database\'s', async () => {
      const deps = makeDeps();
      deps.client.search.mockImplementation(async (req: { aggs: Record<string, any> }) =>
        (req.aggs.runs?.terms ? withStart() : routeSearch()(req)));
      const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
      expect(report.runs[0].startedAt).toBe(STARTED);
    });

    it('without it: no run window, every stage the alert names, as before', async () => {
      const deps = makeDeps();
      deps.client.msearch.mockImplementation(async ({ searches }: { searches: unknown[] }) => ({
        responses: Array.from({ length: searches.length / 2 }, () => ({ hits: { hits: [spanning] } })),
      }));
      const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
      // The agent database's start fills the run strip, but never makes a run window.
      expect(report.runs[0].startedAt).toBe('2026-10-12T12:41:06.000Z');
      expect(report.runs[0].alerts[0].stageControlIds).toEqual(['t1486', 't1567.002']);
      expect(report.tests[0].stages.map((s) => [s.controlId, s.alerts.defender])).toEqual([['T1567.002', 1], ['T1486', 1]]);
    });
  });

  it('echoes filters and flags outcome filtering', async () => {
    const report = await new ExecutionReportService(settings, makeDeps())
      .generate(params({ result: 'unprotected', errorCodes: '101', tags: 'lockbit' }), NOW);
    expect(report.meta.filters).toEqual({ result: 'unprotected', errorCodes: '101', tags: 'lockbit' });
    expect(report.meta.outcomeFiltered).toEqual(['result=unprotected', 'errorCodes=101']);
  });

  it('includes accepted risks only when permitted and marks covered findings', async () => {
    const deps = makeDeps({
      getAcceptances: vi.fn(async () => ({
        'Pre-encryption exfiltration::T1567.002': [{
          acceptance_id: 'r1', test_name: 'Pre-encryption exfiltration', control_id: 'T1567.002', scope: 'global',
          justification: 'Egress handled by proxy', accepted_by: 'u1', accepted_by_name: 'SOC lead',
          accepted_at: '2026-10-01T00:00:00Z', status: 'active',
        }],
      })),
    });
    const report = await new ExecutionReportService(settings, deps).generate(params({ includeAcceptedRisks: true }), NOW);
    expect(deps.getAcceptances).toHaveBeenCalledWith(expect.arrayContaining(['Pre-encryption exfiltration', 'Impact']), undefined);
    expect(report.acceptedRisks).toEqual([{
      testName: 'Pre-encryption exfiltration', controlId: 'T1567.002', hostname: null, scope: 'global',
      justification: 'Egress handled by proxy', acceptedBy: 'SOC lead', acceptedAt: '2026-10-01T00:00:00Z',
    }]);
    expect(report.findings[0].acceptedRisk).toBe(true);
  });

  describe('accepted-risk rows are scoped to the report', () => {
    const acceptance = (id: string, over: Record<string, unknown>) => ({
      acceptance_id: id, justification: `j-${id}`, accepted_by: 'u1', accepted_by_name: 'SOC lead',
      accepted_at: '2026-10-01T00:00:00Z', status: 'active', ...over,
    });
    const lookup = {
      // Same stage name, but another bundle's control: not this report's stage.
      'Pre-encryption exfiltration::T9999': [acceptance('other-bundle', { test_name: 'Pre-encryption exfiltration', control_id: 'T9999', scope: 'global' })],
      'Impact::T1486': [
        acceptance('out-of-scope-host', { test_name: 'Impact', control_id: 'T1486', scope: 'host', hostname: 'SRV-DC01' }),
        acceptance('in-scope-host', { test_name: 'Impact', control_id: 'T1486', scope: 'host', hostname: 'WS-FIN-014' }),
      ],
      'Pre-encryption exfiltration::T1567.002': [acceptance('global', { test_name: 'Pre-encryption exfiltration', control_id: 'T1567.002', scope: 'global' })],
    };

    it('keeps only acceptances for a stage and host in scope', async () => {
      const deps = makeDeps({ getAcceptances: vi.fn(async () => lookup) });
      const report = await new ExecutionReportService(settings, deps).generate(params({ includeAcceptedRisks: true }), NOW);
      expect(report.acceptedRisks?.map((r) => r.justification)).toEqual(['j-in-scope-host', 'j-global']);
    });

    it('keeps host-scoped acceptances for any host when the host list was capped', async () => {
      const deps = makeDeps({ getAcceptances: vi.fn(async () => lookup) });
      deps.client.search.mockImplementation(routeSearch(scopeResponse({ otherHostDocs: 7 })));
      const report = await new ExecutionReportService(settings, deps).generate(params({ includeAcceptedRisks: true }), NOW);
      expect(report.acceptedRisks?.map((r) => r.justification)).toEqual(['j-out-of-scope-host', 'j-in-scope-host', 'j-global']);
    });
  });

  it('scopes risk-acceptance reads to acceptanceOrg while ES and the Defense Score keep using org', async () => {
    const deps = makeDeps();
    await new ExecutionReportService(settings, deps)
      .generate(params({ org: 'agent-org', acceptanceOrg: 'org_clerk', includeAcceptedRisks: true }), NOW);
    expect(deps.getAcceptances).toHaveBeenCalledWith(expect.any(Array), 'org_clerk');
    const scope = { org: 'agent-org', from: '2026-09-13T23:40:00.000Z', to: '2026-10-13T23:40:00.000Z' };
    expect(deps.es.buildExtendedFilters).toHaveBeenCalledWith(scope);
    expect(deps.es.getDefenseScore).toHaveBeenCalledWith({ ...scope, scoringMode: 'any-stage' });
  });

  it('does not reuse the ES org as the acceptance org', async () => {
    const deps = makeDeps();
    await new ExecutionReportService(settings, deps)
      .generate(params({ org: 'agent-org', includeAcceptedRisks: true }), NOW);
    expect(deps.getAcceptances).toHaveBeenCalledWith(expect.any(Array), undefined);
  });

  it('keeps accepted risks empty and flags them unavailable when the lookup fails', async () => {
    const deps = makeDeps({ getAcceptances: vi.fn(async () => { throw new Error('risk index closed'); }) });
    const report = await new ExecutionReportService(settings, deps).generate(params({ includeAcceptedRisks: true }), NOW);
    expect(report.acceptedRisks).toEqual([]);
    expect(report.meta.unavailable).toEqual(['acceptedRisks']);
    expect(report.meta.warnings).toEqual(['Accepted risks unavailable']);
    expect(report.findings[0].acceptedRisk).toBe(false);
  });

  describe('run readings', () => {
    it('are not read, and leave no trace in the report, unless asked for', async () => {
      const deps = makeDeps();
      const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
      expect(deps.getRunExplanations).not.toHaveBeenCalled();
      expect('readings' in report.meta).toBe(false);
      expect(report.runs.every((r: object) => !('reading' in r))).toBe(true);
      expect(JSON.stringify(report)).not.toContain('reading');
    });

    it('print each listed run\'s explanation with the facts decided in code, for the caller\'s organization', async () => {
      const deps = makeDeps();
      const report = await new ExecutionReportService(settings, deps)
        .generate(params({ includeReadings: true, readingsOrg: 'org_clerk' }), NOW);
      expect(deps.getRunExplanations).toHaveBeenCalledWith([TASK], 'org_clerk');
      expect(report.meta.readings).toBe('included');
      expect(report.runs[0].reading).toEqual({
        text: EXPLANATION.text,
        causeEstablished: false,
        unsupported: true,
        cited: [
          { id: 'E4', kind: 'alert', title: 'Defender alert on WS-014', inRun: true, ownMitigation: true },
          { id: 'E2', kind: 'stage', title: 'Stage 3: Exfiltration' },
          // An alert outside the run stays outside it.
          { id: 'E6', kind: 'alert', title: 'Defender alert on WS-014, a day later', inRun: false },
        ],
        model: 'claude-opus-5-5',
        readAt: '2026-10-12T13:10:00.000Z',
      });
      expect(report.meta.unavailable).toEqual([]);
    });

    it('carry nothing the explanation does not: a field added to the view later is not printed', async () => {
      const deps = makeDeps({ getRunExplanations: vi.fn(() => new Map([[TASK, { ...EXPLANATION, proposal: { kind: 'stopped_by_control' }, checked: 'x', names: { 'HOST-1': 'WS-014' } }]])) });
      const report = await new ExecutionReportService(settings, deps).generate(params({ includeReadings: true }), NOW);
      expect(Object.keys(report.runs[0].reading!).sort()).toEqual(['causeEstablished', 'cited', 'model', 'readAt', 'text', 'unsupported']);
      expect(JSON.stringify(report.runs[0].reading)).not.toMatch(/proposal|stopped_by_control|checked|HOST-1/);
    });

    it('leave a run without a reading as it was', async () => {
      const deps = makeDeps({ getRunExplanations: vi.fn(() => new Map()) });
      const report = await new ExecutionReportService(settings, deps).generate(params({ includeReadings: true }), NOW);
      expect(report.meta.readings).toBe('included');
      expect('reading' in report.runs[0]).toBe(false);
    });

    it('say so when they could not be read, and the report is still built', async () => {
      const deps = makeDeps({ getRunExplanations: vi.fn(() => { throw new Error('db locked'); }) });
      const report = await new ExecutionReportService(settings, deps).generate(params({ includeReadings: true }), NOW);
      expect(report.meta.readings).toBe('included');
      expect(report.meta.unavailable).toEqual(['readings']);
      expect(report.meta.warnings).toEqual(['Run readings unavailable']);
      expect('reading' in report.runs[0]).toBe(false);
      expect(report.runs[0].alerts).toHaveLength(1);
    });

    it('are not read for a report with too many runs for the per-run pages, and the report says so', async () => {
      const deps = makeDeps();
      deps.client.search.mockImplementation(routeSearch(scopeResponse({ runs: 1504 })));
      const report = await new ExecutionReportService(settings, deps).generate(params({ includeReadings: true }), NOW);
      expect(deps.getRunExplanations).not.toHaveBeenCalled();
      expect(report.meta.readings).toBe('not_listed');
      expect(report.meta.unavailable).toEqual([]);
      expect(report.runs.every((r: object) => !('reading' in r))).toBe(true);
    });

    it('are not read when the list does not hold every run in scope, as the per-run pages are then not printed', async () => {
      // The count and the list come from two searches: here they disagree (2 in scope, 1 listed).
      const deps = makeDeps();
      deps.client.search.mockImplementation(routeSearch(scopeResponse({ runs: 2 })));
      const report = await new ExecutionReportService(settings, deps).generate(params({ includeReadings: true }), NOW);
      expect(report.runs).toHaveLength(1);
      expect(deps.getRunExplanations).not.toHaveBeenCalled();
      expect(report.meta.readings).toBe('not_listed');
      expect(report.runs.every((r: object) => !('reading' in r))).toBe(true);
    });
  });

  it('flags truncation and skips run start times above the strip threshold', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(routeSearch(scopeResponse({ runs: 1504 })));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.truncation.runs).toBe(true);
    expect(deps.getRunStartTimes).not.toHaveBeenCalled();
    expect(report.runs[0].startedAt).toBeNull();
    expect(report.meta.unavailable).toEqual([]); // skipped on purpose, not a failure
  });

  it('keeps ES metadata when the catalog has no entry for a test', async () => {
    // Custom upload, or a test removed from the library: ES has it, the catalog does not.
    const deps = makeDeps({ getTestMetadata: vi.fn(() => null) });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(deps.getTestMetadata).toHaveBeenCalledWith(BUNDLE);
    expect(report.tests).toHaveLength(1);
    expect(report.tests[0]).toMatchObject({
      testKey: BUNDLE, name: 'LockBit 3.0 Double Extortion Kill Chain', category: 'intel-driven',
      description: null, severity: 'critical', threatActor: 'LockBit 3.0 (S1202)', score: null,
    });
    expect(report.tests[0].stages.map((s) => s.controlId)).toEqual(['T1567.002', 'T1486']);
    expect(report.meta.warnings).toEqual([]);
  });

  it('skips correlation when no EDR is configured', async () => {
    const deps = makeDeps({ vendors: { defender: false, crowdstrike: false } });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(deps.client.msearch).not.toHaveBeenCalled();
    expect(report.meta.edrVendors).toEqual([]);
    expect(report.runs[0].alerts).toEqual([]);
    expect(report.runs.every((r) => r.alertsChecked === false)).toBe(true);
    expect(report.meta.unavailable).toEqual([]);
  });

  it('flags alerts unavailable when a vendor answered but every sub-search failed', async () => {
    const deps = makeDeps();
    deps.client.msearch.mockResolvedValue({ responses: [{ error: { type: 'search_phase_execution_exception' } }] });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].alerts).toEqual([]);
    expect(report.runs[0].alertsChecked).toBe(false);
    expect(report.meta.unavailable).toEqual(['alerts']);
    expect(report.meta.warnings).toEqual(['Microsoft Defender alerts partially unavailable: 2 searches failed']);
  });

  it('keeps one vendor\'s alerts when the other vendor rejects', async () => {
    const deps = makeDeps({ vendors: { defender: true, crowdstrike: true } });
    deps.client.msearch.mockImplementation(async (req: { searches: { index?: string }[] }) => {
      if (req.searches[0].index === 'achilles-defender') throw new Error('defender index closed');
      return msearchHits({ 'achilles-crowdstrike': 'FalconDetection' })(req);
    });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.edrVendors).toEqual(['defender', 'crowdstrike']);
    expect(report.runs[0].alerts).toHaveLength(1);
    expect(report.runs[0].alerts[0]).toMatchObject({ vendor: 'crowdstrike', title: 'FalconDetection' });
    // CrowdStrike's alerts stay, but no run was checked by every configured vendor.
    expect(report.runs[0].alertsChecked).toBe(false);
    expect(report.meta.warnings).toEqual(['Microsoft Defender alerts unavailable']);
    expect(report.meta.unavailable).toEqual(['alerts']);
  });

  it('correlates SentinelOne alerts from achilles-sentinelone when SentinelOne is configured', async () => {
    const deps = makeDeps({ vendors: { defender: false, crowdstrike: false, sentinelone: true } });
    deps.client.msearch.mockImplementation(msearchHits({ 'achilles-sentinelone': 'S1Threat' }));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.edrVendors).toEqual(['sentinelone']);
    expect(deps.client.msearch.mock.calls[0][0].searches[0].index).toBe('achilles-sentinelone');
    expect(report.runs[0].alerts[0]).toMatchObject({ vendor: 'sentinelone', title: 'S1Threat' });
  });

  it('flags alerts unavailable when every configured vendor fails', async () => {
    const deps = makeDeps({ vendors: { defender: true, crowdstrike: true } });
    deps.client.msearch.mockRejectedValue(new Error('cluster busy'));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].alerts).toEqual([]);
    expect(report.meta.warnings).toEqual([
      'Microsoft Defender alerts unavailable',
      'CrowdStrike Falcon alerts unavailable',
    ]);
    expect(report.meta.unavailable).toEqual(['alerts']);
  });

  it('cuts off a hung vendor at its own budget without losing the other vendor', async () => {
    const deps = makeDeps({ vendors: { defender: true, crowdstrike: true }, vendorBudgetMs: 50, budgetMs: 5_000 });
    deps.client.msearch.mockImplementation((req: { searches: { index?: string }[] }) =>
      (req.searches[0].index === 'achilles-defender'
        ? new Promise(() => {})
        : msearchHits({ 'achilles-crowdstrike': 'FalconDetection' })(req)));
    const started = Date.now();
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(report.runs[0].alerts).toHaveLength(1);
    expect(report.runs[0].alerts[0]).toMatchObject({ vendor: 'crowdstrike', title: 'FalconDetection' });
    expect(report.runs[0].alertsChecked).toBe(false);
    expect(report.meta.warnings).toEqual(['Microsoft Defender alerts unavailable: time budget reached']);
    expect(report.meta.unavailable).toEqual(['alerts']);
  });

  it('warns when some correlation searches failed but keeps the alerts that were found', async () => {
    const deps = makeDeps();
    deps.client.msearch
      .mockImplementationOnce(async () => ({ responses: [{ error: { type: 'search_phase_execution_exception' } }] }))
      .mockImplementation(msearchHits({ 'achilles-defender': 'RcloneExfiltration' }));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.warnings).toEqual(['Microsoft Defender alerts partially unavailable: 1 searches failed']);
    expect(report.runs[0].alerts[0]).toMatchObject({ vendor: 'defender', title: 'RcloneExfiltration' });
    expect(report.runs[0].alertsChecked).toBe(true); // the tier-2 search answered
    expect(report.meta.unavailable).toEqual([]);
  });

  it('warns when the vendor time budget cuts correlation short', async () => {
    const deps = makeDeps({ vendorBudgetMs: -1 });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(deps.client.msearch).not.toHaveBeenCalled();
    expect(report.runs[0].alerts).toEqual([]);
    expect(report.meta.warnings).toEqual(['Microsoft Defender alerts incomplete: time budget reached']);
    expect(report.runs[0].alertsChecked).toBe(false);
    expect(report.meta.unavailable).toEqual(['alerts']);
  });

  it('maps a required query failure to a 502', async () => {
    const deps = makeDeps();
    deps.client.search.mockRejectedValue(new Error('search_phase_execution_exception'));
    await expect(new ExecutionReportService(settings, deps).generate(params(), NOW)).rejects.toMatchObject({ statusCode: 502 });
  });

  it('maps a timeline query failure to a 502', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(async (req: { aggs: Record<string, any> }) => {
      if (req.aggs.timeline) throw new Error('too_many_buckets');
      return routeSearch()(req);
    });
    await expect(new ExecutionReportService(settings, deps).generate(params(), NOW)).rejects.toMatchObject({ statusCode: 502 });
  });

  it('rejects an unknown time zone with a 400', async () => {
    await expect(new ExecutionReportService(settings, makeDeps()).generate(params({ tz: 'Nope/Nowhere' }), NOW))
      .rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('test version of each run', () => {
  const COMMIT = 'abc1234' + '0'.repeat(33);
  const stamp = (over: Record<string, unknown> = {}) => ({ built_at: '2026-11-20T10:00:00.000Z', build_source: 'built', commit: COMMIT, fingerprint: 'fp-1', ...over });
  const stampedSearch = (testVersion?: Record<string, unknown>) => async (req: { aggs: Record<string, any> }) =>
    (req.aggs.runs?.terms ? runsResponse(testVersion) : routeSearch()(req));

  it('reads the current fingerprints once and states each run\'s version', async () => {
    const deps = makeDeps({ getCurrentFingerprints: vi.fn(async () => new Map([[BUNDLE, { fingerprint: 'fp-1', commit: null }]])) });
    deps.client.search.mockImplementation(stampedSearch(stamp()));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(deps.getCurrentFingerprints).toHaveBeenCalledTimes(1);
    expect(report.runs.map((r) => r.version)).toEqual([{ commit: COMMIT, state: 'current' }]);
  });

  it('reads them in parallel with the report queries, not after them', async () => {
    let called!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { called = resolve; });
    const deps = makeDeps({ getCurrentFingerprints: vi.fn(async () => { called(); return new Map([[BUNDLE, { fingerprint: 'fp-1', commit: null }]]); }) });
    // The runs query answers only once the lookup has started (or fails after 500 ms).
    deps.client.search.mockImplementation(async (req: { aggs: Record<string, any> }) => {
      if (req.aggs.runs?.terms) {
        await Promise.race([lookupStarted, new Promise((_, reject) => setTimeout(() => reject(new Error('lookup not started')), 500))]);
      }
      return stampedSearch(stamp())(req);
    });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].version).toEqual({ commit: COMMIT, state: 'current' });
  });

  it('says older when the fingerprint differs from the current one', async () => {
    const deps = makeDeps({ getCurrentFingerprints: vi.fn(async () => new Map([[BUNDLE, { fingerprint: 'fp-2', commit: null }]])) });
    deps.client.search.mockImplementation(stampedSearch(stamp()));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].version).toEqual({ commit: COMMIT, state: 'older' });
  });

  it('says not recorded when no member carries a version', async () => {
    const deps = makeDeps({ getCurrentFingerprints: vi.fn(async () => new Map([[BUNDLE, { fingerprint: 'fp-1', commit: null }]])) });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].version).toEqual({ commit: null, state: 'not_recorded' });
  });

  it.each([
    ['resolves undefined', () => Promise.resolve(undefined)],
    ['rejects', () => Promise.reject(new Error('library unreadable'))],
    ['throws', () => { throw new Error('library unreadable'); }],
  ])('drops the state but keeps the commit when the fingerprint lookup %s', async (_label, impl) => {
    const deps = makeDeps({ getCurrentFingerprints: vi.fn(impl) });
    deps.client.search.mockImplementation(stampedSearch(stamp()));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].version).toEqual({ commit: COMMIT });
    expect(report.meta.unavailable).toEqual([]);
    expect(report.meta.warnings).toEqual([]);
    expect(report.defenseScore).not.toBeNull();
  });

  it('still says not recorded for a run without a version when the lookup fails', async () => {
    const deps = makeDeps({ getCurrentFingerprints: vi.fn(async () => { throw new Error('library unreadable'); }) });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.runs[0].version).toEqual({ commit: null, state: 'not_recorded' });
    expect(report.meta.unavailable).toEqual([]);
  });

  it('passes the time left to its deadline as the read\'s limit', async () => {
    const deps = makeDeps({ budgetMs: 3_000, getCurrentFingerprints: vi.fn(async () => new Map([[BUNDLE, { fingerprint: 'fp-1', commit: null }]])) });
    deps.client.search.mockImplementation(stampedSearch(stamp()));
    await new ExecutionReportService(settings, deps).generate(params(), NOW);
    const [limit] = deps.getCurrentFingerprints.mock.calls[0] as unknown as [number];
    expect(limit).toBeGreaterThan(2_000);
    expect(limit).toBeLessThanOrEqual(3_000);
  });

  // The bound lives in currentFingerprintMap(): these run the real one over a versions
  // service whose synced() is the read under test.
  describe('its own time limit', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    /** A versions service whose synced() resolves `read`'s fingerprints as identities. */
    function libraryReading(read: () => Promise<Map<string, string> | undefined>): void {
      const synced = async () => new Map(
        [...((await read()) ?? new Map<string, string>())].map(([uuid, fingerprint]) => [uuid, { fingerprint } as TestVersionIdentity]),
      );
      setTestVersionsService({ synced } as unknown as TestVersionsService);
    }

    /** generate() under fake timers, with a report budget far above the read's own limit. */
    function start(read: () => Promise<Map<string, string> | undefined>, withStamp = true) {
      libraryReading(read);
      const deps = makeDeps({ budgetMs: 60_000, getCurrentFingerprints: currentFingerprintMap });
      if (withStamp) deps.client.search.mockImplementation(stampedSearch(stamp()));
      let settled = false;
      const report = new ExecutionReportService(settings, deps).generate(params(), NOW).finally(() => { settled = true; });
      return { report, isSettled: () => settled };
    }

    it('gives up on a read that never settles after VERSION_READ_BUDGET_MS', async () => {
      expect(VERSION_READ_BUDGET_MS).toBe(5_000);
      const { report, isSettled } = start(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(VERSION_READ_BUDGET_MS - 1);
      expect(isSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const done = await report;
      expect(done.runs[0].version).toEqual({ commit: COMMIT });
      expect(done.meta.unavailable).toEqual([]);
      expect(done.meta.warnings).toEqual([]);
    });

    it('still says not recorded for a run without a version when the read times out', async () => {
      const { report } = start(() => new Promise(() => {}), false);
      await vi.advanceTimersByTimeAsync(VERSION_READ_BUDGET_MS);
      const done = await report;
      expect(done.runs[0].version).toEqual({ commit: null, state: 'not_recorded' });
      expect(done.meta.unavailable).toEqual([]);
    });

    it('uses a read that settles inside the limit, and leaves no timer behind', async () => {
      const { report } = start(() => new Promise((resolve) => setTimeout(() => resolve(new Map([[BUNDLE, 'fp-1']])), VERSION_READ_BUDGET_MS - 1_000)));
      await vi.advanceTimersByTimeAsync(VERSION_READ_BUDGET_MS - 1_000);
      const done = await report;
      expect(done.runs[0].version).toEqual({ commit: COMMIT, state: 'current' });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('never waits past the report deadline', async () => {
      libraryReading(() => new Promise(() => {}));
      const deps = makeDeps({ budgetMs: 1_000, getCurrentFingerprints: currentFingerprintMap });
      deps.client.search.mockImplementation(stampedSearch(stamp()));
      let settled = false;
      const report = new ExecutionReportService(settings, deps).generate(params(), NOW).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(true);
      const done = await report;
      expect(done.runs[0].version).toEqual({ commit: COMMIT });
      expect(done.totals.runs).toBe(1);
      // The budget it used up can cost enrichments (their own warnings); the read adds no warning of its own.
      expect(done.meta.warnings.filter((w) => /version/i.test(w))).toEqual([]);
    });

    it('swallows a late rejection of the abandoned read', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const { report } = start(() => new Promise((_, reject) => setTimeout(() => reject(new Error('library unreadable')), VERSION_READ_BUDGET_MS + 1_000)));
        await vi.advanceTimersByTimeAsync(VERSION_READ_BUDGET_MS);
        expect((await report).runs[0].version).toEqual({ commit: COMMIT });
        await vi.advanceTimersByTimeAsync(2_000);
        await vi.useRealTimers();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });
  });

  it('changes nothing else in the payload', async () => {
    const before = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);
    const deps = makeDeps({ getCurrentFingerprints: vi.fn(async () => new Map([[BUNDLE, { fingerprint: 'fp-2', commit: null }]])) });
    deps.client.search.mockImplementation(stampedSearch(stamp()));
    const after = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(after.runs[0].version).toEqual({ commit: COMMIT, state: 'older' });
    const withoutVersion = (r: typeof before) => ({
      ...r,
      meta: { ...r.meta, reportId: 'RPT' },
      runs: r.runs.map(({ version: _version, ...run }) => run),
    });
    expect(withoutVersion(after)).toEqual(withoutVersion(before));
    expect(Object.keys(after.runs[0]).sort()).toEqual([...Object.keys(withoutVersion(before).runs[0]), 'version'].sort());
  });
});

describe('organization name', () => {
  const saveIdentity = (name: string | null) =>
    new ConsoleIdentityService(IDENTITY_DIR).save({ code: 'AC', name, color: 'none' });

  afterEach(() => {
    vi.unstubAllEnvs();
    new ConsoleIdentityService(IDENTITY_DIR).reset();
  });

  it('prints the full name saved in Settings, over the environment', async () => {
    vi.stubEnv('ORGANIZATION_NAME', 'Acme Corp');
    saveIdentity('Acme Financial Group');
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);
    expect(report.meta.org).toEqual({ id: null, name: 'Acme Financial Group' });
  });

  it('prints no name when the saved identity has none: a saved identity replaces the environment', async () => {
    vi.stubEnv('ORGANIZATION_NAME', 'Acme Corp');
    saveIdentity(null);
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);
    expect(report.meta.org).toEqual({ id: null, name: null });
  });

  it('prefers CONSOLE_ORG_NAME to ORGANIZATION_NAME when nothing is saved', async () => {
    vi.stubEnv('ORGANIZATION_NAME', 'Acme Corp');
    vi.stubEnv('CONSOLE_ORG_NAME', 'Acme Financial Group');
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);
    expect(report.meta.org).toEqual({ id: null, name: 'Acme Financial Group' });
  });

  it('cuts a saved name longer than ORG_NAME_MAX for the page header', async () => {
    saveIdentity('x'.repeat(ORG_NAME_MAX + 10));
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);
    expect(Array.from(report.meta.org.name!)).toHaveLength(ORG_NAME_MAX);
    expect(report.meta.org.name!.endsWith('…')).toBe(true);
  });

  it('lets an org named in the URL win over the saved name', async () => {
    saveIdentity('Acme Financial Group');
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params({ org: 'agent-org' }), NOW);
    expect(report.meta.org).toEqual({ id: 'agent-org', name: null });
  });

  it('names the deployment organization when the URL names no org', async () => {
    vi.stubEnv('ORGANIZATION_NAME', '  Banco\n  Caribe  ');
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);
    expect(report.meta.org).toEqual({ id: null, name: 'Banco Caribe' });
  });

  it('leaves the name empty when ORGANIZATION_NAME is blank', async () => {
    vi.stubEnv('ORGANIZATION_NAME', ' \t ');
    const report = await new ExecutionReportService(settings, makeDeps()).generate(params(), NOW);
    expect(report.meta.org).toEqual({ id: null, name: null });
  });

  it('lets an org named in the URL win over the deployment name', async () => {
    vi.stubEnv('ORGANIZATION_NAME', 'Acme Corp');
    const [mappedId, mappedName] = ['aaaaaaaa-1111-4111-8111-111111111111', 'ACME'];
    vi.stubEnv('ORG_NAMES', JSON.stringify({ [mappedId]: mappedName }));
    const mapped = await new ExecutionReportService(settings, makeDeps()).generate(params({ org: mappedId }), NOW);
    expect(mapped.meta.org).toEqual({ id: mappedId, name: mappedName });
    // An unmapped agent org prints its id; it is a subset of the deployment, not the whole of it.
    const unmapped = await new ExecutionReportService(settings, makeDeps()).generate(params({ org: 'agent-org' }), NOW);
    expect(unmapped.meta.org).toEqual({ id: 'agent-org', name: null });
  });
});

describe('deploymentOrgName', () => {
  it('reads nothing as unset', () => {
    expect(deploymentOrgName(undefined)).toBeNull();
    expect(deploymentOrgName(null)).toBeNull();
    expect(deploymentOrgName('')).toBeNull();
  });

  it('keeps a name of exactly ORG_NAME_MAX characters', () => {
    const name = 'x'.repeat(ORG_NAME_MAX);
    expect(deploymentOrgName(name)).toBe(name);
  });

  it('cuts a longer name to ORG_NAME_MAX characters ending in an ellipsis', () => {
    const cut = deploymentOrgName('x'.repeat(ORG_NAME_MAX + 20))!;
    expect(Array.from(cut)).toHaveLength(ORG_NAME_MAX);
    expect(cut.endsWith('x…')).toBe(true);
  });

  it('does not leave a space before the ellipsis', () => {
    const cut = deploymentOrgName(`${'x'.repeat(ORG_NAME_MAX - 2)} tail`)!;
    expect(cut).toBe(`${'x'.repeat(ORG_NAME_MAX - 2)}…`);
  });

  it('counts characters, not UTF-16 units, so it never splits a surrogate pair', () => {
    const cut = deploymentOrgName('\u{1F6E1}'.repeat(ORG_NAME_MAX + 1))!;
    expect(Array.from(cut)).toHaveLength(ORG_NAME_MAX);
    expect(cut).toBe(`${'\u{1F6E1}'.repeat(ORG_NAME_MAX - 1)}…`);
  });
});

describe('partial shard failures', () => {
  const PARTIAL_WARNING = 'Some indices could not be read; totals may be incomplete';
  const partialShards = () => ({
    total: 2, successful: 1, failed: 1, failures: [{ index: 'achilles-results-old', reason: { reason: 'boom' } }],
  });
  const withShards = (res: object, shards: object) => Object.assign(res, { _shards: shards });

  it('renders and flags meta.partial when the failed indices hold data in scope', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(routeSearch(withShards(scopeResponse(), partialShards())));
    deps.client.count.mockResolvedValue({ count: 3 });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.totals.runs).toBe(1);
    expect(report.meta.partial).toEqual({ failedShards: 1, totalShards: 2 });
    expect(report.meta.warnings).toEqual([PARTIAL_WARNING]);
    expect(report.meta.warnings.join(' ')).not.toContain('boom');
    expect(deps.client.count).toHaveBeenCalledTimes(1);
    expect(deps.client.count.mock.calls[0][0]).toEqual({
      index: ['achilles-results-old'], query: { bool: { filter: [{ match_all: {} }] } },
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  it('only logs when the failed indices hold nothing in scope', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(routeSearch(withShards(scopeResponse(), partialShards())));
    deps.client.count.mockResolvedValue({ count: 0 });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.partial).toBeNull();
    expect(report.meta.warnings).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('achilles-results-old'));
  });

  it('flags meta.partial when the count probe fails', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(routeSearch(withShards(scopeResponse(), partialShards())));
    deps.client.count.mockRejectedValue(new Error('probe refused'));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.partial).toEqual({ failedShards: 1, totalShards: 2 });
    expect(report.meta.warnings).toEqual([PARTIAL_WARNING]);
  });

  it('does not trust a zero count from a probe that lost shards itself', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(routeSearch(withShards(scopeResponse(), partialShards())));
    deps.client.count.mockResolvedValue({ count: 0, _shards: { total: 1, successful: 0, failed: 1 } });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(report.meta.partial).toEqual({ failedShards: 1, totalShards: 2 });
    expect(report.meta.warnings).toEqual([PARTIAL_WARNING]);
  });

  it('keeps the worst query\'s shard counts instead of summing them', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(async (req: { aggs: Record<string, any> }) =>
      withShards(await routeSearch()(req), partialShards()));
    deps.client.count.mockResolvedValue({ count: 1 });
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(deps.client.search).toHaveBeenCalledTimes(4);
    expect(report.meta.partial).toEqual({ failedShards: 1, totalShards: 2 });
    expect(deps.client.count).toHaveBeenCalledTimes(1);
  });

  it('maps a failure on every shard to a 502', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(routeSearch(withShards(scopeResponse(), { total: 2, successful: 0, failed: 2 })));
    await expect(new ExecutionReportService(settings, deps).generate(params(), NOW)).rejects.toMatchObject({ statusCode: 502 });
    expect(deps.client.count).not.toHaveBeenCalled();
  });

  it('bounds the required queries and the probe by the request budget', async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(routeSearch(withShards(scopeResponse(), partialShards())));
    await new ExecutionReportService(settings, deps).generate(params(), NOW);
    for (const call of [...deps.client.search.mock.calls, ...deps.client.count.mock.calls]) {
      expect(call[1]).toEqual({ requestTimeout: expect.any(Number) });
      expect(call[1].requestTimeout).toBeGreaterThanOrEqual(1);
      expect(call[1].requestTimeout).toBeLessThanOrEqual(5_000);
    }
  });
});

describe('payload size at the caps', () => {
  const RUNS = 500;
  const STAGES = 60;
  const controls = Array.from({ length: STAGES }, (_, i) => `CH-DEF-${String(i + 1).padStart(3, '0')}`);
  const member = (run: number, controlId: string, i: number) => ({
    _id: `${TASK}::${controlId}`,
    _source: {
      event: { ERROR: i % 2 ? 101 : 126 }, routing: { hostname: `WS-FIN-${run}` },
      f0rtika: {
        is_bundle_control: true, bundle_id: BUNDLE, bundle_name: 'Microsoft Defender Hardening Baseline', control_id: controlId,
        control_validator: 'Windows Defender', test_name: `${controlId} Microsoft Defender real-time protection is enabled`,
        techniques: ['T1562.001'], tactics: ['defense-evasion'],
      },
    },
  });
  const bigRuns = { aggregations: { runs: { buckets: Array.from({ length: RUNS }, (_, r) => ({
    key: `bundle::${BUNDLE}::WS-FIN-${r}::${T_RUN - r * 60_000}`, doc_count: STAGES, completed: { value: T_RUN - r * 60_000 },
    members: { hits: { hits: controls.map((c, i) => member(r, c, i)) } },
  })) } } };

  it(`keeps a ${RUNS} runs × ${STAGES} stages report under 4 MB by dropping per-stage names, techniques and tactics`, async () => {
    const deps = makeDeps();
    deps.client.search.mockImplementation(async (req: { aggs: Record<string, any> }) =>
      (req.aggs.runs?.terms ? bigRuns : routeSearch(scopeResponse({ runs: RUNS }))(req)));
    deps.client.msearch.mockImplementation(async ({ searches }: { searches: unknown[] }) => ({
      responses: Array.from({ length: searches.length / 2 }, () => ({ hits: { hits: [] } })),
    }));
    const report = await new ExecutionReportService(settings, deps).generate(params(), NOW);

    expect(report.runs).toHaveLength(RUNS);
    expect(report.runs[0].stages).toHaveLength(STAGES);
    expect(report.runs[0].stages[0]).toEqual({ controlId: 'CH-DEF-001', order: 1, outcome: 'protected', exitCode: 126, highImpact: false });
    expect(report.runs.some((r) => r.stages.some((s) => 'name' in s || 'techniques' in s || 'tactics' in s))).toBe(false);
    expect(JSON.stringify(report).length).toBeLessThan(4_000_000);
    // Correlation ran on the full stages: the technique+host fallback still names the stage techniques
    // (plus T1685, the id ATT&CK renumbered T1562.001 to).
    const fallback = deps.client.msearch.mock.calls.map(([req]: [{ searches: any[] }]) => JSON.stringify(req.searches[1].query));
    expect(fallback.some((q: string) => q.includes('"mitre_techniques":["T1562.001","T1685"]'))).toBe(true);
  });
});

describe('ES client lifecycle', () => {
  const fakeClient = () => ({
    search: vi.fn(routeSearch()),
    msearch: vi.fn(msearchHits({})),
    count: vi.fn(async () => ({ count: 0 })),
    close: vi.fn(async () => {}),
  });

  beforeEach(() => {
    vi.mocked(createEsClient).mockReset();
  });

  it('closes the client it created once the report is built', async () => {
    const client = fakeClient();
    vi.mocked(createEsClient).mockReturnValue(client as never);
    const { client: _injected, ...deps } = makeDeps();
    await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(createEsClient).toHaveBeenCalledTimes(1);
    expect(client.search).toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('closes it when the report fails too', async () => {
    const client = fakeClient();
    client.search.mockRejectedValue(new Error('search_phase_execution_exception'));
    vi.mocked(createEsClient).mockReturnValue(client as never);
    const { client: _injected, ...deps } = makeDeps();
    await expect(new ExecutionReportService(settings, deps).generate(params(), NOW)).rejects.toMatchObject({ statusCode: 502 });
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('leaves an injected client open', async () => {
    const deps = makeDeps();
    deps.client.close = vi.fn(async () => {});
    await new ExecutionReportService(settings, deps).generate(params(), NOW);
    expect(createEsClient).not.toHaveBeenCalled();
    expect(deps.client.close).not.toHaveBeenCalled();
  });
});
