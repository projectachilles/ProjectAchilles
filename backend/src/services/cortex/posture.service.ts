// Cortex XDR posture pass: how well Cortex protects the endpoints, and which
// rules could blind it to tests. Reads only, on its own cadence.
//
//  - Endpoints                  → doc_type 'endpoint', plus the time series
//                                 'endpoint_health' and 'protection_score'
//  - Prevention profiles        → doc_type 'profile'
//  - Disabled prevention rules  → doc_type 'prevention_rule'
//  - Legacy exceptions          → doc_type 'legacy_exception'
//  - How each part's read went  → doc_type 'posture_status'
//
// Each part stands alone: one the tenant lacks or refuses leaves the others.
// Commands, free text, user names and e-mail addresses are never stored. Field
// names come from the public documentation; not validated live.

import type { Client } from '@elastic/elasticsearch';
import { CortexApiError, type CortexClient } from './cortex-client.js';
import { CORTEX_POSTURE_INDEX, ensureCortexPostureIndex } from './index-management.js';
import { cortexTenantKey } from './normalize.js';
import { allPostureDocs, newestPostureDocs } from './posture-docs.js';
import { cortexExclusionGaps } from './posture-findings.js';
import { computeCortexProtectionScore, cortexTime, cortexValue, isUninstalled } from './protection-score.js';
import { shortHostname } from '../edr/agent-kill-evidence.js';
import { describeError } from '../shared/networkError.js';
import { resolveActiveAchillesCert, type ActiveAchillesCert } from '../sophos/posture.service.js';
import type { TimeWindow } from '../analytics/integration-window.js';
import type {
  CortexEndpointDoc,
  CortexEndpointHealthCounts,
  CortexExceptionMention,
  CortexExclusionGapReport,
  CortexLegacyExceptionDoc,
  CortexPostureDoc,
  CortexPostureDocMeta,
  CortexPosturePart,
  CortexPosturePartStatus,
  CortexPosturePassResult,
  CortexPostureStatus,
  CortexPreventionRuleDoc,
  CortexProfileDoc,
  CortexProfileList,
  CortexProtectionScore,
} from '../../types/cortex.js';

export const CORTEX_POSTURE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The pass holds the sync. Asked between requests, so one that hangs can take longer. */
const MAX_PASS_MS = 5 * 60 * 1000;
/** A longer list is an error: stored in part, it would read as complete. */
const MAX_ITEMS = 50_000;
const BULK_CHUNK = 500;
/** Elasticsearch's max_result_window: far more passes than a year has. */
const MAX_TREND_POINTS = 10_000;

type Raw = Record<string, unknown>;
type PostureClient = Pick<CortexClient, 'listEndpoints' | 'listPreventionProfiles' | 'listDisabledPreventionRules' | 'listLegacyExceptions'>;
type SnapshotDoc = CortexEndpointDoc | CortexProfileDoc | CortexPreventionRuleDoc | CortexLegacyExceptionDoc;

const DOC_TYPES = {
  endpoints: 'endpoint',
  profiles: 'profile',
  prevention_rules: 'prevention_rule',
  legacy_exceptions: 'legacy_exception',
} as const satisfies Record<CortexPosturePart, SnapshotDoc['doc_type']>;

/** Ends the whole pass, not only the part being read. */
class PassEndedError extends Error {}

// ---------------------------------------------------------------------------
// Reading the raw items
// ---------------------------------------------------------------------------

const str = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const isoTime = (v: unknown): string | null => {
  const ms = cortexTime(v);
  return ms === null ? null : new Date(ms).toISOString();
};
/** `AGENT_OS_WINDOWS` and `Windows` both read as `windows`. */
const platform = (v: unknown): string | null => cortexValue(v)?.replace(/^agent_os_/, '') ?? null;

function isolated(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  const state = cortexValue(v)?.replace(/^agent_/, '');
  return state === 'isolated' ? true : state === 'unisolated' ? false : null;
}

/** Every item of a paged list, or an error: a list read in part must not replace a complete one. */
export async function readAll(fetchPage: (offset: number) => Promise<{ items: Raw[]; total: number }>): Promise<Raw[]> {
  const all: Raw[] = [];
  while (true) {
    const { items, total } = await fetchPage(all.length);
    if (total > MAX_ITEMS) throw new Error(`Cortex XDR lists ${total} items, more than the ${MAX_ITEMS} this version reads`);
    all.push(...items);
    if (all.length >= total) return all;
    if (items.length === 0) throw new Error(`Cortex XDR sent an empty page before the end of the list (${all.length} of ${total} items)`);
  }
}

