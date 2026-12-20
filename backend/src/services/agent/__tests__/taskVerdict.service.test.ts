import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { EdrDocs } from '../../outcomes/edr.js';
import type { Task } from '../../../types/agent.js';

// The verdict the Tasks page's detail panel shows beside what the test reported:
// the rule Analytics, campaigns and the Finished email share, for one task.

let answer: EdrDocs;
const fetchEdrDocs = vi.fn(async (_ids: string[], _extra?: string[]) => answer);
vi.mock('../../outcomes/edr.js', () => ({ fetchEdrDocs: (ids: string[], extra?: string[]) => fetchEdrDocs(ids, extra) }));

const { getTaskVerdict, runKeyOf } = await import('../taskVerdict.service.js');

const TEST_UUID = 'c0ffee00-0000-4000-8000-000000000001';
const TIME = '2026-12-17T15:55:24.000Z';

function task(over: Omit<Partial<Task>, 'result' | 'payload'> & { result?: Record<string, unknown> | null; payload?: Record<string, unknown> } = {}): Task {
  const { result, ...rest } = over;
  return {
    id: 'task-1',
    type: 'execute_test',
    status: 'completed',
    payload: { test_uuid: TEST_UUID, test_name: 'Tunnel test', metadata: { category: 'intel-driven' } },
    result: result === null ? null : { exit_code: 101, stdout: '', stderr: '', ...result },
    ...rest,
  } as unknown as Task;
}

const stages = (...codes: Array<[string, number, boolean?]>) => ({
  bundle_results: { bundle_category: 'intel-driven', controls: codes.map(([control_id, exit_code, skipped]) => ({ control_id, exit_code, skipped })) },
});

/** A stage's result document as the enrichment pass leaves it. */
function stageDoc(exit: number, flags: Record<string, unknown> = {}) {
  return {
    event: { ERROR: exit },
    routing: { hostname: 'WS-014', event_time: TIME },
    f0rtika: { is_bundle_control: true, bundle_id: TEST_UUID, test_uuid: `${TEST_UUID}::x`, ...flags },
  };
}

const docs = (entries: Record<string, Record<string, unknown>>, status: EdrDocs['status'] = 'ok'): EdrDocs =>
  ({ status, docs: new Map(Object.entries(entries)) });

beforeEach(() => {
  fetchEdrDocs.mockClear();
  answer = docs({});
});

