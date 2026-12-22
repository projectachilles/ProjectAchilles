// A results store in memory for the override tests: the part of the
// Elasticsearch client the overrides use (search by ids, by the override id a
// document carries, by flags with no id; the distinct ids on documents in
// pages; bulk partial updates, also conditional on a document's sequence
// number; the mapping call), over documents in nested form. It can answer as
// a cluster with a shard missing, and as a pattern that matches no index.

export interface StoredResult { index: string; source: Record<string, unknown> }

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Read `a.b.c` from a nested source. */
function read(source: Record<string, unknown>, path: string): unknown {
  let at: unknown = source;
  for (const part of path.split('.')) {
    if (!isRecord(at)) return undefined;
    at = at[part];
  }
  return at;
}

function merge(into: Record<string, unknown>, from: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(from)) {
    // Never a field of a result document, and writing one would reach Object.prototype.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const existing = into[key];
    if (isRecord(value) && isRecord(existing)) merge(existing, value);
    else into[key] = isRecord(value) ? structuredClone(value) : value;
  }
}

/** The queries the overrides send: ids, term, exists, and bool over them. */
function matches(id: string, source: Record<string, unknown>, query: Record<string, any>): boolean {
  if (query.ids) return (query.ids.values as string[]).includes(id);
  if (query.term) {
    const [field, value] = Object.entries(query.term)[0];
    return read(source, field) === value;
  }
  // As Elasticsearch: a field holding null does not exist.
  if (query.exists) return read(source, query.exists.field) != null;
  if (query.bool) {
    const all = (list: unknown) => ((list ?? []) as Array<Record<string, any>>);
    if (!all(query.bool.must).concat(all(query.bool.filter)).every((q) => matches(id, source, q))) return false;
    if (all(query.bool.must_not).some((q) => matches(id, source, q))) return false;
    const should = all(query.bool.should);
    const needed = query.bool.minimum_should_match ?? (should.length > 0 && all(query.bool.must).length === 0 ? 1 : 0);
    return should.filter((q) => matches(id, source, q)).length >= needed;
  }
  throw new Error(`fake results store: unsupported query ${JSON.stringify(query)}`);
}

