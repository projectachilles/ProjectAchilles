import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CortexPosturePart } from '../../../types/cortex.js';

const mockEnsure = vi.fn(async () => undefined);
vi.mock('../index-management.js', async (importActual) => ({
  ...await importActual<typeof import('../index-management.js')>(),
  ensureCortexPostureIndex: () => mockEnsure(),
}));
let cert: { subjectCn: string; sha256: string | null } | null;
vi.mock('../../sophos/posture.service.js', () => ({ resolveActiveAchillesCert: () => cert }));

const { CortexApiError } = await import('../cortex-client.js');
const { CortexPostureService, legacyExceptionMentions } = await import('../posture.service.js');
const { CORTEX_POSTURE_MAPPING } = await import('../index-management.js');
const { cortexTenantKey } = await import('../normalize.js');

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const URL_A = 'https://api-example.xdr.us.paloaltonetworks.com';
const URL_B = 'https://api-example.xdr.eu.paloaltonetworks.com';
const TENANT = cortexTenantKey(URL_A);

type Raw = Record<string, unknown>;

// ── A small Elasticsearch: one index, term queries only ──
let store: Map<string, Raw>;
let failBulkOf: string | null;
let autoId: number;
const matches = (doc: Raw, clauses: Array<{ term: Raw }> = []) =>
  clauses.map((c) => Object.entries(c.term)[0]).map(([field, value]) => doc[field] === value);
const es = {
  bulk: async ({ operations }: { operations: Raw[] }) => {
    const items: unknown[] = [];
    for (let i = 0; i < operations.length; i += 2) {
      const { _index, _id } = operations[i].index as { _index: string; _id: string };
      expect(_index).toBe('achilles-cortex-posture');
      const doc = operations[i + 1];
      if (doc.doc_type === failBulkOf) {
        items.push({ index: { _id, status: 400, error: { reason: 'example refusal' } } });
        continue;
      }
      store.set(_id, doc);
      items.push({ index: { _id, status: 201 } });
    }
    return { errors: failBulkOf !== null && items.some((i) => (i as { index: { error?: unknown } }).index.error), items };
  },
  index: async ({ index, id, document }: { index: string; id?: string; document: Raw }) => {
    expect(index).toBe('achilles-cortex-posture');
    store.set(id ?? `auto-${autoId++}`, document);
  },
  deleteByQuery: async ({ index, query }: { index: string; query: { bool: { filter: Array<{ term: Raw }>; must_not?: Array<{ term: Raw }> } } }) => {
    expect(index).toBe('achilles-cortex-posture');
    for (const [id, doc] of store) {
      if (matches(doc, query.bool.filter).every(Boolean) && !matches(doc, query.bool.must_not).some(Boolean)) store.delete(id);
    }
  },
};
const stored = (docType: string, tenant = TENANT) => [...store.values()].filter((d) => d.doc_type === docType && d.tenant === tenant);

