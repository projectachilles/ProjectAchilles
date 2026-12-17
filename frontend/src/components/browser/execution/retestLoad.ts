// What the re-test pane loads when it opens: every active agent, the runs
// already queued for the plan's tests, and the build of each test.

import { agentApi } from '@/services/api/agent';
import { browserApi } from '@/services/api/browser';
import type { AgentSummary } from '@/types/agent';
import type { BuildInfo } from '@/types/test';
import { queuedRunKeys } from '@/lib/retestPlan';

const AGENT_PAGE = 1000;
const RECENCY_CHUNK = 100;

/** Every active agent: a host missing from the first page would be wrongly left out. */
export async function loadActiveAgents(): Promise<AgentSummary[]> {
  const agents: AgentSummary[] = [];
  for (;;) {
    const page = await agentApi.listAgents({ status: 'active', limit: AGENT_PAGE, offset: agents.length });
    agents.push(...page.agents);
    if (page.agents.length === 0 || agents.length >= page.total) return agents;
  }
}

/** runKeys of runs already waiting or running; a failed request only means no "already queued" labels. */
export async function loadQueued(uuids: string[]): Promise<Set<string>> {
  const chunks: string[][] = [];
  for (let i = 0; i < uuids.length; i += RECENCY_CHUNK) chunks.push(uuids.slice(i, i + RECENCY_CHUNK));
  try {
    const answers = await Promise.all(chunks.map((chunk) => agentApi.getTestRecency(chunk)));
    return queuedRunKeys({ testUuids: uuids, runs: answers.flatMap((a) => a.runs), agents: [] });
  } catch {
    return new Set();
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