/**
 * The items by id, and whether an id came twice. An item without one is
 * skipped; a list where none has one is of a shape we don't know.
 */
function byId(items: unknown[], idField: string): { items: Map<string, Raw>; repeated: boolean } {
  const out = new Map<string, Raw>();
  let withId = 0;
  for (const item of items) {
    const id = isObject(item) ? str(item[idField]) : null;
    if (id === null) continue;
    withId++;
    out.set(id, item as Raw);
  }
  if (items.length > 0 && withId === 0) {
    throw new Error(`None of the ${items.length} items read from Cortex XDR has a ${idField}: the reply has a shape this version does not know`);
  }
  if (withId < items.length) {
    console.warn(`[Cortex-Posture] ${items.length - withId} of ${items.length} items have no ${idField}: skipped`);
  }
  return { items: out, repeated: withId > out.size };
}

/**
 * A paged list by id. An id that comes twice means that the list shifted
 * between two pages, so others may be missing: it is read once more from the
 * start, and a second repeat is an error.
 */
async function readById(idField: string, fetchPage: (offset: number) => Promise<{ items: Raw[]; total: number }>): Promise<Map<string, Raw>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { items, repeated } = byId(await readAll(fetchPage), idField);
    if (!repeated) return items;
  }
  throw new Error('Cortex XDR sent some items twice, in two reads: the list shifted while it was read, and others may be missing');
}

/** The error text to store: a Cortex error without the part of the reply body it quotes. */
function storableError(err: unknown): string {
  const message = describeError(err);
  if (!(err instanceof CortexApiError)) return message;
  const body = err.bodySnippet.trimEnd();
  const text = body && message.endsWith(body) ? message.slice(0, -body.length).trimEnd() : message;
  return err.statusCode === 403 ? `${text} The tenant may also have this feature switched off.` : text;
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

function toEndpointDoc(id: string, e: Raw): CortexEndpointDoc {
  const host = str(e.endpoint_name);
  const policy = e.assigned_prevention_policy;
  return {
    doc_type: 'endpoint',
    endpoint_id: id,
    hostname: host === null ? null : shortHostname(host).toUpperCase() || null,
    os_type: platform(e.os_type),
    agent_version: str(e.endpoint_version),
    content_version: str(e.content_version),
    endpoint_status: cortexValue(e.endpoint_status),
    operational_status: cortexValue(e.operational_status),
    content_status: cortexValue(e.content_status),
    is_isolated: isolated(e.is_isolated),
    last_seen: isoTime(e.last_seen),
    prevention_policy: typeof policy === 'string' ? policy.trim() : null,
  };
}

function toProfileDoc(id: string, p: Raw): CortexProfileDoc {
  return {
    doc_type: 'profile',
    profile_id: id,
    name: str(p.name),
    platform: platform(p.type),
    is_default: bool(p.is_default),
    usage_count: Number.isInteger(p.usage_count) ? (p.usage_count as number) : null,
    modified_at: isoTime(p.modification_time),
  };
}

function toPreventionRuleDoc(id: string, r: Raw): CortexPreventionRuleDoc {
  const unreadable: string[] = [];
  const isEmpty = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && !v.trim());
  if (!isObject(r.conditions) && !isEmpty(r.conditions)) unreadable.push('conditions');
  const conditions = isObject(r.conditions) ? r.conditions : {};
  const { command } = conditions;
  /** Every value of a condition; one we can't read is named, or the rule would look broader than it is. */
  const values = (field: string, raw: unknown): string[] | null => {
    const present = (Array.isArray(raw) ? raw : [raw]).filter((v) => !isEmpty(v));
    const texts = present.map(str).filter((v): v is string => v !== null);
    if (texts.length < present.length) unreadable.push(field);
    return texts.length > 0 ? texts : null;
  };
  return {
    doc_type: 'prevention_rule',
    rule_id: id,
    name: str(r.rule_name),
    platform: platform(r.platform),
    status: cortexValue(r.status),
    scope: cortexValue(r.scope),
    path: values('path', conditions.path),
    hash: values('hash', conditions.hash),
    signer: values('signer', conditions.signer),
    thumbprint: values('thumbprint', conditions.sign_thumbprint),
    has_command: Array.isArray(command) ? command.length > 0 : Boolean(command),
    unreadable_conditions: unreadable,
  };
}

