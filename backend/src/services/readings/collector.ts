// Run readings: gather what one run's pack is built from. The only module of
// the feature that reads Elasticsearch; the pack builder itself does no I/O.
//
// It reads the run's result documents (the flags the rule verdict rests on) and
// every alert the connected EDRs hold for the run's host around the run,
// whether or not the rules linked them: the gap between the two is what a
// reading is for. It fails closed: when a store that should answer does not,
// the run is not read on partial evidence but looked at again later.

import type { estypes } from '@elastic/elasticsearch';
import { SettingsService } from '../analytics/settings.js';
import { getSharedEsClient } from '../analytics/sharedClient.js';
import { hostMatches, parseSqliteUtc, shortHostname } from '../edr/agent-kill-evidence.js';
import { configuredVendorIndices } from '../edr/edr-configured.js';
import { fetchEdrDocs } from '../outcomes/edr.js';
import type { EdrDocs } from '../outcomes/edr.js';
import { controlsOf, resultDocIds } from '../outcomes/verdict.js';
import { ACHILLES_MITIGATION_FIELDS, isAchillesMitigated } from '../shared/achillesMitigation.js';
import type { Task } from '../../types/agent.js';
import { withoutConfirmation } from './confirmedFields.js';
import type { AlertEvidenceItem, AlertInput, ReadingInput } from './types.js';

const HYGIENE = 'cyber-hygiene';
const ALERTS_PER_VENDOR = 100;
const SEARCH_TIMEOUT_MS = 8_000;
/** Alerts raised this long before the run are shown too, marked as outside it. */
const BEFORE_RUN_MS = 6 * 60 * 60_000;
/** An EDR writes its alert up to this long after the activity (as `edr/runEvidence.ts`). */
const AFTER_RUN_MS = 30 * 60_000;
const ACTIVITY_LEAD_MS = 5 * 60_000;
/** The widest span of time searched for one run, whatever its times say. */
const MAX_SPAN_MS = 24 * 60 * 60_000;

const ALERT_FIELDS = [
  'alert_id', 'alert_title', 'description', 'severity', 'category', 'service_source', 'source_type',
  'created_at', 'first_activity_at', 'last_activity_at', 'mitre_techniques', 'prevention_action',
  'evidence_hostnames', 'evidence_filenames', 'evidence_filepaths', 'evidence_items', 'tenant_id', 'cid',
  ...ACHILLES_MITIGATION_FIELDS,
];

export type Collected =
  | { ok: true; input: ReadingInput }
  /** Not an attack-test run a reading weighs (a hygiene bundle, a run with no host). */
  | { ok: false; reason: 'not_readable' }
  /** A store did not answer: look again later. */
  | { ok: false; reason: 'evidence_unavailable' };

export interface AlertSearch {
  status: 'ok' | 'unavailable';
  alerts: AlertInput[];
  tenantIds: string[];
}

export interface EvidenceSources {
  docs(ids: string[]): Promise<EdrDocs>;
  alerts(hostname: string, fromMs: number, toMs: number): Promise<AlertSearch>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function itemsOf(v: unknown): AlertEvidenceItem[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object').map((x) => ({
    file: str(x.file), path: str(x.path), parent: str(x.parent), parent_path: str(x.parent_path),
    kind: str(x.kind), verdict: str(x.verdict), action: str(x.action), started_at: str(x.started_at), added_at: str(x.added_at),
  }));
}

/** One alert document in the shape the pack builder takes. */
export function alertInputOf(vendor: string, id: string, source: Record<string, unknown>): AlertInput {
  return {
    id: str(source.alert_id) ?? id,
    vendor,
    title: str(source.alert_title) ?? '',
    description: str(source.description),
    severity: str(source.severity),
    category: str(source.category),
    source: str(source.service_source) ?? str(source.source_type),
    created_at: str(source.created_at),
    first_activity_at: str(source.first_activity_at),
    last_activity_at: str(source.last_activity_at),
    techniques: strings(source.mitre_techniques),
    prevention_action: str(source.prevention_action),
    hostnames: strings(source.evidence_hostnames),
    files: strings(source.evidence_filenames),
    paths: strings(source.evidence_filepaths),
    items: itemsOf(source.evidence_items),
    achilles_mitigated: isAchillesMitigated(source),
  };
}