// ── A tenant: lists answered 100 a page ──
const ENDPOINT = {
  endpoint_id: 'e1', endpoint_name: 'win-host-01.example.local', endpoint_status: 'CONNECTED', os_type: 'AGENT_OS_WINDOWS',
  endpoint_version: '8.5.0', content_version: '1200-1', content_status: 'UP_TO_DATE', operational_status: 'PROTECTED',
  is_isolated: 'AGENT_UNISOLATED', last_seen: NOW - HOUR, assigned_prevention_policy: 'Example policy',
  users: ['someuser'], ip: ['192.0.2.1'], domain: 'EXAMPLEDOMAIN', alias: 'somealias',
};
const PROFILE = {
  id: 11, uuid: 'u-11', name: 'Example profile', type: 'AGENT_OS_WINDOWS', is_default: true, usage_count: 3,
  modification_time: NOW - 24 * HOUR, created_by: 'someone@example.com', modified_by_pretty: 'Some Person', modules: { a: 1 },
};
const RULE = {
  rule_id: 21, rule_name: 'Example rule', description: 'asked by someone@example.com', platform: 'windows', status: 'ENABLED', scope: 'GLOBAL',
  conditions: { path: 'C:\\F0\\*', hash: 'aa11', signer: 'Example Signer', sign_thumbprint: 'bb22', command: 'tool.exe run planted-command' },
  created_by: 'Some Person', user_email: 'someone@example.com',
};
const EXCEPTION = {
  id: 31, rule_name: 'Example exception', platform: 'AGENT_OS_WINDOWS', status: 'enabled', module_name: 'Example module', profile_ids: [],
  conditions: 'path = C:\\F0\\tool.exe AND cmd = run planted-command', user_email: 'someone@example.com',
};
let lists: Record<CortexPosturePart, unknown[]>;
let fail: Partial<Record<CortexPosturePart, Error>>;
/** Runs before each page; throw to fail it. */
let onPage: (part: CortexPosturePart, offset: number) => void;
function page(part: CortexPosturePart, offset: number) {
  onPage(part, offset);
  if (fail[part]) throw fail[part];
  return { items: lists[part].slice(offset, offset + 100) as Raw[], total: lists[part].length };
}
const client = {
  listEndpoints: async (o: number) => { const p = page('endpoints', o); return { endpoints: p.items, total: p.total }; },
  listPreventionProfiles: async () => { page('profiles', 0); return lists.profiles as Raw[]; },
  listDisabledPreventionRules: async (o: number) => { const p = page('prevention_rules', o); return { rules: p.items, total: p.total }; },
  listLegacyExceptions: async (o: number) => { const p = page('legacy_exceptions', o); return { exceptions: p.items, total: p.total }; },
};
const pass = (url = URL_A, stillWanted?: () => boolean) => new CortexPostureService(es as never, client, url).runPosturePass(stillWanted);
const http = (status: number, body = '') => new CortexApiError(`Cortex XDR failed: HTTP ${status}. ${body}`.trim(), status, body);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  mockEnsure.mockReset().mockResolvedValue(undefined);
  store = new Map();
  autoId = 0;
  failBulkOf = null;
  cert = { subjectCn: 'Example Signing', sha256: null };
  lists = { endpoints: [ENDPOINT], profiles: [PROFILE], prevention_rules: [RULE], legacy_exceptions: [EXCEPTION] };
  fail = {};
  onPage = () => {};
});
afterEach(() => { vi.useRealTimers(); warn.mockRestore(); });