/**
 * The folders tests run in, as a whole folder name: not `c:\f0x`, nor
 * `/srv/opt/f0`. On macOS `/tmp` is really `/private/tmp`.
 */
const TEST_FOLDER = /(?<![\w.-])(?:c:[\\/]+f0|(?:\/private)?\/tmp\/f0|\/opt\/f0)(?![\w-]|\.\w)/i;

/** What of Achilles the display text of a legacy exception mentions. */
export function legacyExceptionMentions(conditions: unknown, certName: string | null): CortexExceptionMention[] {
  if (typeof conditions !== 'string') return [];
  const text = conditions.toLowerCase();
  const cert = certName?.trim().toLowerCase();
  const out: CortexExceptionMention[] = [];
  if (text.includes('achilles-agent')) out.push('agent');
  if (TEST_FOLDER.test(text)) out.push('folder');
  if (cert && text.includes(cert)) out.push('certificate');
  return out;
}

function toLegacyExceptionDoc(id: string, x: Raw, certName: string | null): CortexLegacyExceptionDoc {
  return {
    doc_type: 'legacy_exception',
    exception_id: id,
    name: str(x.rule_name),
    platform: platform(x.platform),
    status: cortexValue(x.status),
    module_name: str(x.module_name),
    is_global: Array.isArray(x.profile_ids) ? x.profile_ids.length === 0 : null,
    mentions: legacyExceptionMentions(x.conditions, certName),
    text_unreadable: typeof x.conditions !== 'string',
  };
}

function healthCounts(endpoints: CortexEndpointDoc[]): CortexEndpointHealthCounts {
  const count = <K extends keyof CortexEndpointDoc>(field: K, ...values: Array<CortexEndpointDoc[K]>): number | null => {
    const reported = endpoints.filter((e) => e[field] !== null);
    return reported.length > 0 ? reported.filter((e) => values.includes(e[field])).length : null;
  };
  return {
    total: endpoints.length,
    connected: count('endpoint_status', 'connected'),
    disconnected: count('endpoint_status', 'disconnected'),
    lost: count('endpoint_status', 'lost'),
    partially_protected: count('operational_status', 'partially_protected'),
    unprotected: count('operational_status', 'unprotected'),
    content_outdated: count('content_status', 'outdated', 'out_of_date'),
    isolated: count('is_isolated', true),
  };
}

// ---------------------------------------------------------------------------
// Pass
// ---------------------------------------------------------------------------

export class CortexPostureService {
  private readonly tenant: string;

  /** The queries need no Cortex client. */
  constructor(private readonly es: Client, private readonly client: PostureClient | null, apiUrl: string) {
    this.tenant = cortexTenantKey(apiUrl);
  }