export function createFakeResultsStore() {
  const docs = new Map<string, StoredResult>();
  // Every write gives its document a new sequence number, as Elasticsearch does.
  const seq = new Map<string, number>();
  let counter = 0;
  const touched = (id: string) => seq.set(id, (counter += 1));
  const seqOf = (id: string) => {
    if (!seq.has(id)) touched(id);
    return seq.get(id)!;
  };
  const state = {
    configured: true,
    /** Set to make the next searches or writes fail, as an unreachable cluster does. */
    failSearch: false,
    /** Set to make the sweep's listing of the overrides on documents fail, and nothing else. */
    failListing: false,
    failBulk: false,
    /** Set to answer searches as a cluster with a shard missing does: 200, and only part of the documents. */
    shardDown: null as null | ((id: string) => boolean),
    /** Set to answer as an index pattern that matches no index. */
    noIndex: false,
    /** Set to refuse partial updates of some documents, as a write-blocked index does. */
    writeBlocked: null as null | ((id: string) => boolean),
    searches: 0,
    bulks: 0,
    mapped: [] as string[],
    /** Runs once, just before the next bulk write is applied: what another writer does meanwhile. */
    beforeBulk: null as null | (() => void),
  };

  const hit = (id: string, doc: StoredResult, req: Record<string, any>) => ({
    _id: id,
    _index: doc.index,
    ...(req._source === false ? {} : { _source: structuredClone(doc.source) }),
    ...(req.seq_no_primary_term ? { _seq_no: seqOf(id), _primary_term: 1 } : {}),
  });

  const client = {
    async search(req: Record<string, any>) {
      state.searches += 1;
      if (state.failSearch) throw new Error('connect ECONNREFUSED');
      if (state.failListing && req.aggs) throw new Error('search_phase_execution_exception');
      if (state.noIndex) return { timed_out: false, _shards: { total: 0, successful: 0, failed: 0 }, hits: { hits: [] } };
      const down = state.shardDown;
      const matched = [...docs].filter(([id, d]) => !down?.(id) && matches(id, d.source, req.query ?? {}));
      const shown = req.size === 0 ? [] : matched.slice(0, req.size ?? 10);
      const out: Record<string, unknown> = {
        timed_out: false,
        _shards: down ? { total: 2, successful: 1, failed: 1 } : { total: 1, successful: 1, failed: 0 },
        hits: { hits: shown.map(([id, d]) => hit(id, d, req)) },
      };
      const composite = req.aggs?.ids?.composite;
      if (composite) {
        const field = composite.sources[0].id.terms.field as string;
        const counts = new Map<number, number>();
        for (const [, d] of matched) {
          const key = read(d.source, field) as number;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const after = composite.after?.id as number | undefined;
        const page = [...counts].sort(([a], [b]) => a - b).filter(([key]) => after === undefined || key > after).slice(0, composite.size);
        out.aggregations = {
          ids: {
            buckets: page.map(([key, doc_count]) => ({ key: { id: key }, doc_count })),
            ...(page.length > 0 ? { after_key: { id: page[page.length - 1][0] } } : {}),
          },
        };
      }
      return out;
    },
    async bulk(req: { operations: Array<Record<string, any>> }) {
      state.bulks += 1;
      if (state.failBulk) throw new Error('connect ECONNREFUSED');
      const hook = state.beforeBulk;
      state.beforeBulk = null;
      hook?.();
      const items: Array<Record<string, unknown>> = [];
      for (let i = 0; i < req.operations.length; i += 2) {
        // A whole document, as ingestion writes one: whatever was there is gone.
        if (req.operations[i].index) {
          const { _index, _id } = req.operations[i].index;
          docs.set(_id, { index: _index, source: structuredClone(req.operations[i + 1]) });
          touched(_id);
          items.push({ index: { _id, status: 201 } });
          continue;
        }
        const { _index, _id, if_seq_no } = req.operations[i].update;
        const doc = docs.get(_id);
        if (!doc || doc.index !== _index) {
          items.push({ update: { _id, status: 404, error: { type: 'document_missing_exception' } } });
          continue;
        }
        if (state.writeBlocked?.(_id)) {
          items.push({ update: { _id, status: 403, error: { type: 'cluster_block_exception' } } });
          continue;
        }
        // Written since it was read: a conditional write does nothing.
        if (if_seq_no !== undefined && if_seq_no !== seqOf(_id)) {
          items.push({ update: { _id, status: 409, error: { type: 'version_conflict_engine_exception' } } });
          continue;
        }
        merge(doc.source, req.operations[i + 1].doc);
        touched(_id);
        items.push({ update: { _id, status: 200 } });
      }
      return { errors: items.some((item) => (Object.values(item)[0] as { error?: unknown }).error !== undefined), items };
    },
    /** A whole document, as ingestion writes one. */
    async index(req: { index: string; id: string; document: Record<string, unknown> }) {
      if (state.failBulk) throw new Error('connect ECONNREFUSED');
      docs.set(req.id, { index: req.index, source: structuredClone(req.document) });
      touched(req.id);
      return { result: 'created' };
    },
    indices: {
      async putMapping(req: { index: string }) {
        state.mapped.push(req.index);
        return { acknowledged: true };
      },
    },
  };

  return {
    client,
    state,
    docs,
    /** Put a result document in the store, as ingestion leaves it. */
    put(id: string, exitCode: number, f0rtika: Record<string, unknown> = {}, index = 'achilles-results-2026.12'): void {
      docs.set(id, { index, source: { event: { ERROR: exitCode }, f0rtika: { ...f0rtika } } });
      touched(id);
    },
    /** A document's `f0rtika` object. */
    fields(id: string): Record<string, unknown> {
      return (docs.get(id)?.source.f0rtika ?? {}) as Record<string, unknown>;
    },
    /** A document's confirmation fields that hold a value. */
    confirmed(id: string): Record<string, unknown> {
      return Object.fromEntries(Object.entries(this.fields(id)).filter(([k, v]) => k.startsWith('confirmed_') && v !== null && v !== undefined));
    },
    settings: { configured: true, connectionType: 'direct', node: 'http://localhost:9200', apiKey: 'k', indexPattern: 'achilles-results-*' },
  };
}

export type FakeResultsStore = ReturnType<typeof createFakeResultsStore>;
