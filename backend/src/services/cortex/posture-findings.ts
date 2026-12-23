// Which disabled prevention rules and legacy exceptions blind Cortex XDR to
// Achilles: to its certificate, its working folders or its agent, and which
// missed tests such a rule covers.
//
// A rule applies where all its conditions match, and a condition matches with
// any of its values. That, and that a path condition may be a folder, a file or
// a pattern with * and ? (where * also crosses folders), is assumed from the
// public documentation; not validated live.

import type { Client } from '@elastic/elasticsearch';
import type { QueryDslQueryContainer } from '@elastic/elasticsearch/lib/api/types.js';
import { allPostureDocs, missingIndex, sourcesOf } from './posture-docs.js';
import { attackSimulationExclusions } from '../analytics/attack-simulation-filter.js';
import { windowRange, type TimeWindow } from '../analytics/integration-window.js';
import { shortHostname } from '../edr/agent-kill-evidence.js';
import { achillesTestPaths, normalizeOs, pathExclusionCovers, type TestOs } from '../sentinelone/posture.service.js';
import { certificateAllowMatches, type ActiveAchillesCert } from '../sophos/posture.service.js';
import type {
  CortexExceptionMention,
  CortexExclusionFinding,
  CortexExclusionGapReport,
  CortexLegacyExceptionDoc,
  CortexPreventionRuleDoc,
} from '../../types/cortex.js';

const MAX_RESULTS = 2000;
const OSES: TestOs[] = ['windows', 'linux', 'macos'];
const SHA256_HEX_LENGTH = 64;

/** Where a test's files lie. achillesTestPaths() does not know /tmp/F0, on macOS really /private/tmp/F0. */
function testPaths(os: TestOs, name: string): string[] {
  const paths = achillesTestPaths(os, name);
  if (os !== 'windows') paths.push(`/tmp/F0/${name.toLowerCase()}`);
  if (os === 'macos') paths.push(`/private/tmp/F0/${name.toLowerCase()}`);
  return paths;
}

/** The value may be a file, a folder or a pattern, and nothing says which: it is tried as each. */
function pathCovers(value: string, filePath: string, os: TestOs): boolean {
  return ['file', 'subfolders'].some((kind) => pathExclusionCovers({ value, path_exclusion_type: kind }, filePath, os));
}

/** A rule with no platform, or one we don't know, counts for every platform. */
function appliesTo(rule: CortexPreventionRuleDoc, os: TestOs): boolean {
  const platform = normalizeOs(rule.platform ?? undefined);
  return platform === undefined || platform === os;
}

const coversTestFolder = (rule: CortexPreventionRuleDoc, value: string): boolean =>
  OSES.some((os) => appliesTo(rule, os) && testPaths(os, 'probe').some((p) => pathCovers(value, p, os)));

const namesAgent = (value: string): boolean =>
  value.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLowerCase().startsWith('achilles-agent') ?? false;