describe('CortexPostureService.runPosturePass: what is stored', () => {
  it('stores every part, the counts and the score, each document with tenant and snapshot', async () => {
    const result = await pass();
    const ok = { state: 'ok', count: 1, at: iso(NOW) };
    expect(result).toMatchObject({
      parts: { endpoints: ok, profiles: ok, prevention_rules: ok, legacy_exceptions: ok },
      protectionScore: 100,
    });
    expect(result.error).toBeUndefined();
    const common = { tenant: TENANT, snapshot_id: iso(NOW), timestamp: iso(NOW) };
    expect(stored('endpoint')).toEqual([{
      ...common, doc_type: 'endpoint', endpoint_id: 'e1', hostname: 'WIN-HOST-01', os_type: 'windows', agent_version: '8.5.0',
      content_version: '1200-1', endpoint_status: 'connected', operational_status: 'protected', content_status: 'up_to_date',
      is_isolated: false, last_seen: iso(NOW - HOUR), prevention_policy: 'Example policy',
    }]);
    expect(stored('profile')).toEqual([{
      ...common, doc_type: 'profile', profile_id: '11', name: 'Example profile', platform: 'windows', is_default: true, usage_count: 3,
      modified_at: iso(NOW - 24 * HOUR),
    }]);
    expect(stored('prevention_rule')).toEqual([{
      ...common, doc_type: 'prevention_rule', rule_id: '21', name: 'Example rule', platform: 'windows', status: 'enabled', scope: 'global',
      path: ['C:\\F0\\*'], hash: ['aa11'], signer: ['Example Signer'], thumbprint: ['bb22'], has_command: true, unreadable_conditions: [],
    }]);
    expect(stored('legacy_exception')).toEqual([{
      ...common, doc_type: 'legacy_exception', exception_id: '31', name: 'Example exception', platform: 'windows', status: 'enabled',
      module_name: 'Example module', is_global: true, mentions: ['folder'], text_unreadable: false,
    }]);
    expect(stored('endpoint_health')).toEqual([{
      ...common, doc_type: 'endpoint_health',
      counts: {
        total: 1, connected: 1, disconnected: 0, lost: 0, partially_protected: 0, unprotected: 0, content_outdated: 0, isolated: 0,
      },
    }]);
    expect(stored('protection_score')).toMatchObject([{ ...common, protection: { score: 100, protected: 1, scored: 1, total: 1 } }]);
    expect(stored('posture_status')).toEqual([{ ...common, doc_type: 'posture_status', parts: result.parts }]);
  });

  it('every stored field has a mapping', async () => {
    await pass();
    const fields = new Set([...store.values()].flatMap((d) => Object.keys(d)));
    expect(Object.keys(CORTEX_POSTURE_MAPPING.mappings.properties).sort()).toEqual([...fields].sort());
  });

  it('no command text, no e-mail address and no person is stored', async () => {
    await pass();
    const all = JSON.stringify([...store.values()]);
    for (const text of ['planted-command', '@example.com', 'Some Person', 'someuser', '192.0.2.1', 'EXAMPLEDOMAIN', 'somealias']) {
      expect(all).not.toContain(text);
    }
  });

  it('a rule without a command says so', async () => {
    lists.prevention_rules = [{ ...RULE, conditions: { path: '/opt/f0', command: '' } }, { rule_id: 22 }];
    await pass();
    expect(stored('prevention_rule').map((d) => d.has_command)).toEqual([false, false]);
  });

  it('a condition sent as a list keeps every value; only an absent or empty one is null', async () => {
    lists.prevention_rules = [{ ...RULE, conditions: { path: ['C:\\F0\\*', '', '/opt/f0'], hash: [], signer: null, sign_thumbprint: ' ' } }];
    await pass();
    expect(stored('prevention_rule')).toMatchObject([{
      path: ['C:\\F0\\*', '/opt/f0'], hash: null, signer: null, thumbprint: null, unreadable_conditions: [],
    }]);
  });

  it('a condition of an unexpected type is named, not taken for absent', async () => {
    lists.prevention_rules = [
      { ...RULE, conditions: { path: ['/opt/f0', { value: 'x' }], hash: { sha256: 'aa11' }, signer: 'Example Signer', sign_thumbprint: true } },
      { ...RULE, rule_id: 22, conditions: 'path = /opt/f0' },
      { ...RULE, rule_id: 23, conditions: null },
    ];
    await pass();
    expect(stored('prevention_rule')).toMatchObject([
      { path: ['/opt/f0'], hash: null, signer: ['Example Signer'], thumbprint: null, unreadable_conditions: ['path', 'hash', 'thumbprint'] },
      { path: null, unreadable_conditions: ['conditions'] },
      { path: null, unreadable_conditions: [] },
    ]);
  });

  it('an exception limited to profiles is not global', async () => {
    lists.legacy_exceptions = [{ ...EXCEPTION, profile_ids: [11] }, { ...EXCEPTION, id: 32, profile_ids: undefined }];
    await pass();
    expect(stored('legacy_exception').map((d) => d.is_global)).toEqual([false, null]);
  });

  it('an exception whose text is not a text is marked, not taken for one without a mention', async () => {
    lists.legacy_exceptions = [{ ...EXCEPTION, conditions: { path: 'C:\\F0' } }, { ...EXCEPTION, id: 32, conditions: undefined }, { ...EXCEPTION, id: 33, conditions: '' }];
    await pass();
    expect(stored('legacy_exception').map((d) => [d.mentions, d.text_unreadable])).toEqual([[[], true], [[], true], [[], false]]);
  });

  it('a count is null when no endpoint reports the field', async () => {
    lists.endpoints = [{ endpoint_id: 'e1', endpoint_status: 'lost' }];
    await pass();
    expect(stored('endpoint_health')[0].counts).toEqual({
      total: 1, connected: 0, disconnected: 0, lost: 1, partially_protected: null, unprotected: null, content_outdated: null, isolated: null,
    });
  });

  it('uninstalled endpoints are left out', async () => {
    lists.endpoints = [ENDPOINT, { ...ENDPOINT, endpoint_id: 'e2', endpoint_status: 'UNINSTALLED' }];
    const result = await pass();
    expect(result.parts?.endpoints.count).toBe(1);
    expect(stored('endpoint').map((d) => d.endpoint_id)).toEqual(['e1']);
    expect(stored('endpoint_health')[0].counts).toMatchObject({ total: 1 });
    expect(stored('protection_score')[0].protection).toMatchObject({ total: 1 });
  });

});

