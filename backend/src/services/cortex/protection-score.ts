// Achilles protection score for Cortex XDR: the share of endpoints that pass
// every check below. It is ours, and labelled as an Achilles score, never as
// Palo Alto's.
//
// A check is evaluated only when the endpoint reports the field with a value we
// know. Anything else is skipped, not failed, so a value this version does not
// know can't sink the score. Field names and values come from the public
// documentation; not validated live.
//
// Isolation is deliberately not a check: an isolated endpoint is contained, not
// unprotected. Uninstalled endpoints are no endpoints any more and are left out.

import type { CortexProtectionCheckId, CortexProtectionScore } from '../../types/cortex.js';

type Raw = Record<string, unknown>;

/** An endpoint seen within this many days passes Reporting. */
const REPORTING_WINDOW_DAYS = 7;
const REPORTING_WINDOW_MS = REPORTING_WINDOW_DAYS * 24 * 60 * 60 * 1000;

const CHECKS: Array<{ id: CortexProtectionCheckId; label: string }> = [
  { id: 'reporting', label: `Checked in (${REPORTING_WINDOW_DAYS} days)` },
  { id: 'operational', label: 'Agent protecting' },
  { id: 'content_up_to_date', label: 'Content up to date' },
  { id: 'prevention_policy', label: 'Prevention policy assigned' },
];

const OPERATIONAL: ReadonlyMap<string, boolean> = new Map([
  ['protected', true], ['partially_protected', false], ['unprotected', false],
]);
const CONTENT: ReadonlyMap<string, boolean> = new Map([
  ['up_to_date', true], ['outdated', false], ['out_of_date', false],
]);

/** Dates before this are placeholders (0) or not in milliseconds. */
const EARLIEST_DATE_MS = Date.UTC(2000, 0, 1);
const LATEST_DATE_MS = Date.UTC(9999, 11, 31);

/** A Cortex status, scope or platform in one spelling: lower-case, with underscores. Null when absent or no text. */
export function cortexValue(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : null;
}

/** An epoch time in milliseconds, or null when it is none. */
export function cortexTime(v: unknown): number | null {
  return typeof v === 'number' && v >= EARLIEST_DATE_MS && v <= LATEST_DATE_MS ? v : null;
}

export function isUninstalled(endpoint: Raw): boolean {
  return cortexValue(endpoint.endpoint_status) === 'uninstalled';
}

/** Values already warned about in this process. */
const warned = new Set<string>();

function statusCheck(endpoint: Raw, field: string, known: ReadonlyMap<string, boolean>): boolean | undefined {
  const value = cortexValue(endpoint[field]);
  if (value === null) return undefined;
  const verdict = known.get(value);
  if (verdict === undefined && !warned.has(`${field}:${value}`)) {
    warned.add(`${field}:${value}`);
    console.warn(`[Cortex-Posture] unknown ${field} ${JSON.stringify(value.slice(0, 100))}: left out of the protection score`);
  }
  return verdict;
}

/** Each check's verdict for one endpoint: true pass, false fail, undefined not evaluated. */
function endpointChecks(endpoint: Raw, now: number): Record<CortexProtectionCheckId, boolean | undefined> {
  const lastSeen = cortexTime(endpoint.last_seen);
  const policy = endpoint.assigned_prevention_policy;
  return {
    reporting: lastSeen === null ? undefined : now - lastSeen <= REPORTING_WINDOW_MS,
    operational: statusCheck(endpoint, 'operational_status', OPERATIONAL),
    content_up_to_date: statusCheck(endpoint, 'content_status', CONTENT),
    prevention_policy: typeof policy === 'string' ? policy.trim() !== '' : undefined,
  };
}

/** `endpoints` are the items as Cortex sends them. */
export function computeCortexProtectionScore(endpoints: Raw[], now: number = Date.now()): CortexProtectionScore {
  const installed = endpoints.filter((e) => !isUninstalled(e));
  const checks = CHECKS.map((c) => ({ ...c, evaluated: 0, passed: 0 }));
  let protectedCount = 0;
  let scored = 0;
  for (const endpoint of installed) {
    const verdicts = endpointChecks(endpoint, now);
    const evaluated = checks.filter((c) => verdicts[c.id] !== undefined);
    if (evaluated.length === 0) continue;
    scored++;
    for (const c of evaluated) {
      c.evaluated++;
      if (verdicts[c.id]) c.passed++;
    }
    if (evaluated.every((c) => verdicts[c.id])) protectedCount++;
  }
  return {
    score: scored > 0 ? Math.round((protectedCount / scored) * 1000) / 10 : null,
    protected: protectedCount,
    scored,
    total: installed.length,
    checks,
  };
}