/**
 * Coarse query for a host's alerts around a run. The host clause is a prefix
 * (legacy clusters map `evidence_hostnames` either way); `hostMatches` decides.
 * An alert counts when it was raised in the span, or when its activity span
 * overlaps the run (a Defender alert stays open for days and gains evidence).
 * Which of them are inside the run window is the pack builder's decision.
 */
export function hostAlertsQuery(hostname: string, fromMs: number, toMs: number): estypes.QueryDslQueryContainer {
  const hostPrefix = `${shortHostname(hostname).replace(/[*?\\]/g, '')}*`;
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    bool: {
      filter: [
        { term: { doc_type: 'alert' } },
        {
          bool: {
            should: [
              { wildcard: { evidence_hostnames: { value: hostPrefix, case_insensitive: true } } },
              { wildcard: { 'evidence_hostnames.keyword': { value: hostPrefix, case_insensitive: true } } },
            ],
            minimum_should_match: 1,
          },
        },
        {
          bool: {
            should: [
              { range: { created_at: { gte: iso(fromMs - BEFORE_RUN_MS), lte: iso(toMs + AFTER_RUN_MS) } } },
              {
                bool: {
                  filter: [
                    { range: { first_activity_at: { lte: iso(toMs + AFTER_RUN_MS) } } },
                    { range: { last_activity_at: { gte: iso(fromMs - ACTIVITY_LEAD_MS) } } },
                  ],
                },
              },
            ],
            minimum_should_match: 1,
          },
        },
      ],
    },
  };
}

async function searchAlerts(hostname: string, fromMs: number, toMs: number): Promise<AlertSearch> {
  const none: AlertSearch = { status: 'ok', alerts: [], tenantIds: [] };
  const vendors = configuredVendorIndices();
  if (vendors.length === 0) return none;
  const svc = new SettingsService();
  // Alerts live in the analytics store: with none there are none to read.
  if (!svc.isConfigured()) return none;
  try {
    const client = getSharedEsClient(svc.getSettings());
    const query = hostAlertsQuery(hostname, fromMs, toMs);
    const res = await client.msearch(
      {
        searches: vendors.flatMap((v) => [
          { index: v.index, ignore_unavailable: true, allow_no_indices: true },
          { size: ALERTS_PER_VENDOR, query, _source: ALERT_FIELDS, sort: [{ created_at: { order: 'desc' as const, unmapped_type: 'date' } }] },
        ]),
      },
      { requestTimeout: SEARCH_TIMEOUT_MS },
    );
    const alerts: AlertInput[] = [];
    const tenants = new Set<string>();
    for (let i = 0; i < vendors.length; i++) {
      const r = res.responses[i];
      if (!r || 'error' in r) {
        if (r && 'error' in r && r.error.type === 'index_not_found_exception') continue;
        return { status: 'unavailable', alerts: [], tenantIds: [] };
      }
      // An answer from part of an index is part of the alerts.
      if ((r._shards?.failed ?? 0) > 0 || r.timed_out) return { status: 'unavailable', alerts: [], tenantIds: [] };
      for (const hit of r.hits.hits) {
        const source = (hit._source ?? {}) as Record<string, unknown>;
        if (!hostMatches(hostname, strings(source.evidence_hostnames))) continue;
        alerts.push(alertInputOf(vendors[i].vendor, hit._id ?? '', source));
        for (const t of [str(source.tenant_id), str(source.cid)]) if (t) tenants.add(t);
      }
    }
    return { status: 'ok', alerts, tenantIds: [...tenants].sort() };
  } catch (err) {
    console.warn('[readings] Alert lookup failed:', err instanceof Error ? err.message : err);
    return { status: 'unavailable', alerts: [], tenantIds: [] };
  }
}

