import { describe, it, expect } from 'vitest';
import { alertInputOf, categoryOf, collectReadingInput, hostAlertsQuery, searchSpan } from '../collector.js';
import type { EvidenceSources } from '../collector.js';
import { buildEvidencePack } from '../evidencePack.js';
import type { Task } from '../../../types/agent.js';

const task = (over: Record<string, unknown> = {}): Task => ({
  id: 'task-1',
  agent_id: 'agent-1',
  agent_hostname: 'WS-014.corp.example',
  org_id: 'org-1',
  type: 'execute_test',
  status: 'completed',
  payload: { test_uuid: 'uuid-1', test_name: 'Tunnel', execution_timeout: 300, metadata: { category: 'intel-driven', techniques: ['T1572'], tactics: [] } },
  result: {
    task_id: 'task-1', exit_code: 101, stdout: 'ran', stderr: '', hostname: 'WS-014.corp.example',
    started_at: '2026-12-19T11:39:00.000Z', completed_at: '2026-12-19T11:40:00.000Z',
  },
  assigned_at: '2026-12-19 11:38:00',
  completed_at: '2026-12-19 11:40:05',
  ...over,
} as unknown as Task);

const sourcesOf = (over: Partial<EvidenceSources> = {}): EvidenceSources & { asked: Array<[string, number, number]>; ids: string[][] } => {
  const s = {
    asked: [] as Array<[string, number, number]>,
    ids: [] as string[][],
    docs: async (ids: string[]) => { s.ids.push(ids); return { status: 'ok' as const, docs: new Map([['task-1', { f0rtika: { defender_detected: true } }]]) }; },
    alerts: async (host: string, from: number, to: number) => { s.asked.push([host, from, to]); return { status: 'ok' as const, alerts: [], tenantIds: ['tenant-9'] }; },
    ...over,
  };
  return s;
};

describe('collectReadingInput', () => {
  it('gathers the task, its result documents and the host alerts around the run', async () => {
    const sources = sourcesOf();
    const got = await collectReadingInput(task(), sources);
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(sources.ids).toEqual([['task-1']]);
    expect(sources.asked).toEqual([['WS-014.corp.example', Date.parse('2026-12-19T11:38:00Z'), Date.parse('2026-12-19T11:40:05Z')]]);
    expect(got.input.task).toMatchObject({
      id: 'task-1', status: 'completed', test_uuid: 'uuid-1', test_name: 'Tunnel', category: 'intel-driven',
      hostname: 'WS-014.corp.example', execution_timeout: 300, error: null,
    });
    expect(got.input.edrDocs).toEqual({ 'task-1': { f0rtika: { defender_detected: true } } });
    expect(got.input.tenantIds).toEqual(['tenant-9']);
  });

  it('asks for one document per stage of a bundle', async () => {
    const sources = sourcesOf();
    const t = task();
    t.result!.bundle_results = { controls: [{ control_id: 'A', exit_code: 101 }, { control_id: 'B', exit_code: 126 }] } as never;
    await collectReadingInput(t, sources);
    expect(sources.ids).toEqual([['task-1::A', 'task-1::B']]);
  });

  it("gives the pack builder times it reads: SQLite's own form is a run window, not a missing one", async () => {
    const t = task({ status: 'failed', result: null });
    const got = await collectReadingInput(t, sourcesOf());
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    const built = buildEvidencePack(got.input)!;
    expect(built.pack.run.started_at).toBe('2026-12-19T11:38:00.000Z');
    expect(built.pack.run.ended_at).toBe('2026-12-19T11:40:05.000Z');
  });

  it.each([
    ['a hygiene bundle', task({ payload: { metadata: { category: 'cyber-hygiene' } } })],
    ['a hygiene bundle named only by its results', task({ payload: { metadata: {} }, result: { bundle_results: { bundle_category: 'cyber-hygiene' } } })],
    ['a run still in progress', task({ status: 'executing' })],
    ['another kind of task', task({ type: 'execute_command' })],
    ['a run with no host', task({ agent_hostname: null, result: null })],
  ])('reads no store for %s', async (_name, t) => {
    const sources = sourcesOf();
    expect(await collectReadingInput(t, sources)).toEqual({ ok: false, reason: 'not_readable' });
    expect(sources.ids).toEqual([]);
    expect(sources.asked).toEqual([]);
  });

  it('answers that the evidence is unavailable when either store does not answer', async () => {
    const noDocs = sourcesOf({ docs: async () => ({ status: 'unavailable', docs: new Map() }) });
    expect(await collectReadingInput(task(), noDocs)).toEqual({ ok: false, reason: 'evidence_unavailable' });
    expect(noDocs.asked).toEqual([]);
    const noAlerts = sourcesOf({ alerts: async () => ({ status: 'unavailable', alerts: [], tenantIds: [] }) });
    expect(await collectReadingInput(task(), noAlerts)).toEqual({ ok: false, reason: 'evidence_unavailable' });
  });

  it('reads a run on an install with no analytics store', async () => {
    const sources = sourcesOf({ docs: async () => ({ status: 'not_configured', docs: new Map() }) });
    const got = await collectReadingInput(task(), sources);
    expect(got.ok && got.input.edrStatus).toBe('not_configured');
  });
});

