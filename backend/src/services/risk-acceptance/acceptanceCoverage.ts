import type { RiskAcceptance, RiskScope } from './risk-acceptance.service.js';

// The pure twin of buildExclusionFilter (risk-acceptance.service.ts) and of the console's
// findAcceptanceForExec (frontend riskAcceptanceLookup.ts). Both read acceptanceCoverageGolden.json.

export interface AcceptanceTarget { test_name: string; control_id?: string; hostname: string }

/** Keyed as RiskAcceptanceService.getAcceptancesForControls returns: `test_name` or `test_name::control_id`. */
export type AcceptanceLookup = Record<string, RiskAcceptance[]>;

/** An explicit scope wins; a legacy entry (no scope) is host-scoped when it names a host. */
export function effectiveScope(acc: Pick<RiskAcceptance, 'scope' | 'hostname'>): RiskScope {
  return acc.scope ?? (acc.hostname ? 'host' : 'global');
}

/** The acceptance covering this result on this host: its own host's first, else a global one. */
export function findAcceptanceFor(
  target: AcceptanceTarget,
  lookup: AcceptanceLookup,
): RiskAcceptance | undefined {
  const key = target.control_id ? `${target.test_name}::${target.control_id}` : target.test_name;
  const matches = lookup[key];
  if (!matches || matches.length === 0) return undefined;
  return (
    matches.find((a) => effectiveScope(a) === 'host' && a.hostname === target.hostname) ??
    matches.find((a) => effectiveScope(a) === 'global')
  );
}