/**
 * The run's result documents as the rules alone see them. A person's
 * confirmation on a document (confirmedFields.ts) is taken off before the
 * pack is built: it was made from a reading, and must not come back as
 * evidence for the next one or change the rule verdict the pack states.
 */
async function ruleOnlyDocs(ids: string[]): Promise<EdrDocs> {
  const read = await fetchEdrDocs(ids);
  return { status: read.status, docs: new Map([...read.docs].map(([id, source]) => [id, withoutConfirmation(source)])) };
}

export const liveSources: EvidenceSources = { docs: ruleOnlyDocs, alerts: searchAlerts };

/**
 * The span of time a run's alerts are looked for in. The server's own times
 * bound it (`assigned_at` to `completed_at`); the agent's are used only inside
 * a day of those, since an agent's clock is not ours.
 */
export function searchSpan(task: Task): { fromMs: number; toMs: number } | null {
  const serverEnd = task.completed_at ? parseSqliteUtc(task.completed_at) : NaN;
  if (!Number.isFinite(serverEnd)) return null;
  const near = (ms: number) => Number.isFinite(ms) && Math.abs(ms - serverEnd) <= MAX_SPAN_MS;
  const starts = [task.assigned_at ? parseSqliteUtc(task.assigned_at) : NaN, task.result?.started_at ? Date.parse(task.result.started_at) : NaN].filter(near);
  const ends = [serverEnd, task.result?.completed_at ? Date.parse(task.result.completed_at) : NaN].filter(near);
  const toMs = Math.max(...ends);
  const fromMs = starts.length ? Math.min(...starts) : toMs;
  return { fromMs: Math.max(Math.min(fromMs, toMs), toMs - MAX_SPAN_MS), toMs };
}

/** The category the verdict rules use for the task. */
export function categoryOf(task: Task): string | null {
  return task.payload?.metadata?.category ?? task.result?.bundle_results?.bundle_category ?? null;
}

/** Everything `buildEvidencePack` takes for one finished run. */
export async function collectReadingInput(task: Task, sources: EvidenceSources = liveSources): Promise<Collected> {
  if (task.type !== 'execute_test' || (task.status !== 'completed' && task.status !== 'failed')) return { ok: false, reason: 'not_readable' };
  const category = categoryOf(task);
  if (category === HYGIENE) return { ok: false, reason: 'not_readable' };
  const result = task.result ?? null;
  const hostname = task.agent_hostname ?? result?.hostname ?? '';
  if (!hostname) return { ok: false, reason: 'not_readable' };

  const controls = controlsOf(result?.bundle_results?.controls);
  const ids = task.status === 'completed' ? resultDocIds(task.id, category, controls) : [task.id];
  const edr = await sources.docs(ids);
  // `not_configured` is an install with no analytics store: exit codes are all its rules have.
  if (edr.status === 'unavailable') return { ok: false, reason: 'evidence_unavailable' };

  const span = searchSpan(task);
  const found = span ? await sources.alerts(hostname, span.fromMs, span.toMs) : { status: 'ok' as const, alerts: [], tenantIds: [] };
  if (found.status !== 'ok') return { ok: false, reason: 'evidence_unavailable' };

  return {
    ok: true,
    input: {
      task: {
        id: task.id,
        status: task.status,
        test_uuid: task.payload?.test_uuid ?? '',
        test_name: task.payload?.test_name ?? '',
        category,
        techniques: task.payload?.metadata?.techniques ?? [],
        tactics: task.payload?.metadata?.tactics ?? [],
        hostname,
        assigned_at: task.assigned_at ?? null,
        completed_at: task.completed_at ?? null,
        execution_timeout: task.payload?.execution_timeout ?? null,
        error: result?.error ?? null,
      },
      result,
      edrDocs: Object.fromEntries(edr.docs),
      edrStatus: edr.status,
      alerts: found.alerts,
      tenantIds: found.tenantIds,
    },
  };
}