describe('searchSpan', () => {
  it("is bounded by the server's own times and ignores an agent clock a day off", () => {
    const t = task();
    t.result!.started_at = '2020-01-01T00:00:00Z';
    t.result!.completed_at = '2031-01-01T00:00:00Z';
    expect(searchSpan(t)).toEqual({ fromMs: Date.parse('2026-12-19T11:38:00Z'), toMs: Date.parse('2026-12-19T11:40:05Z') });
  });

  it('uses the agent times when they are near the server ones', () => {
    const t = task({ assigned_at: null });
    expect(searchSpan(t)).toEqual({ fromMs: Date.parse('2026-12-19T11:39:00Z'), toMs: Date.parse('2026-12-19T11:40:05Z') });
  });

  it('is null for a task with no finishing time', () => {
    expect(searchSpan(task({ completed_at: null }))).toBeNull();
  });
});

describe('categoryOf', () => {
  it('reads the payload first, then the bundle', () => {
    expect(categoryOf(task())).toBe('intel-driven');
    expect(categoryOf(task({ payload: {}, result: { bundle_results: { bundle_category: 'intel-driven' } } }))).toBe('intel-driven');
    expect(categoryOf(task({ payload: {}, result: null }))).toBeNull();
  });
});

describe('hostAlertsQuery', () => {
  const q = JSON.stringify(hostAlertsQuery('WS-0*14?.corp.example', Date.parse('2026-12-19T11:38:00Z'), Date.parse('2026-12-19T11:40:00Z')));

  it('matches the short host name as a prefix, with no wildcard of the caller', () => {
    expect(q).toContain('"value":"ws-014*"');
    expect(q).toContain('evidence_hostnames.keyword');
  });

  it('takes alerts raised up to 6 hours before and 30 minutes after, or whose activity overlaps the run', () => {
    expect(q).toContain('"created_at":{"gte":"2026-12-19T05:38:00.000Z","lte":"2026-12-19T12:10:00.000Z"}');
    expect(q).toContain('"first_activity_at":{"lte":"2026-12-19T12:10:00.000Z"}');
    expect(q).toContain('"last_activity_at":{"gte":"2026-12-19T11:33:00.000Z"}');
  });

  it('asks for alerts whatever their action and whether or not the rules linked them', () => {
    expect(q).not.toContain('prevention_action');
    expect(q).not.toContain('achilles_correlated');
    expect(q).not.toContain('must_not');
  });
});

describe('alertInputOf', () => {
  it('maps the shared alert shape, Defender evidence items included', () => {
    const a = alertInputOf('defender', 'doc-1', {
      alert_id: 'da-1', alert_title: 'Blocked', description: 'd', severity: 'high', category: 'C2', service_source: 'customTi',
      created_at: '2026-12-19T11:41:00Z', first_activity_at: '2026-12-19T11:39:30Z', last_activity_at: '2026-12-19T11:39:31Z',
      mitre_techniques: ['T1572', 7], prevention_action: 'blocked', evidence_hostnames: ['ws-014'], evidence_filenames: ['t.exe'],
      evidence_filepaths: ['c:\\f0\\t.exe'],
      evidence_items: [{ file: 't.exe', kind: 'process', started_at: '2026-12-19T11:39:30Z', extra: 'x' }, 'junk'],
    });
    expect(a).toMatchObject({
      id: 'da-1', vendor: 'defender', title: 'Blocked', source: 'customTi', techniques: ['T1572'], prevention_action: 'blocked',
      hostnames: ['ws-014'], files: ['t.exe'], paths: ['c:\\f0\\t.exe'], achilles_mitigated: false,
    });
    expect(a.items).toEqual([{ file: 't.exe', path: null, parent: null, parent_path: null, kind: 'process', verdict: null, action: null, started_at: '2026-12-19T11:39:30Z', added_at: null }]);
  });

  it("marks an action that was Achilles' own mitigation, and falls back to the document id and source type", () => {
    const a = alertInputOf('sentinelone', 'doc-2', {
      source_type: 'threat', prevention_action: 'process_killed',
      f0rtika: { auto_mitigated: true, auto_mitigation_mode: 'enabled' },
    });
    expect(a).toMatchObject({ id: 'doc-2', title: '', source: 'threat', achilles_mitigated: true, items: null });
  });
});
