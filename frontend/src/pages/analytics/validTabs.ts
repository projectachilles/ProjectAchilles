export type IntegrationTabId = 'defender' | 'crowdstrike' | 'sentinelone' | 'sophos' | 'cortex';

/**
 * Analytics tabs available for the configured integrations; an unconfigured
 * integration has no tab. `proposals` is there only when the install shows
 * what run readings propose and the user may read it.
 */
export function buildValidTabs(configured: Record<IntegrationTabId, boolean>, proposals = false) {
  return [
    'dashboard' as const,
    'executions' as const,
    'risk-acceptances' as const,
    ...(proposals ? ['proposals' as const] : []),
    ...(configured.defender ? ['defender' as const] : []),
    ...(configured.crowdstrike ? ['crowdstrike' as const] : []),
    ...(configured.sentinelone ? ['sentinelone' as const] : []),
    ...(configured.sophos ? ['sophos' as const] : []),
    ...(configured.cortex ? ['cortex' as const] : []),
  ];
}
