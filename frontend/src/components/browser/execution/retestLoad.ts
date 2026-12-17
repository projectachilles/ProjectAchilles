// What the re-test pane loads when it opens: every active agent, the runs
// already queued for the plan's tests, and the build of each test.

import { agentApi } from '@/services/api/agent';
import { browserApi } from '@/services/api/browser';
import type { AgentSummary } from '@/types/agent';
import type { BuildInfo } from '@/types/test';
import { queuedRunKeys } from '@/lib/retestPlan';

const AGENT_PAGE = 1000;
const RECENCY_CHUNK = 100;

/** Reads of the whole list at most; each one after the first starts again from the top. */
const AGENT_PASSES = 3;

/**
 * Every active agent: a host missing from the list would be wrongly left out.
 * The server orders by latest heartbeat, so agents move between two page
 * requests: one can be read twice and another never. Agents are kept by id,
 * and while fewer distinct agents than the total were read the list is read
 * again from the top, at most AGENT_PASSES times.
 */
export async function loadActiveAgents(): Promise<AgentSummary[]> {
  const byId = new Map<string, AgentSummary>();
  for (let pass = 0; pass < AGENT_PASSES; pass++) {
    let offset = 0;
    let total = 0;
    for (;;) {
      const page = await agentApi.listAgents({ status: 'active', limit: AGENT_PAGE, offset });
      total = page.total;
      for (const agent of page.agents) byId.set(agent.id, agent);
      offset += page.agents.length;
      if (page.agents.length === 0 || offset >= page.total) break;
    }
    if (byId.size >= total) break;
  }
  return [...byId.values()];
}

export interface QueuedRuns {
  /** runKeys of runs already waiting or running. */
  queued: Set<string>;
  /** The request failed: no host is marked as queued, and the pane says so. */
  failed: boolean;
}

/** Runs already waiting or running for these tests. Never rejects. */
export async function loadQueued(uuids: string[]): Promise<QueuedRuns> {
  const chunks: string[][] = [];
  for (let i = 0; i < uuids.length; i += RECENCY_CHUNK) chunks.push(uuids.slice(i, i + RECENCY_CHUNK));
  try {
    const answers = await Promise.all(chunks.map((chunk) => agentApi.getTestRecency(chunk)));
    return { queued: queuedRunKeys({ testUuids: uuids, runs: answers.flatMap((a) => a.runs), agents: [] }), failed: false };
  } catch {
    return { queued: new Set(), failed: true };
  }
}

/** Build info per test; a failed request is `null` (shown as not built). Never rejects. */
export async function loadBuilds(uuids: string[]): Promise<Map<string, BuildInfo | null>> {
  const entries = await Promise.all(
    uuids.map(async (uuid) => {
      try {
        return [uuid, await browserApi.getBuildInfo(uuid)] as const;
      } catch {
        return [uuid, null] as const;
      }
    }),
  );
  return new Map(entries);
}
