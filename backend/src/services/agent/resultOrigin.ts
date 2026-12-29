/**
 * What a result may say about where and when it ran. The agent reports both,
 * and both decide which EDR alerts count as evidence for the run, which host a
 * score belongs to and which host a re-test goes to. An agent may therefore not
 * name another agent's host, nor a time at which it did not hold the task.
 *
 * Applied once, before the result is stored (submitResult), so every later
 * reader (ingestion, its retry worker, alerts) sees the corrected values.
 * Mirrored in backend-serverless/src/services/agent/resultOrigin.ts.
 */

/** The clock skew requireAgentAuth accepts (MAX_TIMESTAMP_SKEW_SECONDS). */
export const RESULT_TIME_SLACK_MS = 300_000;

/** Alerts are matched to hosts by the short name, so names are compared by it too. */
const shortName = (h: string): string => h.trim().toLowerCase().split('.')[0];

/**
 * The host a result is recorded under. The agent's enrolled name, or a name no
 * other active agent of the organization has (a renamed machine), stays as
 * reported; another active agent's name becomes the enrolled one.
 * `otherActiveHosts`: the names of the organization's other active agents.
 */
export function resultHostname(reported: unknown, enrolled: string, otherActiveHosts: readonly string[]): string {
  if (typeof reported !== 'string' || reported.trim() === '') return enrolled;
  const name = shortName(reported);
  if (name === shortName(enrolled)) return reported;
  return otherActiveHosts.some((h) => shortName(h) === name) ? enrolled : reported;
}

/** SQLite's `datetime('now')` is UTC without a zone; an ISO string has its own. */
const parseStored = (v: string | null): number =>
  v === null ? Number.NaN : Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(v) ? v : `${v.replace(' ', 'T')}Z`);

/**
 * The end of the run: as reported when it lies between the task's hand-out and
 * now (with the slack), else now. A result sent late, after an outage, keeps
 * its own time: it ended after the hand-out and before now.
 */
export function resultCompletedAt(reported: unknown, assignedAt: string | null, nowMs: number): string {
  const end = typeof reported === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(reported) ? Date.parse(reported) : Number.NaN;
  const from = parseStored(assignedAt);
  const inRange = Number.isFinite(end)
    && end <= nowMs + RESULT_TIME_SLACK_MS
    && (!Number.isFinite(from) || end >= from - RESULT_TIME_SLACK_MS);
  return inRange ? (reported as string) : new Date(nowMs).toISOString();
}