/** A path without the user whose home folder it is in. */
const withoutUser = (value: string): string => value.replace(/([\\/](?:users|home)[\\/])[^\\/*]+/gi, '$1…');

/** What of the active certificate a rule names. */
interface CertificateMatch { signer: boolean; thumbprint: string | null }

function certificateMatch(rule: CortexPreventionRuleDoc, cert: ActiveAchillesCert | null): CertificateMatch {
  return {
    signer: cert !== null && (rule.signer ?? []).some((value) => certificateAllowMatches({ value }, cert)),
    thumbprint: (cert && rule.thumbprint?.find((sha256) => certificateAllowMatches({ sha256 }, cert))) ?? null,
  };
}

/** A thumbprint can only be compared as SHA-256, and only when the certificate's own is known. */
function thumbprintUnchecked(rule: CortexPreventionRuleDoc, cert: ActiveAchillesCert): boolean {
  return (rule.thumbprint ?? []).some((t) => !cert.sha256 || t.replace(/[:\s]/g, '').length !== SHA256_HEX_LENGTH);
}

const EFFECTS: Record<CortexExclusionFinding['kind'], { covers: string; effect: string }> = {
  certificate_trust: { covers: 'trusts the Achilles signing certificate', effect: 'the Achilles tests signed with it' },
  folder_exclusion: { covers: 'covers the Achilles working folder', effect: 'the Achilles tests that run there' },
  agent_exclusion: { covers: 'names the Achilles agent', effect: 'what the agent does' },
};

function ruleFindings(rule: CortexPreventionRuleDoc, cert: CertificateMatch, certName: string | null): CortexExclusionFinding[] {
  const folders = (rule.path ?? []).filter((value) => coversTestFolder(rule, value));
  const agents = (rule.path ?? []).filter(namesAgent);

  const finding = (kind: CortexExclusionFinding['kind'], value: string | null): CortexExclusionFinding => {
    const narrowed = new Set<string>();
    // A path to the agent alone does not cover the tests the certificate signs.
    if (kind === 'certificate_trust' && rule.path && folders.length === 0) narrowed.add('path');
    if (rule.hash) narrowed.add('hash');
    if (rule.signer && !cert.signer) narrowed.add('signer');
    if (rule.thumbprint && cert.thumbprint === null) narrowed.add('thumbprint');
    if (rule.has_command) narrowed.add('command');
    for (const field of rule.unreadable_conditions) narrowed.add(field);
    const narrowed_by = [...narrowed];
    const { covers, effect } = EFFECTS[kind];
    return {
      kind, source: 'prevention_rule', name: rule.name ?? rule.rule_id, value, scope: rule.scope, narrowed_by,
      detail: narrowed_by.length === 0
        ? `This rule ${covers}, so Cortex XDR does not prevent ${effect}.`
        : `This rule ${covers}, but has further conditions (${narrowed_by.join(', ')}). Where they match too, Cortex XDR does not prevent ${effect}.`,
    };
  };

  const out: CortexExclusionFinding[] = [];
  if (cert.signer || cert.thumbprint !== null) out.push(finding('certificate_trust', cert.signer ? certName : cert.thumbprint));
  if (folders.length > 0) out.push(finding('folder_exclusion', folders.map(withoutUser).join(', ')));
  if (agents.length > 0) out.push(finding('agent_exclusion', agents.map(withoutUser).join(', ')));
  return out;
}

const MENTIONS: Record<CortexExceptionMention, { kind: CortexExclusionFinding['kind']; what: string }> = {
  agent: { kind: 'agent_exclusion', what: 'the Achilles agent' },
  folder: { kind: 'folder_exclusion', what: 'an Achilles working folder' },
  certificate: { kind: 'certificate_trust', what: 'the Achilles signing certificate' },
};

function exceptionFindings(x: CortexLegacyExceptionDoc): CortexExclusionFinding[] {
  return x.mentions.map((mention) => ({
    kind: MENTIONS[mention].kind,
    source: 'legacy_exception',
    name: x.name ?? x.exception_id,
    value: null,
    scope: x.is_global === null ? null : x.is_global ? 'global' : 'profile',
    narrowed_by: [],
    detail: `This legacy exception mentions ${MENTIONS[mention].what} in its text. That is a mention only: check in Cortex XDR what the exception covers.`,
  }));
}

/** The path of a test on a host that a rule covers with nothing left to doubt, or null. */
function coveredPath(rule: CortexPreventionRuleDoc, cert: CertificateMatch, os: TestOs, paths: string[]): string | null {
  if (!appliesTo(rule, os) || rule.hash || rule.has_command || rule.unreadable_conditions.length > 0) return null;
  if (rule.signer || rule.thumbprint) {
    // Only the Windows builds of the tests carry the certificate.
    if (os !== 'windows' || (rule.signer && !cert.signer) || (rule.thumbprint && cert.thumbprint === null)) return null;
    if (!rule.path) return paths[0];
  }
  return paths.find((p) => rule.path?.some((value) => pathCovers(value, p, os))) ?? null;
}

/** Short lower-case host name -> platform, for every endpoint of the tenant. */
async function endpointPlatforms(es: Client, tenant: string): Promise<Map<string, TestOs | undefined>> {
  const hosts = new Map<string, TestOs | undefined>();
  for (const e of await allPostureDocs(es, tenant, 'endpoint')) {
    if (!e.hostname) continue;
    const host = shortHostname(e.hostname);
    hosts.set(host, normalizeOs(e.os_type ?? undefined) ?? hosts.get(host));
  }
  return hosts;
}

interface ResultSource {
  routing?: { hostname?: string; event_time?: string };
  f0rtika?: { test_uuid?: string; bundle_id?: string };
}

export async function cortexExclusionGaps(
  es: Client,
  tenant: string,
  resultsIndexPattern: string,
  window: TimeWindow | null,
  activeCert: ActiveAchillesCert | null,
): Promise<CortexExclusionGapReport> {
  const isActive = (d: { status: string | null }) => d.status !== 'disabled';
  const rules = (await allPostureDocs(es, tenant, 'prevention_rule')).filter(isActive)
    .map((rule) => ({ rule, cert: certificateMatch(rule, activeCert) }));
  const exceptions = (await allPostureDocs(es, tenant, 'legacy_exception')).filter(isActive);

  const report: CortexExclusionGapReport = {
    critical: [
      ...rules.flatMap(({ rule, cert }) => ruleFindings(rule, cert, activeCert?.subjectCn ?? null)),
      ...exceptions.flatMap(exceptionFindings),
    ],
    gaps: [],
    notes: [],
  };
  if (!activeCert) report.notes.push('cert_unavailable');
  else if (rules.some(({ rule, cert }) => cert.thumbprint === null && thumbprintUnchecked(rule, activeCert))) {
    report.notes.push('cert_thumbprint_unchecked');
  }
  if (rules.length === 0) return report;

  // Tests Cortex XDR missed on its own hosts although a rule covers them.
  const hosts = await endpointPlatforms(es, tenant);
  const filter: QueryDslQueryContainer[] = [{ term: { 'event.ERROR': 101 } }];
  const range = windowRange('routing.event_time', window);
  if (range) filter.push(range);
  const res = await es.search<ResultSource>({
    index: resultsIndexPattern,
    size: MAX_RESULTS,
    query: { bool: { filter, must_not: [{ term: { 'f0rtika.cortex_detected': true } }, ...attackSimulationExclusions()] } },
    sort: [{ 'routing.event_time': { order: 'desc', unmapped_type: 'date' } }],
    _source: ['routing.hostname', 'routing.event_time', 'f0rtika.test_uuid', 'f0rtika.bundle_id'],
  }).catch(missingIndex);

  const seen = new Set<string>();
  for (const { routing, f0rtika } of sourcesOf<ResultSource>(res)) {
    const host = shortHostname(routing?.hostname ?? '');
    const testUuid = f0rtika?.test_uuid ?? '';
    const bundleUuid = (f0rtika?.bundle_id || testUuid).split('::')[0];
    const os = hosts.get(host);
    const key = `${bundleUuid}|${host}`;
    if (!bundleUuid || !os || seen.has(key)) continue;
    seen.add(key);
    const paths = testPaths(os, bundleUuid);
    for (const { rule, cert } of rules) {
      const path = coveredPath(rule, cert, os, paths);
      if (path === null) continue;
      report.gaps.push({ testUuid, hostname: host.toUpperCase(), path, rule: rule.name ?? rule.rule_id, lastRunAt: routing?.event_time ?? '' });
      break;
    }
  }
  return report;
}
