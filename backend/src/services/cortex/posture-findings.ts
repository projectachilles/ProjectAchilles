// Which disabled prevention rules and legacy exceptions blind Cortex XDR to
// Achilles: to its certificate, its working folders or its agent, and which
// missed tests such a rule covers.
//
// A rule applies where all its conditions match, and a condition matches with
// any of its values. That, and that a path condition may be a folder, a file or
// a pattern with * and ? (where * also crosses folders), is assumed from the
// public documentation; not validated live.
//
// Not recognized, so a rule written that way is missed: device paths
// (`\Device\HarddiskVolumeN\…`), doubled separators, quoted paths,
// `%HOMEDRIVE%`, and signers with wildcards. The live check must show which
// forms Cortex XDR uses.

import type { Client } from '@elastic/elasticsearch';
import type { QueryDslQueryContainer } from '@elastic/elasticsearch/lib/api/types.js';
import { allPostureDocs, missingIndex, newestPostureDocs, sourcesOf } from './posture-docs.js';
import { attackSimulationExclusions } from '../analytics/attack-simulation-filter.js';
import { windowRange, type TimeWindow } from '../analytics/integration-window.js';
import { shortHostname } from '../edr/agent-kill-evidence.js';
import { achillesTestPaths, normalizeOs, normalizePath, type TestOs } from '../sentinelone/posture.service.js';
import { certificateAllowMatches, type ActiveAchillesCert } from '../sophos/posture.service.js';
import type {
  CortexExceptionMention,
  CortexExclusionFinding,
  CortexExclusionGapReport,
  CortexLegacyExceptionDoc,
  CortexPosturePart,
  CortexPosturePartStatus,
  CortexPreventionRuleDoc,
} from '../../types/cortex.js';

const MAX_RESULTS = 2000;
const OSES: TestOs[] = ['windows', 'linux', 'macos'];
const SHA256_HEX_LENGTH = 64;
/** Platforms Cortex XDR protects and Achilles has no tests for. */
const UNTESTED_PLATFORMS = new Set(['android', 'ios', 'chromeos', 'chrome_os']);
/** Where the agent is installed (DefaultBinaryPath in agent/internal/config/config.go). */
const AGENT_PATHS: Record<TestOs, string> = {
  windows: 'c:\\f0\\achilles-agent.exe',
  linux: '/opt/f0/achilles-agent',
  macos: '/opt/f0/achilles-agent',
};

/** Where a test's files lie. achillesTestPaths() does not know /tmp/F0, on macOS really /private/tmp/F0. */
function testPaths(os: TestOs, name: string): string[] {
  const paths = achillesTestPaths(os, name);
  if (os !== 'windows') paths.push(`/tmp/F0/${name.toLowerCase()}`);
  if (os === 'macos') paths.push(`/private/tmp/F0/${name.toLowerCase()}`);
  return paths;
}

/**
 * Whether a pattern with * and ? matches the whole text. Not as a regular
 * expression: with many `*` that can take minutes, and it would block the
 * server. Here only the last `*` is ever tried again.
 */
