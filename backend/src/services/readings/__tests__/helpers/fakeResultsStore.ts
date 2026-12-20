// A results store in memory for the override tests: the part of the
// Elasticsearch client the overrides use (search by ids, by the override id a
// document carries, the distinct ids on documents; bulk partial updates; the
// mapping call), over documents in nested form.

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
    const existing = into[key];
    if (isRecord(value) && isRecord(existing)) merge(existing, value);
    else into[key] = isRecord(value) ? structuredClone(value) : value;
  }
}

export function createFakeResultsStore() {
  const docs = new Map<string, StoredResult>();
  const state = {
    configured: true,
    /** Set to make the next searches or writes fail, as an unreachable cluster does. */
    failSearch: false,
    failBulk: false,
    searches: 0,
    bulks: 0,
    mapped: [] as string[],
    /** Runs once, just before the next bulk write is applied: what another writer does meanwhile. */
    beforeBulk: null as null | (() => void),
  };

  const hit = (id: string, doc: StoredResult, withSource: unknown) => ({
    _id: id,
    _index: doc.index,
    ...(withSource === false ? {} : { _source: structuredClone(doc.source) }),
  });

  const client = {
    async search(req: Record<string, any>) {
      state.searches += 1;
      if (state.failSearch) throw new Error('connect ECONNREFUSED');
      const query = req.query ?? {};
      let matched: Array<[string, StoredResult]> = [];
      if (query.ids) {
        matched = (query.ids.values as string[]).flatMap((id) => (docs.has(id) ? [[id, docs.get(id)!] as [string, StoredResult]] : []));
      } else if (query.term) {
        const [field, value] = Object.entries(query.term)[0];
        matched = [...docs].filter(([, d]) => read(d.source, field) === value);
      } else if (query.exists) {
        matched = [...docs].filter(([, d]) => read(d.source, query.exists.field) != null);
      } else {
        throw new Error(`fake results store: unsupported query ${JSON.stringify(query)}`);
      }
      const out: Record<string, unknown> = { hits: { hits: req.size === 0 ? [] : matched.map(([id, d]) => hit(id, d, req._source)) } };
      if (req.aggs?.ids?.terms) {
        const field = req.aggs.ids.terms.field as string;
        const counts = new Map<unknown, number>();
        for (const [, d] of matched) counts.set(read(d.source, field), (counts.get(read(d.source, field)) ?? 0) + 1);
        out.aggregations = { ids: { buckets: [...counts].map(([key, doc_count]) => ({ key, doc_count })) } };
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
          items.push({ index: { _id, status: 201 } });
          continue;
        }
        const { _index, _id } = req.operations[i].update;
        const doc = docs.get(_id);
        if (!doc || doc.index !== _index) {
          items.push({ update: { _id, status: 404, error: { type: 'document_missing_exception' } } });
          continue;
        }
        merge(doc.source, req.operations[i + 1].doc);
        items.push({ update: { _id, status: 200 } });
      }
      return { errors: items.some((item) => (Object.values(item)[0] as { error?: unknown }).error !== undefined), items };
    },
    /** A whole document, as ingestion writes one. */
    async index(req: { index: string; id: string; document: Record<string, unknown> }) {
      if (state.failBulk) throw new Error('connect ECONNREFUSED');
      docs.set(req.id, { index: req.index, source: structuredClone(req.document) });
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
