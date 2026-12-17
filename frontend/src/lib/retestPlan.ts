// Turns a score-movement re-test plan (failed tests with the hostnames they
// failed on) into what a run pane can show: per test, the active agents that
// match by hostname, plus the runs that must be left out and why.

import type { AgentSummary } from '@/types/agent';
import type { TestMetadata } from '@/types/test';
import type { RetestPlan } from '@/services/api/analytics';
import type { RunRecencyData } from '@/lib/testRunRecency';

export type LeftOutReason = 'no_agent' | 'not_in_library';

export const LEFT_OUT_TEXT: Record<LeftOutReason, string> = {
  no_agent: 'no active agent with this name',
  not_in_library: 'not in the test library',
};

export interface RetestHost {
  agent: AgentSummary;
  queued: boolean;
}

export interface RetestGroup {
  test: TestMetadata;
  hosts: RetestHost[];
}

export interface LeftOut {
  testUuid: string;
  testName: string;
  hostname?: string;
  reason: LeftOutReason;
}

export interface ResolvedRetest {
  groups: RetestGroup[];
  leftOut: LeftOut[];
}

export function runKey(testUuid: string, agentId: string): string {
  return `${testUuid}|${agentId}`;
}

/** runKey of every run a task is already waiting for, or running. */
export function queuedRunKeys(recency: RunRecencyData | null): Set<string> {
  const keys = new Set<string>();
  for (const run of recency?.runs ?? []) {
    if (run.queued) keys.add(runKey(run.test_uuid, run.agent_id));
  }
  return keys;
}

function heartbeatTime(agent: AgentSummary): number {
  if (!agent.last_heartbeat) return Number.NEGATIVE_INFINITY;
  const t = Date.parse(agent.last_heartbeat);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/** The agent with the latest heartbeat; one that never reported comes last. */
export function pickAgent(candidates: AgentSummary[]): AgentSummary {
  return candidates.reduce((best, a) => (heartbeatTime(a) > heartbeatTime(best) ? a : best));
}

export function resolveRetest(
  plan: RetestPlan,
  agents: AgentSummary[],
  library: ReadonlyMap<string, TestMetadata>,
  queued: ReadonlySet<string>,
): ResolvedRetest {
  const byName = new Map<string, AgentSummary[]>();
  for (const agent of agents) {
    if (agent.status !== 'active') continue;
    const key = agent.hostname.toLowerCase();
    const list = byName.get(key);
    if (list) list.push(agent);
    else byName.set(key, [agent]);
  }

  const groups: RetestGroup[] = [];
  const leftOut: LeftOut[] = [];

  for (const planned of plan.tests) {
    const test = library.get(planned.testUuid);
    if (!test) {
      leftOut.push({ testUuid: planned.testUuid, testName: planned.testName, reason: 'not_in_library' });
      continue;
    }
    const hosts: RetestHost[] = [];
    const seen = new Set<string>();
    for (const hostname of planned.hostnames) {
      const key = hostname.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const candidates = byName.get(key);
      if (!candidates) {
        leftOut.push({ testUuid: test.uuid, testName: test.name, hostname, reason: 'no_agent' });
        continue;
      }
      const agent = pickAgent(candidates);
      hosts.push({ agent, queued: queued.has(runKey(test.uuid, agent.id)) });
    }
    if (hosts.length > 0) groups.push({ test, hosts });
  }

  return { groups, leftOut };
}

/** Every host that is not already queued starts ticked. */
export function initialSelection(groups: RetestGroup[]): Set<string> {
  const selected = new Set<string>();
  for (const group of groups) {
    for (const host of group.hosts) {
      if (!host.queued) selected.add(runKey(group.test.uuid, host.agent.id));
    }
  }
  return selected;
}
