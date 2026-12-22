import { describe, it, expect, vi } from 'vitest';
import type { EdrDocs } from '../../outcomes/edr.js';
import type { Task } from '../../../types/agent.js';

// The task verdict says when it rests on a person's confirmation, so the Tasks
// panel can mark it. With confirming mocked on; taskVerdict.service.test.ts
// holds the other side: with it off, flags on a document change nothing.

vi.mock('../../readings/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../readings/config.js')>()),
  confirmationAvailable: () => true,
  overridesHonoured: () => true,
}));

let answer: EdrDocs;
vi.mock('../../outcomes/edr.js', () => ({ fetchEdrDocs: async () => answer }));

const { getTaskVerdict } = await import('../taskVerdict.service.js');

const TEST = 'c0ffee00-0000-4000-8000-000000000001';
const task = (result: Record<string, unknown>): Task => ({
  id: 'task-1', type: 'execute_test', status: 'completed',
  payload: { test_uuid: TEST, test_name: 'Tunnel test', metadata: { category: 'intel-driven' } },
  result: { stdout: '', stderr: '', ...result },
}) as unknown as Task;
const stageDoc = (exit: number, flags: Record<string, unknown> = {}) => ({
  event: { ERROR: exit },
  routing: { hostname: 'WS-014', event_time: '2026-12-17T15:55:24.000Z' },
  f0rtika: { is_bundle_control: true, bundle_id: TEST, test_uuid: `${TEST}::x`, ...flags },
});
const staged = { exit_code: 999, bundle_results: { bundle_category: 'intel-driven', controls: [{ control_id: 'S1', exit_code: 101 }, { control_id: 'S2', exit_code: 999 }] } };
const STOPPED = { confirmed_detected: true, confirmed_stage_detected: true, confirmed_prevented: true, confirmed_stage_prevented: true, confirmed_override_id: 7 };

describe('a task verdict that rests on a person\'s confirmation', () => {
  it('says so, in the reason and as a field of its own', async () => {
    answer = { status: 'ok', docs: new Map([['task-1::S1', stageDoc(101, { confirmed_override_id: 7 })], ['task-1::S2', stageDoc(999, STOPPED)]]) };
    const verdict = await getTaskVerdict(task(staged));
    expect(verdict).toMatchObject({ state: 'prevented', confirmed: 'prevented' });
    expect(verdict?.reason).toContain('confirmed by a person, not by the rules');
  });

  it('has no such field when an EDR\'s own evidence gives the same verdict, or when nothing was confirmed', async () => {
    answer = {
      status: 'ok',
      docs: new Map([['task-1::S1', stageDoc(101)], ['task-1::S2', stageDoc(999, { ...STOPPED, defender_detected: true, defender_stage_detected: true, defender_stage_prevented: true })]]),
    };
    expect(await getTaskVerdict(task(staged))).not.toHaveProperty('confirmed');
    answer = { status: 'ok', docs: new Map([['task-1::S1', stageDoc(101)], ['task-1::S2', stageDoc(999)]]) };
    expect(await getTaskVerdict(task(staged))).not.toHaveProperty('confirmed');
  });
});
