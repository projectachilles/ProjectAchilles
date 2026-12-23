// Evaluates the part of the Elasticsearch query language the tests need against
// plain documents, so a test can check which documents a query selects and not
// only how it is written. An unknown clause throws.

type Clause = Record<string, unknown>;
type Doc = Record<string, unknown>;

const AGE_MS: Record<string, number> = { h: 3_600_000, d: 86_400_000 };

const list = (v: unknown): Clause[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]) as Clause[];
const only = (clause: unknown): [string, unknown] => Object.entries(clause as object)[0] as [string, unknown];

export function field(doc: Doc, path: string): unknown {
  return path.split('.').reduce<unknown>((o, key) => (o as Doc | undefined | null)?.[key], doc);
}

/** What a search with this `_source` list returns of a document; all of it without a list. */
export function pickSource(doc: Doc, paths: string[] | undefined): Doc {
  if (paths === undefined) return doc;
  const out: Doc = {};
  for (const path of paths) {
    const value = field(doc, path);
    if (value === undefined) continue;
    const keys = path.split('.');
    const last = keys.pop()!;
    const parent = keys.reduce<Doc>((o, key) => (o[key] ??= {}) as Doc, out);
    parent[last] = value;
  }
  return out;
}

function boundary(value: unknown): number {
  const ago = /^now-(\d+)([hd])$/.exec(String(value));
  return ago ? Date.now() - Number(ago[1]) * AGE_MS[ago[2]] : Date.parse(String(value));
}

export function matchesQuery(doc: Doc, query: Clause): boolean {
  const [kind, body] = only(query);
  if (kind === 'term') {
    const [path, value] = only(body);
    return field(doc, path) === value;
  }
  if (kind === 'terms') {
    const [path, values] = only(body) as [string, unknown[]];
    return [field(doc, path)].flat().some((v) => values.includes(v));
  }
  if (kind === 'exists') return field(doc, (body as { field: string }).field) != null;
  if (kind === 'range') {
    const [path, range] = only(body);
    const value = field(doc, path);
    return value != null && Date.parse(String(value)) >= boundary((range as { gte: unknown }).gte);
  }
  if (kind === 'regexp') {
    const [path, { value }] = only(body) as [string, { value: string }];
    // The analyzed text field holds words, never a whole name or path.
    if (!path.endsWith('.keyword')) return false;
    const whole = new RegExp(`^(?:${value})$`, 's');
    return [field(doc, path.slice(0, -'.keyword'.length))].flat().some((v) => typeof v === 'string' && whole.test(v));
  }
  if (kind === 'bool') {
    const b = body as Record<string, unknown>;
    return list(b.filter).every((q) => matchesQuery(doc, q))
      && !list(b.must_not).some((q) => matchesQuery(doc, q))
      && (b.should === undefined || list(b.should).some((q) => matchesQuery(doc, q)));
  }
  throw new Error(`matchesQuery: unknown clause ${kind}`);
}