describe('CortexPostureService.runPosturePass: parts that fail', () => {
  const later = () => vi.setSystemTime(NOW + 6 * HOUR);

  it('404 is not available, and the old documents of that part go', async () => {
    await pass();
    later();
    fail.profiles = http(404);
    const result = await pass();
    expect(result.parts?.profiles).toEqual({ state: 'not_available', count: null, at: iso(NOW + 6 * HOUR) });
    expect(stored('profile')).toEqual([]);
    expect(stored('prevention_rule')).toHaveLength(1);
  });

  it('403 keeps the last good documents', async () => {
    await pass();
    later();
    fail.prevention_rules = http(403);
    const result = await pass();
    expect(result.parts?.prevention_rules).toEqual({
      state: 'refused', count: null, at: iso(NOW + 6 * HOUR),
      error: 'Cortex XDR failed: HTTP 403. The tenant may also have this feature switched off.',
    });
    expect(stored('prevention_rule')).toMatchObject([{ snapshot_id: iso(NOW) }]);
    expect(stored('posture_status')).toMatchObject([{ parts: { prevention_rules: { state: 'refused' } } }]);
  });

  it('Cortex\'s reply body is logged, but not stored', async () => {
    fail.profiles = http(500, '{"err":"someone@example.com"} ');
    fail.prevention_rules = http(403, 'body text');
    const result = await pass();
    expect(result.parts?.profiles.error).toBe('Cortex XDR failed: HTTP 500.');
    expect(JSON.stringify([result, ...store.values()])).not.toMatch(/someone@example|body text/);
    expect(JSON.stringify(warn.mock.calls)).toMatch(/someone@example.*body text/);
  });

  it('one failing part leaves the others stored', async () => {
    fail.endpoints = new Error('network down');
    const result = await pass();
    expect(result.parts).toMatchObject({
      endpoints: { state: 'error', count: null, error: 'network down' },
      profiles: { state: 'ok' }, prevention_rules: { state: 'ok' }, legacy_exceptions: { state: 'ok' },
    });
    expect(['profile', 'prevention_rule', 'legacy_exception'].map((t) => stored(t).length)).toEqual([1, 1, 1]);
  });

  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...ENDPOINT, endpoint_id: `e${i}` }));

  it('reads every endpoint page', async () => {
    lists.endpoints = many(250);
    expect((await pass()).parts?.endpoints.count).toBe(250);
    expect(stored('endpoint')).toHaveLength(250);
  });

  it('a failed second endpoint page replaces nothing and stores no score', async () => {
    await pass();
    later();
    lists.endpoints = many(150);
    onPage = (part, offset) => { if (part === 'endpoints' && offset === 100) throw http(503); };
    const result = await pass();
    expect(result.parts?.endpoints.state).toBe('error');
    expect(result.protectionScore).toBeNull();
    expect(stored('endpoint')).toMatchObject([{ endpoint_id: 'e1', snapshot_id: iso(NOW) }]);
    expect(stored('endpoint_health')).toHaveLength(1);
    expect(stored('protection_score')).toHaveLength(1);
  });

  // The first item of the second page is the last of the first one: the list shifted, and e149 is not seen.
  const shifted = () => [...many(100), ...many(149).slice(99)];
  const PAGED = [
    ['endpoints', 'endpoint', 'endpoint_id'], ['prevention_rules', 'prevention_rule', 'rule_id'], ['legacy_exceptions', 'legacy_exception', 'id'],
  ] as const;
  /** The same items under each list's id field. */
  const as = (field: string, items: Raw[]) => items.map((e) => ({ ...e, [field]: e.endpoint_id }));

  it.each(PAGED)('%s: a repeat followed by a clean second read is ok', async (part, docType, field) => {
    lists[part] = as(field, shifted());
    let reads = 0;
    onPage = (p, offset) => { if (p === part && offset === 0 && ++reads === 2) lists[part] = as(field, many(150)); };
    expect((await pass()).parts?.[part]).toMatchObject({ state: 'ok', count: 150 });
    expect(reads).toBe(2);
    expect(stored(docType)).toHaveLength(150);
  });

  it.each(PAGED)('%s: two reads with repeats are an error and keep the documents', async (part, docType, field) => {
    await pass();
    const before = stored(docType);
    later();
    lists[part] = as(field, shifted());
    let reads = 0;
    onPage = (p, offset) => { if (p === part && offset === 0) reads++; };
    const result = await pass();
    expect(result.parts?.[part]).toMatchObject({ state: 'error', count: null, error: expect.stringContaining('shifted') });
    expect(reads).toBe(2);
    expect(stored(docType)).toEqual(before);
    if (part === 'endpoints') {
      expect(result.protectionScore).toBeNull();
      expect(stored('endpoint_health')).toHaveLength(1);
      expect(stored('protection_score')).toHaveLength(1);
    }
  });

  it('an empty page before the end, and more than 50,000 endpoints, are errors', async () => {
    const answering = (endpoints: Raw[], total: number) =>
      new CortexPostureService(es as never, { ...client, listEndpoints: async (o) => ({ endpoints: o === 0 ? endpoints : [], total }) }, URL_A).runPosturePass();
    expect((await answering([ENDPOINT], 5)).parts?.endpoints).toMatchObject({ state: 'error', error: expect.stringContaining('1 of 5') });
    expect((await answering([ENDPOINT], 50_001)).parts?.endpoints).toMatchObject({ state: 'error', error: expect.stringContaining('50000') });
    expect(stored('endpoint')).toEqual([]);
  });

  it('list items that are no object or have no id are skipped, and their number is logged', async () => {
    const junk = [null, 'text', 7, [], {}];
    lists = {
      endpoints: [...junk, ENDPOINT], profiles: [...junk, PROFILE], prevention_rules: [...junk, RULE], legacy_exceptions: [...junk, EXCEPTION],
    };
    expect(Object.values((await pass()).parts ?? {}).map((p) => [p.state, p.count])).toEqual(Array(4).fill(['ok', 1]));
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls[0][0]).toContain('5 of 6');
  });

  it('a list where no item has an id is an error, an empty list is not', async () => {
    lists.endpoints = [{ agent: 'e1' }, null];
    lists.profiles = [];
    const result = await pass();
    expect(result.parts?.endpoints).toMatchObject({ state: 'error', error: expect.stringContaining('endpoint_id') });
    expect(result.parts?.profiles).toMatchObject({ state: 'ok', count: 0 });
    expect(stored('endpoint_health')).toEqual([]);
  });

  it('when a write fails, the old documents stay', async () => {
    lists.profiles = [PROFILE, { ...PROFILE, id: 12 }];
    await pass();
    later();
    lists.profiles = [PROFILE];
    failBulkOf = 'profile';
    expect((await pass()).parts?.profiles).toMatchObject({ state: 'error', error: expect.stringContaining('example refusal') });
    expect(stored('profile')).toHaveLength(2);
  });

  it('an index that cannot be used is reported, and nothing is read', async () => {
    mockEnsure.mockRejectedValue(new Error('es unreachable'));
    const read = vi.fn();
    onPage = read;
    expect(await pass()).toMatchObject({ parts: null, protectionScore: null, error: 'es unreachable' });
    expect(read).not.toHaveBeenCalled();
  });

  it('without a client the pass reports it', async () => {
    const result = await new CortexPostureService(es as never, null, URL_A).runPosturePass();
    expect(result).toMatchObject({ parts: null, error: expect.stringContaining('not configured') });
  });
});

