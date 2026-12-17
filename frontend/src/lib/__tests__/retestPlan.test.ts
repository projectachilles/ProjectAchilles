import { describe, it, expect } from 'vitest';
import type { AgentSummary } from '@/types/agent';
import type { TestMetadata } from '@/types/test';
import type { RetestPlan } from '@/services/api/analytics';
import { initialSelection, queuedRunKeys, resolveRetest, runKey } from '../retestPlan';

const test = (uuid: string, name: string): TestMetadata => ({
  uuid,
  name,
  techniques: [],
  isMultiStage: false,
  stages: [],
});

const agent = (id: string, hostname: string, last_heartbeat: string | null): AgentSummary => ({
  id,
  org_id: 'org-1',
  hostname,
  os: 'windows',
  arch: 'amd64',
  agent_version: '0.7.0',
  status: 'active',
  runtime_status: 'idle',
  last_heartbeat,
  tags: [],
  is_online: true,
}) as AgentSummary;

const plan = (tests: RetestPlan['tests']): RetestPlan => ({ tests, runs: tests.reduce((n, t) => n + t.hostnames.length, 0) });
const LIB = new Map([['t1', test('t1', 'Library Name')]]);

describe('resolveRetest', () => {
  it('matches a hostname ignoring case and uses the library\'s test', () => {
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'Old Name', hostnames: ['HOST-1'] }]), [agent('a1', 'host-1', null)], LIB, new Set());
    expect(r.groups).toEqual([{ test: LIB.get('t1'), hosts: [{ agent: expect.objectContaining({ id: 'a1' }), queued: false }] }]);
    expect(r.leftOut).toEqual([]);
  });

  it('of two agents with one name the latest heartbeat wins, and no heartbeat loses', () => {
    const agents = [agent('old', 'host-1', '2026-12-01T00:00:00Z'), agent('new', 'host-1', '2026-12-10T00:00:00Z'), agent('never', 'host-1', null)];
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'T', hostnames: ['host-1'] }]), agents, LIB, new Set());
    expect(r.groups[0].hosts.map((h) => h.agent.id)).toEqual(['new']);
  });

  it('two plan hostnames that differ only in case are one run', () => {
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'T', hostnames: ['HOST-1', 'host-1'] }]), [agent('a1', 'Host-1', null)], LIB, new Set());
    expect(r.groups[0].hosts).toHaveLength(1);
  });

  it('a hostname with no active agent is left out with its reason', () => {
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'T', hostnames: ['host-1', 'gone'] }]), [agent('a1', 'host-1', null)], LIB, new Set());
    expect(r.leftOut).toEqual([{ testUuid: 't1', testName: 'Library Name', hostname: 'gone', reason: 'no_agent' }]);
  });

  it('two case variants of a hostname with no agent are left out once', () => {
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'T', hostnames: ['GONE', 'gone'] }]), [agent('a1', 'host-1', null)], LIB, new Set());
    expect(r.leftOut).toEqual([{ testUuid: 't1', testName: 'Library Name', hostname: 'GONE', reason: 'no_agent' }]);
  });

  it('an agent that is not active does not match', () => {
    const off = { ...agent('a1', 'host-1', null), status: 'disabled' } as AgentSummary;
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'T', hostnames: ['host-1'] }]), [off], LIB, new Set());
    expect(r.groups).toEqual([]);
    expect(r.leftOut).toHaveLength(1);
  });

  it('a test with no matched host has no group', () => {
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'T', hostnames: ['gone'] }]), [], LIB, new Set());
    expect(r.groups).toEqual([]);
  });

  it('a test the library does not list is left out once, whatever its hosts', () => {
    const r = resolveRetest(plan([{ testUuid: 'tx', testName: 'Old Test', hostnames: ['host-1', 'host-2'] }]), [agent('a1', 'host-1', null)], LIB, new Set());
    expect(r.groups).toEqual([]);
    expect(r.leftOut).toEqual([{ testUuid: 'tx', testName: 'Old Test', reason: 'not_in_library' }]);
  });

  it('a queued run is marked and starts unticked', () => {
    const r = resolveRetest(plan([{ testUuid: 't1', testName: 'T', hostnames: ['host-1', 'host-2'] }]),
      [agent('a1', 'host-1', null), agent('a2', 'host-2', null)], LIB, new Set([runKey('t1', 'a2')]));
    expect(r.groups[0].hosts.map((h) => h.queued)).toEqual([false, true]);
    expect([...initialSelection(r.groups)]).toEqual([runKey('t1', 'a1')]);
  });
});

describe('queuedRunKeys', () => {
  it('reads only queued entries', () => {
    expect([...queuedRunKeys({ testUuids: ['t1'], agents: [], runs: [
      { agent_id: 'a1', test_uuid: 't1', last_run_at: null, queued: true },
      { agent_id: 'a2', test_uuid: 't1', last_run_at: null, queued: false },
    ] })]).toEqual([runKey('t1', 'a1')]);
    expect(queuedRunKeys(null).size).toBe(0);
  });
});