  /**
   * Read and store every part. Never throws. `stillWanted` turns false when the
   * tenant changed or a reset was asked: the pass then stores nothing more, but
   * for a part whose storing has begun, so that none is left half replaced.
   */
  async runPosturePass(stillWanted: () => boolean = () => true): Promise<CortexPosturePassResult> {
    const startedAt = Date.now();
    const checkWanted = (): void => {
      if (!stillWanted()) throw new PassEndedError('The tenant was changed or a reset was asked during the posture pass: ended');
    };
    /** Every request to Cortex goes through here, so both are asked between pages and between parts. */
    const guarded = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      checkWanted();
      if (Date.now() - startedAt > MAX_PASS_MS) {
        throw new Error('Reading the posture took longer than 5 minutes, so this part was not read, or not to its end');
      }
      try {
        return await call(...args);
      } finally {
        // Before anything is stored, or after a 404 deleted.
        checkWanted();
      }
    };
    const result: CortexPosturePassResult = { parts: null, protectionScore: null, durationMs: 0 };
    try {
      const cortex = this.client;
      if (!cortex) throw new Error('Cortex XDR integration is not configured');
      const client: PostureClient = {
        listEndpoints: guarded((offset) => cortex.listEndpoints(offset)),
        listPreventionProfiles: guarded(() => cortex.listPreventionProfiles()),
        listDisabledPreventionRules: guarded((offset) => cortex.listDisabledPreventionRules(offset)),
        listLegacyExceptions: guarded((offset) => cortex.listLegacyExceptions(offset)),
      };
      await ensureCortexPostureIndex();
      const at = new Date(startedAt).toISOString();
      const meta: CortexPostureDocMeta = { tenant: this.tenant, snapshot_id: at, timestamp: at };

      result.parts = {
        endpoints: await this.runPart('endpoints', async () => {
          const stored = await this.storeEndpoints(client, meta);
          result.protectionScore = stored.score;
          return stored.count;
        }),
        profiles: await this.runPart('profiles', async () => {
          const { items } = byId(await client.listPreventionProfiles(), 'id');
          return this.replaceSnapshot('profiles', meta, Array.from(items, ([id, p]) => ({ id, doc: toProfileDoc(id, p) })));
        }),
        prevention_rules: await this.runPart('prevention_rules', async () => {
          const items = await readById('rule_id', async (offset) => {
            const { rules, total } = await client.listDisabledPreventionRules(offset);
            return { items: rules, total };
          });
          return this.replaceSnapshot('prevention_rules', meta, Array.from(items, ([id, r]) => ({ id, doc: toPreventionRuleDoc(id, r) })));
        }),
        legacy_exceptions: await this.runPart('legacy_exceptions', async () => {
          const items = await readById('id', async (offset) => {
            const { exceptions, total } = await client.listLegacyExceptions(offset);
            return { items: exceptions, total };
          });
          const certName = resolveActiveAchillesCert()?.subjectCn ?? null;
          return this.replaceSnapshot('legacy_exceptions', meta, Array.from(items, ([id, x]) => ({ id, doc: toLegacyExceptionDoc(id, x, certName) })));
        }),
      };
      checkWanted();
      await this.store({ doc_type: 'posture_status', parts: result.parts }, meta, `posture_status-${this.tenant}`);
    } catch (err) {
      if (err instanceof PassEndedError) result.parts = null;
      result.error = describeError(err);
    }
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  /** `work` reads and stores a part, and returns how many documents it stored. */
  private async runPart(part: CortexPosturePart, work: () => Promise<number>): Promise<CortexPosturePartStatus> {
    const at = new Date().toISOString();
    try {
      return { state: 'ok', count: await work(), at };
    } catch (err) {
      if (err instanceof PassEndedError) throw err;
      const status = err instanceof CortexApiError ? err.statusCode : undefined;
      if (status !== 404) {
        // The log may quote Cortex's reply; the stored text does not.
        console.warn(`[Cortex-Posture-ERROR] ${part}: ${describeError(err)}`);
        return { state: status === 403 ? 'refused' : 'error', count: null, error: storableError(err), at };
      }
    }
    try {
      await this.deleteDocs(part);
      return { state: 'not_available', count: null, at };
    } catch (err) {
      console.warn(`[Cortex-Posture-ERROR] ${part}: ${describeError(err)}`);
      return { state: 'error', count: null, error: describeError(err), at };
    }
  }

  private async storeEndpoints(client: PostureClient, meta: CortexPostureDocMeta): Promise<{ count: number; score: number | null }> {
    const items = await readById('endpoint_id', async (offset) => {
      const { endpoints, total } = await client.listEndpoints(offset);
      return { items: endpoints, total };
    });
    const installed = [...items].filter(([, e]) => !isUninstalled(e));
    const docs = installed.map(([id, e]) => ({ id, doc: toEndpointDoc(id, e) }));
    const count = await this.replaceSnapshot('endpoints', meta, docs);
    await this.store({ doc_type: 'endpoint_health', counts: healthCounts(docs.map((d) => d.doc)) }, meta);
    const protection = computeCortexProtectionScore(installed.map(([, e]) => e));
    await this.store({ doc_type: 'protection_score', protection }, meta);
    return { count, score: protection.score };
  }

  private async store(doc: CortexPostureDoc, meta: CortexPostureDocMeta, id?: string): Promise<void> {
    await this.es.index({ index: CORTEX_POSTURE_INDEX, id, document: { ...doc, ...meta }, refresh: 'wait_for' });
  }

  /** Index a part's new docs, then drop its docs from earlier snapshots. Returns the number stored. */
  private async replaceSnapshot(part: CortexPosturePart, meta: CortexPostureDocMeta, docs: Array<{ id: string; doc: SnapshotDoc }>): Promise<number> {
    for (let i = 0; i < docs.length; i += BULK_CHUNK) {
      const res = await this.es.bulk({
        operations: docs.slice(i, i + BULK_CHUNK).flatMap(({ id, doc }) => [
          { index: { _index: CORTEX_POSTURE_INDEX, _id: `${DOC_TYPES[part]}-${this.tenant}-${id}` } },
          { ...doc, ...meta },
        ]),
        refresh: 'wait_for',
      });
      if (res.errors) {
        const first = res.items.find((item) => item.index?.error)?.index?.error;
        throw new Error(`Elasticsearch refused a ${DOC_TYPES[part]} document: ${first?.reason ?? 'no reason given'}`);
      }
    }
    await this.deleteDocs(part, meta.snapshot_id);
    return docs.length;
  }