describe('CortexPostureService.runPosturePass: when it has to end', () => {
  const MIN = 60_000;
  const endpoints = (n: number) => Array.from({ length: n }, (_, i) => ({ ...ENDPOINT, endpoint_id: `e${i}` }));
  const read: string[] = [];
  const recording = (then: (part: CortexPosturePart, offset: number) => void) => {
    read.length = 0;
    onPage = (part, offset) => { read.push(`${part} ${offset}`); then(part, offset); };
  };
  const TOO_LONG = { state: 'error', count: null, error: expect.stringMatching(/longer than 5 minutes/) };

  it('after 5 minutes the part being read and the ones not read are errors, and nothing is replaced', async () => {
    await pass();
    const before = [...store].filter(([, d]) => d.doc_type !== 'posture_status');
    vi.setSystemTime(NOW + 6 * HOUR);
    lists.endpoints = endpoints(350);
    recording(() => vi.setSystemTime(Date.now() + 2 * MIN));
    const result = await pass();
    expect(read).toEqual(['endpoints 0', 'endpoints 100', 'endpoints 200']);
    expect(result.parts).toMatchObject({ endpoints: TOO_LONG, profiles: TOO_LONG, prevention_rules: TOO_LONG, legacy_exceptions: TOO_LONG });
    expect(result.error).toBeUndefined();
    expect([...store].filter(([, d]) => d.doc_type !== 'posture_status')).toEqual(before);
    expect(stored('posture_status')).toMatchObject([{ parts: result.parts }]);
  });

  it('what other parts stored before the time was over stays', async () => {
    lists.prevention_rules = Array.from({ length: 150 }, (_, i) => ({ ...RULE, rule_id: i + 1 }));
    recording((part) => { if (part === 'prevention_rules') vi.setSystemTime(Date.now() + 6 * MIN); });
    const result = await pass();
    expect(read).toEqual(['endpoints 0', 'profiles 0', 'prevention_rules 0']);
    expect(result.parts).toMatchObject({ endpoints: { state: 'ok' }, profiles: { state: 'ok' }, prevention_rules: TOO_LONG, legacy_exceptions: TOO_LONG });
    expect(['endpoint', 'profile', 'prevention_rule', 'legacy_exception'].map((t) => stored(t).length)).toEqual([1, 1, 0, 0]);
  });

  it.each<[string, CortexPosturePart, number, string[]]>([
    ['between two pages', 'endpoints', 0, []],
    ['on the last page of a part', 'endpoints', 100, []],
    ['in a later part', 'profiles', 0, ['endpoint', 'endpoint_health', 'protection_score']],
    ['in the last part', 'legacy_exceptions', 0, ['endpoint', 'endpoint_health', 'protection_score', 'profile', 'prevention_rule']],
  ])('no longer wanted %s: it reads and stores nothing more, its status included', async (_name, at, offset, kept) => {
    lists.endpoints = endpoints(150);
    let wanted = true;
    recording((part, o) => { if (part === at && o === offset) wanted = false; });
    const result = await pass(URL_A, () => wanted);
    expect(read.at(-1)).toBe(`${at} ${offset}`);
    expect(result).toMatchObject({ parts: null, error: expect.stringMatching(/tenant.*reset/) });
    expect(new Set([...store.values()].map((d) => d.doc_type))).toEqual(new Set(kept));
  });

  it('no longer wanted: a 404 deletes nothing', async () => {
    await pass();
    const before = [...store];
    let wanted = true;
    recording(() => { wanted = false; });
    fail.endpoints = http(404);
    await pass(URL_A, () => wanted);
    expect(read).toEqual(['endpoints 0']);
    expect([...store]).toEqual(before);
  });
});