function globMatches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let starEnd = 0;
  while (t < text.length) {
    if (pattern[p] === '*') {
      star = p++;
      starEnd = t;
    } else if (pattern[p] === '?' || pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++starEnd;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * The value may be a file, a folder or a pattern, and nothing says which: it is
 * tried as each. The same answers as the shared pathExclusionCovers() gives for
 * 'file' and 'subfolders'.
 */
function pathCovers(value: string, filePath: string, os: TestOs): boolean {
  // The shared helper strips trailing separators, which leaves nothing of the root folder.
  if (os !== 'windows' && /^\/+$/.test(value.trim())) return true;
  // The default file system of macOS ignores case.
  const [rule, file] = [value, filePath].map((path) => normalizePath(os === 'macos' ? path.toLowerCase() : path, os));
  if (!rule) return false;
  // The file itself, then each folder it is in.
  const sep = os === 'windows' ? '\\' : '/';
  const parts = file.split(sep);
  return parts.some((_part, i) => globMatches(rule, parts.slice(0, i + 1).join(sep)));
}

/** A rule with no platform, or one we don't recognize, counts for every platform. */
function appliesTo(rule: CortexPreventionRuleDoc, os: TestOs): boolean {
  const platform = normalizeOs(rule.platform ?? undefined);
  return platform === undefined || platform === os;
}

const coversTestFolder = (rule: CortexPreventionRuleDoc, value: string): boolean =>
  OSES.some((os) => appliesTo(rule, os) && testPaths(os, 'probe').some((p) => pathCovers(value, p, os)));

const namesAgent = (value: string): boolean =>
  value.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLowerCase().startsWith('achilles-agent') ?? false;

const coversAgent = (rule: CortexPreventionRuleDoc, value: string): boolean =>
  OSES.some((os) => appliesTo(rule, os) && pathCovers(value, AGENT_PATHS[os], os));

/** A path without the user whose home folder it is in: the whole folder name, which may hold wildcards. */
const withoutUser = (value: string): string =>
  value.replace(/((?:^|[\\/*?])(?:users|home|documents and settings)[*?]*[\\/]+)[^\\/]+/gi, '$1…');

/** What of the active certificate a rule names. */
interface CertificateMatch { signer: boolean; thumbprint: string | null }

/** Only the Windows builds of the tests carry the certificate, so a rule for another platform can't match it. */
function certificateMatch(rule: CortexPreventionRuleDoc, activeCert: ActiveAchillesCert | null): CertificateMatch {
  const cert = appliesTo(rule, 'windows') ? activeCert : null;
  return {
    signer: cert !== null && (rule.signer ?? []).some((value) => certificateAllowMatches({ value }, cert)),
    thumbprint: (cert && rule.thumbprint?.find((sha256) => certificateAllowMatches({ sha256 }, cert))) ?? null,
  };
}

/** A thumbprint can only be compared as SHA-256, and only when the certificate's own is known. */
function thumbprintUnchecked(rule: CortexPreventionRuleDoc, cert: ActiveAchillesCert): boolean {
  return appliesTo(rule, 'windows') && (rule.thumbprint ?? []).some((t) => !cert.sha256 || t.replace(/[:\s]/g, '').length !== SHA256_HEX_LENGTH);
}

const EFFECTS: Record<CortexExclusionFinding['kind'], { covers: string; effect: string }> = {
  certificate_trust: { covers: 'trusts the Achilles signing certificate', effect: 'the Achilles tests signed with it' },
  folder_exclusion: { covers: 'covers the Achilles working folder', effect: 'the Achilles tests that run there' },
  agent_exclusion: { covers: 'covers the Achilles agent', effect: 'what the agent does' },
};

function ruleFindings(rule: CortexPreventionRuleDoc, cert: CertificateMatch, certName: string | null): CortexExclusionFinding[] {
  const folders = (rule.path ?? []).filter((value) => coversTestFolder(rule, value));
  // A folder rule covers the agent in it too: that is one finding, not two.
  const agents = (rule.path ?? []).filter((value) => namesAgent(value) || (folders.length === 0 && coversAgent(rule, value)));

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

const PART_LABELS = { prevention_rules: 'Prevention rules', legacy_exceptions: 'Legacy exceptions', endpoints: 'Endpoints' } as const;
const PART_USES: Record<keyof typeof PART_LABELS, string> = {
  prevention_rules: 'rules that keep Cortex XDR from preventing Achilles tests',
  legacy_exceptions: 'exceptions that mention Achilles',
  endpoints: 'missed tests that a rule covers',
};

/** One sentence for each part the findings rest on that was not read well, so that an empty list is not taken for "nothing found". */
export function unreadPartNotes(parts: Partial<Record<CortexPosturePart, CortexPosturePartStatus>> | null): string[] {
  return (Object.keys(PART_LABELS) as Array<keyof typeof PART_LABELS>).flatMap((part) => {
    const uses = PART_USES[part];
    const last = `What is shown rests on the last good read, if there was one, and may lack ${uses}.`;
    const text = {
      ok: null,
      not_available: `not available in this Cortex XDR tenant, so ${uses} can't be shown.`,
      refused: `Cortex XDR refused the last read. ${last}`,
      error: `the last read failed. ${last}`,
      not_read: `not read yet, so ${uses} can't be shown.`,
    }[parts?.[part]?.state ?? 'not_read'];
    return text === null ? [] : [`${PART_LABELS[part]}: ${text}`];
  });
}

const MAX_NAMED = 3;

/** "2 rules (A, B)", with at most three names. */
function counted(noun: string, names: string[]): string {
  const more = names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : '';
  return `${names.length} ${noun}${names.length === 1 ? '' : 's'} (${names.slice(0, MAX_NAMED).join(', ')}${more})`;
}

/** The path of a test on a host that a rule covers with nothing left to doubt, or null. */
function coveredPath(rule: CortexPreventionRuleDoc, cert: CertificateMatch, os: TestOs, paths: string[]): string | null {
  if (!appliesTo(rule, os) || rule.hash || rule.has_command || rule.unreadable_conditions.length > 0) return null;
  if (rule.signer || rule.thumbprint) {
    // On the hosts of other platforms the tests are not signed with it, whatever the rule's platform.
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
  const isActive = (d: { status: string | null; platform: string | null }) => (
    d.status !== 'disabled' && !UNTESTED_PLATFORMS.has(d.platform ?? ''));
  const [status] = await newestPostureDocs(es, tenant, 'posture_status', 1);
  const rules = (await allPostureDocs(es, tenant, 'prevention_rule')).filter(isActive)
    .map((rule) => ({ rule, cert: certificateMatch(rule, activeCert) }));
  const exceptions = (await allPostureDocs(es, tenant, 'legacy_exception')).filter(isActive);

  const found = rules.map(({ rule, cert }) => ({ rule, findings: ruleFindings(rule, cert, activeCert?.subjectCn ?? null) }));
  const report: CortexExclusionGapReport = {
    critical: [...found.flatMap(({ findings }) => findings), ...exceptions.flatMap(exceptionFindings)],
    gaps: [],
    notes: unreadPartNotes(status?.parts ?? null),
  };
  // Read in part, and nothing recognized in the rest: it may still cover Achilles,
  // unless its path was read completely, for then that path covers neither folder nor agent.
  const pathRead = (rule: CortexPreventionRuleDoc) => rule.path !== null && !rule.unreadable_conditions.includes('path');
  const unclearRules = found
    .filter(({ rule, findings }) => findings.length === 0 && rule.unreadable_conditions.length > 0 && !pathRead(rule))
    .map(({ rule }) => rule.name ?? rule.rule_id);
  if (unclearRules.length > 0) {
    report.notes.push(`Prevention rules: Achilles can't read every condition of ${counted('rule', unclearRules)}. Check in Cortex XDR what is covered.`);
  }
  const unclearExceptions = exceptions.filter((x) => x.text_unreadable === true).map((x) => x.name ?? x.exception_id);
  if (unclearExceptions.length > 0) {
    report.notes.push(`Legacy exceptions: Achilles can't read the text of ${counted('exception', unclearExceptions)}. Check in Cortex XDR what is covered.`);
  }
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
