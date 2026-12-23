// Reading the posture index back. Every read is limited to one tenant's documents.

import type { Client } from '@elastic/elasticsearch';
import type { QueryDslQueryContainer } from '@elastic/elasticsearch/lib/api/types.js';
import { IntegrationsSettingsService } from '../integrations/settings.js';
import { CORTEX_POSTURE_INDEX } from './index-management.js';
import { cortexTenantKey } from './normalize.js';
import type { CortexPostureDoc, CortexPostureDocMeta } from '../../types/cortex.js';

const PAGE_SIZE = 5_000;

/** The field that identifies a listed document within its tenant, and sorts the pages. */
const ID_FIELDS = {
  endpoint: 'endpoint_id',
  profile: 'profile_id',
  prevention_rule: 'rule_id',
  legacy_exception: 'exception_id',
} as const;

type DocType = CortexPostureDoc['doc_type'];
type Stored<K extends DocType> = Extract<CortexPostureDoc, { doc_type: K }> & CortexPostureDocMeta;

/** The tenant whose posture is shown, or null when Cortex XDR is not configured. */
export function currentCortexTenant(): string | null {
  const apiUrl = new IntegrationsSettingsService().getCortexCredentials()?.api_url;
  return apiUrl ? cortexTenantKey(apiUrl) : null;
}

export function postureFilter(tenant: string, docType: DocType): QueryDslQueryContainer[] {
  return [{ term: { doc_type: docType } }, { term: { tenant } }];
}

/** The newest documents of a kind, newest first; with `days`, only those of that many days. */
export async function newestPostureDocs<K extends DocType>(es: Client, tenant: string, docType: K, size: number, days?: number): Promise<Array<Stored<K>>> {
  const res = await es.search<Stored<K>>({
    index: CORTEX_POSTURE_INDEX,
    size,
    query: {
      bool: { filter: [...postureFilter(tenant, docType), ...(days === undefined ? [] : [{ range: { timestamp: { gte: `now-${days}d` } } }])] },
    },
    sort: [{ timestamp: 'desc' }],
  }).catch(missingIndex);
  return sourcesOf<Stored<K>>(res);
}

/**
 * Every listed document of a kind. Paged with search_after: one search stops at
 * max_result_window (10,000), and a larger tenant would be read in part.
 */
export async function allPostureDocs<K extends keyof typeof ID_FIELDS>(es: Client, tenant: string, docType: K): Promise<Array<Stored<K>>> {
  const all: Array<Stored<K>> = [];
  let searchAfter: Array<string | number> | undefined;
  while (true) {
    const res = await es.search<Stored<K>>({
      index: CORTEX_POSTURE_INDEX,
      size: PAGE_SIZE,
      query: { bool: { filter: postureFilter(tenant, docType) } },
      sort: [{ [ID_FIELDS[docType]]: 'asc' }],
      ...(searchAfter ? { search_after: searchAfter } : {}),
    }).catch(missingIndex);
    all.push(...sourcesOf<Stored<K>>(res));
    const hits = res.hits.hits as Array<{ sort?: Array<string | number> }>;
    searchAfter = hits[hits.length - 1]?.sort;
    if (hits.length < PAGE_SIZE || !searchAfter) return all;
  }
}

export function sourcesOf<T>(res: { hits: { hits: Array<{ _source?: T }> } }): T[] {
  return res.hits.hits.map((h) => h._source).filter((s): s is T => s !== undefined);
}

/** A missing index (posture never ran, no results yet) reads as empty. */
export function missingIndex(err: unknown): { hits: { hits: [] } } {
  if ((err as { meta?: { statusCode?: number } })?.meta?.statusCode === 404) return { hits: { hits: [] } };
  throw err;
}