describe('CortexPostureService.runPosturePass: snapshots and tenants', () => {
  it('the next pass replaces the documents and adds to the time series', async () => {
    lists.endpoints = [ENDPOINT, { ...ENDPOINT, endpoint_id: 'gone' }];
    await pass();
    vi.setSystemTime(NOW + 6 * HOUR);
    lists.endpoints = [ENDPOINT];
    await pass();
    expect(stored('endpoint')).toMatchObject([{ endpoint_id: 'e1', snapshot_id: iso(NOW + 6 * HOUR) }]);
    expect(stored('protection_score')).toHaveLength(2);
    expect(stored('endpoint_health')).toHaveLength(2);
    expect(stored('posture_status')).toHaveLength(1);
  });

  it('replacing a snapshot touches only this tenant', async () => {
    await pass(URL_B);
    const other = () => [...store.values()].filter((d) => d.tenant === cortexTenantKey(URL_B));
    const before = other();
    expect(before).toHaveLength(7);
    vi.setSystemTime(NOW + 6 * HOUR);
    fail.profiles = http(404);
    await pass(URL_A);
    expect(other()).toEqual(before);
    expect(stored('endpoint')).toHaveLength(1);
  });
});

describe('legacyExceptionMentions', () => {
  it.each([
    ['C:\\F0', ['folder']],
    ['path = "c:\\f0\\tool.exe"', ['folder']],
    ['/opt/f0/tasks/x', ['folder']],
    ['/tmp/F0, other', ['folder']],
    ['/private/tmp/F0/x', ['folder']],
    ['C:\\F0*', ['folder']],
    ['c:\\f0x\\tool.exe', []],
    ['c:\\f0-old', []],
    ['/opt/f0.bak/x', []],
    ['/srv/opt/f0', []],
    ['C:\\Program Files\\Achilles-Agent.exe', ['agent']],
    ['signer = EXAMPLE SIGNING', ['certificate']],
    ['C:\\F0\\achilles-agent.exe signed by Example Signing', ['agent', 'folder', 'certificate']],
    ['C:\\Program Files\\tool.exe', []],
    [undefined, []],
    [{ path: 'C:\\F0' }, []],
  ])('%j', (conditions, expected) => {
    expect(legacyExceptionMentions(conditions, 'Example Signing')).toEqual(expected);
  });

  it('without an active certificate, none is mentioned', () => {
    expect(legacyExceptionMentions('signer = Example Signing', null)).toEqual([]);
    expect(legacyExceptionMentions('signer = Example Signing', ' ')).toEqual([]);
  });
});