  /** Delete this tenant's docs of a part, all but those of the snapshot to keep. */
  private async deleteDocs(part: CortexPosturePart, keepSnapshot?: string): Promise<void> {
    await this.es.deleteByQuery({
      index: CORTEX_POSTURE_INDEX,
      refresh: true,
      conflicts: 'proceed',
      query: {
        bool: {
          filter: [{ term: { doc_type: DOC_TYPES[part] } }, { term: { tenant: this.tenant } }],
          must_not: keepSnapshot === undefined ? [] : [{ term: { snapshot_id: keepSnapshot } }],
        },
      },
    });
  }

  // -------------------------------------------------------------------------
  // Queries (analytics routes): this tenant's stored documents only
  // -------------------------------------------------------------------------

  /** How the last read of each part went; `parts` is null before the first pass. */
  async getStatus(): Promise<CortexPostureStatus> {
    const [doc] = await newestPostureDocs(this.es, this.tenant, 'posture_status', 1);
    return doc ? { timestamp: doc.timestamp, parts: doc.parts } : { timestamp: null, parts: null };
  }

  async getEndpointHealth(days = 30): Promise<{
    latest: { timestamp: string; counts: CortexEndpointHealthCounts } | null;
    trend: Array<{ timestamp: string; counts: CortexEndpointHealthCounts }>;
  }> {
    const { latest, trend } = await this.timeSeries('endpoint_health', days);
    const point = (d: { timestamp: string; counts: CortexEndpointHealthCounts }) => ({ timestamp: d.timestamp, counts: d.counts });
    return { latest: latest && point(latest), trend: trend.map(point) };
  }

  /** The Achilles protection score: ours, not Palo Alto's. */
  async getProtectionScore(days = 30): Promise<{
    latest: (CortexProtectionScore & { timestamp: string }) | null;
    trend: Array<{ timestamp: string; score: number | null }>;
  }> {
    const { latest, trend } = await this.timeSeries('protection_score', days);
    return {
      latest: latest && { ...latest.protection, timestamp: latest.timestamp },
      trend: trend.map((d) => ({ timestamp: d.timestamp, score: d.protection.score })),
    };
  }

  /** With the state of the part: an empty list alone would not say that the tenant lacks it. */
  async getProfiles(): Promise<CortexProfileList> {
    const [status, docs] = await Promise.all([this.getStatus(), allPostureDocs(this.es, this.tenant, 'profile')]);
    const part = status.parts?.profiles;
    const items = docs
      .map(({ profile_id, name, platform: os, is_default, usage_count, modified_at }) => (
        { profile_id, name, platform: os, is_default, usage_count, modified_at }))
      .sort((a, b) => (a.platform ?? '').localeCompare(b.platform ?? '') || (a.name ?? '').localeCompare(b.name ?? ''));
    return { state: part?.state ?? 'not_read', ...(part?.error ? { error: part.error } : {}), items };
  }

  /** Rules and exceptions that blind Cortex XDR to Achilles, and the missed tests a rule covers. */
  async getExclusionGaps(resultsIndexPattern: string, window: TimeWindow | null, activeCert: ActiveAchillesCert | null, org?: string): Promise<CortexExclusionGapReport> {
    return cortexExclusionGaps(this.es, this.tenant, resultsIndexPattern, window, activeCert, org);
  }

  /**
   * The points of the last `days`, oldest first, and the newest of any age. A
   * tenant that no longer offers the endpoint list has no current one; after a
   * refused or failed read the last one stays, with its own time.
   */
  private async timeSeries<K extends 'endpoint_health' | 'protection_score'>(docType: K, days: number) {
    const [status, [newest], points] = await Promise.all([
      this.getStatus(),
      newestPostureDocs(this.es, this.tenant, docType, 1),
      newestPostureDocs(this.es, this.tenant, docType, MAX_TREND_POINTS, days),
    ]);
    const latest = status.parts?.endpoints.state === 'not_available' ? null : newest ?? null;
    return { latest, trend: points.reverse() };
  }
}