describe('getTaskVerdict', () => {
  it('has no verdict for another task type, a run in progress, or a failure nothing explains', async () => {
    expect(await getTaskVerdict(task({ type: 'execute_command' }))).toBeNull();
    expect(await getTaskVerdict(task({ status: 'executing', result: null }))).toBeNull();
    expect(await getTaskVerdict(task({ status: 'expired', result: null }))).toBeNull();
    expect(await getTaskVerdict(task({ status: 'failed', result: { exit_code: -1 } }))).toBeNull();
  });

  it('reads the stage documents by exact id, with the fields the run key needs', async () => {
    await getTaskVerdict(task({ result: { exit_code: 999, ...stages(['T1105', 101], ['T1572', 999]) } }));

    expect(fetchEdrDocs).toHaveBeenCalledTimes(1);
    const [ids, extra] = fetchEdrDocs.mock.calls[0];
    expect(ids).toEqual(['task-1::T1105', 'task-1::T1572']);
    expect(extra).toEqual(expect.arrayContaining(['routing.hostname', 'routing.event_time', 'f0rtika.bundle_id', 'f0rtika.test_uuid']));
  });

  it('is Detected when an EDR alert names a stage, where the exit codes alone say the attack ran', async () => {
    answer = docs({
      'task-1::T1105': stageDoc(101),
      'task-1::T1572': stageDoc(999, { defender_detected: true, defender_stage_detected: true }),
    });

    const verdict = await getTaskVerdict(task({ result: { exit_code: 999, ...stages(['T1105', 101], ['T1572', 999], ['T1005', 0, true]) } }));

    expect(verdict).toMatchObject({ state: 'detected', edr_status: 'ok', in_analytics: true, hostname: 'WS-014' });
    expect(verdict!.reason).toContain('raised an alert');
    expect(verdict!.run_key).toBe(`bundle::${TEST_UUID}::WS-014::${Date.parse(TIME)}`);
  });

  it('reads no confirmation while confirming is off in this release, whatever a document carries', async () => {
    const stopped = { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true, confirmed_override_id: 7 };
    const result = { exit_code: 999, ...stages(['T1105', 101], ['T1572', 999]) };
    answer = docs({ 'task-1::T1105': stageDoc(101), 'task-1::T1572': stageDoc(999) });
    const plain = await getTaskVerdict(task({ result }));
    answer = docs({ 'task-1::T1105': stageDoc(101, { confirmed_override_id: 7 }), 'task-1::T1572': stageDoc(999, stopped) });
    const flagged = await getTaskVerdict(task({ result }));
    // The same answer, key for key: the rules alone, and no word about a confirmation.
    expect(flagged).toEqual(plain);
    expect(flagged).not.toHaveProperty('confirmed');
    expect(flagged?.state).toBe('unprotected');
  });

  it('is Unprotected, and says no alert matched, when the documents carry no EDR flag', async () => {
    answer = docs({ 'task-1::T1105': stageDoc(101), 'task-1::T1572': stageDoc(999) });

    const verdict = await getTaskVerdict(task({ result: { exit_code: 999, ...stages(['T1105', 101], ['T1572', 999]) } }));

    expect(verdict).toMatchObject({ state: 'unprotected', in_analytics: true });
    expect(verdict!.reason).toContain('No EDR alert matched.');
  });

  it('answers from the exit codes, and says so, when Analytics is not connected or cannot be read', async () => {
    for (const status of ['not_configured', 'unavailable'] as const) {
      answer = docs({}, status);
      const verdict = await getTaskVerdict(task({ result: { exit_code: 101 } }));
      expect(verdict).toMatchObject({ state: 'unprotected', edr_status: status, in_analytics: false, run_key: null, hostname: null });
    }
  });

  it('reports a result that is not in Analytics yet', async () => {
    const verdict = await getTaskVerdict(task({ result: { exit_code: 126 } }));

    expect(fetchEdrDocs.mock.calls[0][0]).toEqual(['task-1']);
    expect(verdict).toMatchObject({ state: 'protected', edr_status: 'ok', in_analytics: false, run_key: null });
  });

  it('keys a single-binary result as a standalone run', async () => {
    answer = docs({ 'task-1': { event: { ERROR: 126 }, routing: { hostname: 'WS-014', event_time: TIME }, f0rtika: { test_uuid: TEST_UUID } } });

    const verdict = await getTaskVerdict(task({ result: { exit_code: 126 } }));

    expect(verdict!.run_key).toBe(`standalone::${TEST_UUID}::WS-014::${Date.parse(TIME)}`);
  });

  it('is Protected for a run the EDR blocked at launch, which the task itself records as not run', async () => {
    answer = docs({ 'task-1': {
      event: { ERROR: 126 },
      routing: { hostname: 'WS-014', event_time: TIME },
      f0rtika: { test_uuid: TEST_UUID, edr_launch_blocked: true, launch_block: { vendors: ['crowdstrike'] } },
    } });

    const verdict = await getTaskVerdict(task({ result: { exit_code: 260 } }));

    expect(verdict).toMatchObject({ state: 'protected', in_analytics: true });
    expect(verdict!.reason).toContain('Blocked before it ran');
  });

  it('is Protected for a failed run the EDR was proven to have stopped', async () => {
    const verdict = await getTaskVerdict(task({
      status: 'failed',
      result: { exit_code: -1, edr_terminated: { vendors: ['defender'], alert_ids: ['a1'] } },
    }));

    expect(verdict).toMatchObject({ state: 'protected' });
    expect(verdict!.reason).toContain('terminated the agent');
  });

  it('judges a cyber-hygiene bundle by its own result, reading one document only to find the run', async () => {
    answer = docs({ 'task-1::CH-1': stageDoc(126) });
    const hygiene = task({
      payload: { test_uuid: TEST_UUID, test_name: 'Baseline', metadata: { category: 'cyber-hygiene' } },
      result: {
        exit_code: 101,
        bundle_results: { bundle_category: 'cyber-hygiene', controls: [{ control_id: 'CH-1', exit_code: 126 }, { control_id: 'CH-2', exit_code: 101 }] },
      },
    });

    const verdict = await getTaskVerdict(hygiene);

    expect(fetchEdrDocs.mock.calls[0][0]).toEqual(['task-1::CH-1']);
    expect(verdict).toMatchObject({ state: 'unprotected', reason: '1 of 2 controls compliant; 1 not.', edr: null });
    expect(verdict!.run_key).toBe(`bundle::${TEST_UUID}::WS-014::${Date.parse(TIME)}`);
  });
});

describe('runKeyOf', () => {
  it('is null when the document lacks a part of the key', () => {
    expect(runKeyOf({})).toBeNull();
    expect(runKeyOf({ routing: { hostname: 'WS-014' }, f0rtika: { test_uuid: TEST_UUID } })).toBeNull();
    expect(runKeyOf({ routing: { hostname: 'WS-014', event_time: 'not a date' }, f0rtika: { test_uuid: TEST_UUID } })).toBeNull();
    expect(runKeyOf({ routing: { hostname: 'WS-014', event_time: TIME }, f0rtika: { is_bundle_control: true } })).toBeNull();
  });

  it('reads flattened field names too', () => {
    expect(runKeyOf({ 'routing.hostname': 'WS-014', 'routing.event_time': TIME, 'f0rtika.test_uuid': TEST_UUID })?.key)
      .toBe(`standalone::${TEST_UUID}::WS-014::${Date.parse(TIME)}`);
  });
});
