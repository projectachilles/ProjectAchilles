import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Client } from '@elastic/elasticsearch';

// What the Analytics tab reads back from the posture index: status, health,
// score, profiles, findings, and the host list for technique coverage.

vi.mock('../index-management.js', async (importActual) => ({
  ...await importActual<typeof import('../index-management.js')>(),
  ensureCortexPostureIndex: async () => undefined,
}));
const URL_A = 'https://api-example.xdr.us.paloaltonetworks.com';
const URL_B = 'https://api-example.xdr.eu.paloaltonetworks.com';
vi.mock('../../integrations/settings.js', () => ({
  IntegrationsSettingsService: class { getCortexCredentials = () => ({ api_url: URL_A }); },
}));

const { CortexPostureService } = await import('../posture.service.js');
const { cortexTenantKey } = await import('../normalize.js');
const { resolveVendorHostScope } = await import('../../edr/vendor-host-scope.js');

type Raw = Record<string, unknown>;
type Clause = { term?: Raw; range?: Record<string, { gte?: string; lte?: string }> };
interface SearchRequest {
  index: string;
  size: number;
  query: { bool: { filter: Clause[]; must_not?: unknown[] } };
  sort?: Array<Record<string, 'asc' | 'desc'>>;
  search_after?: string[];
}

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const POSTURE = 'achilles-cortex-posture';
const RESULTS = 'achilles-results-*';
const TEST = '0a1b2c3d-0000-4000-8000-000000000001';
const TEST_2 = '0a1b2c3d-0000-4000-8000-000000000002';
const CERT = { subjectCn: 'Example Signing', sha256: 'AB'.repeat(32) };
const META = { tenant: cortexTenantKey(URL_A), snapshot_id: ago(0), timestamp: ago(0) };
const OTHER_TENANT = { ...META, tenant: cortexTenantKey(URL_B) };

const notFound = Object.assign(new Error('index_not_found_exception'), { meta: { statusCode: 404 } });

// ── A small Elasticsearch: the posture index is queried, results are handed out as given ──
let docs: Raw[];
let results: Raw[];
let missing: boolean;
const matches = (doc: Raw, clause: Clause): boolean => {
  if (clause.term) return Object.entries(clause.term).every(([field, value]) => doc[field] === value);
  const [field, { gte }] = Object.entries(clause.range ?? {})[0];
  const days = /^now-(\d+)d$/.exec(gte ?? '');
  if (!days) throw new Error(`unexpected range ${gte}`);
  return String(doc[field]) >= ago(Number(days[1]));
};
const search = vi.fn(async (req: SearchRequest) => {
  if (missing) throw notFound;
  if (req.size > 10_000) throw new Error('Result window is too large');
  if (req.index === RESULTS) return { hits: { hits: results.map((_source) => ({ _source })) } };
  if (req.index !== POSTURE) return { hits: { hits: [] }, aggregations: { hosts: { buckets: [{ key: 'WIN-HOST-09' }] } } };
  const [field, order] = Object.entries(req.sort?.[0] ?? { timestamp: 'asc' })[0];
  const sign = order === 'desc' ? -1 : 1;
  const found = docs
    .filter((d) => req.query.bool.filter.every((c) => matches(d, c)))
    .sort((a, b) => (String(a[field]) < String(b[field]) ? -sign : sign))
    .filter((d) => !req.search_after || String(d[field]) > req.search_after[0]);
  return { hits: { hits: found.slice(0, req.size).map((_source) => ({ _source, sort: [String(_source[field])] })) } };
});
const es = {
  search,
  bulk: async ({ operations }: { operations: Raw[] }) => {
    docs.push(...operations.filter((_, i) => i % 2 === 1));
    return { errors: false, items: [] };
  },
  index: async ({ document }: { document: Raw }) => { docs.push(document); },
  deleteByQuery: async () => undefined,
} as unknown as Client;
const service = () => new CortexPostureService(es, null, URL_A);

const rule = (fields: Raw = {}) => ({
  ...META, doc_type: 'prevention_rule', rule_id: 'r1', name: 'Example rule', platform: 'windows', status: 'enabled', scope: 'global',
  path: null, hash: null, signer: null, thumbprint: null, has_command: false, unreadable_conditions: [], ...fields,
});
const exception = (fields: Raw = {}) => ({
  ...META, doc_type: 'legacy_exception', exception_id: 'x1', name: 'Example exception', platform: 'windows', status: 'enabled',
  module_name: null, is_global: true, mentions: [], ...fields,
});
const endpoint = (hostname: string | null, fields: Raw = {}) => ({
  ...META, doc_type: 'endpoint', endpoint_id: `e-${hostname}`, hostname, os_type: 'windows', ...fields,
});
const status = (state: string, fields: Raw = {}) => ({
  ...META, doc_type: 'posture_status', parts: { endpoints: { state, count: null, at: ago(0) } }, ...fields,
});
const PARTS = ['endpoints', 'profiles', 'prevention_rules', 'legacy_exceptions'];
/** A status in which every part is `ok`, but for the ones given. */
const allRead = (but: Record<string, Raw> = {}) => status('ok', {
  parts: Object.fromEntries(PARTS.map((p) => [p, but[p] ?? { state: 'ok', count: 1, at: ago(0) }])),
});
const NOT_READ = [
  expect.stringMatching(/^Prevention rules: not read yet/),
  expect.stringMatching(/^Legacy exceptions: not read yet/),
  expect.stringMatching(/^Endpoints: not read yet/),
];
const result = (hostname: string, uuid = TEST, at = ago(1)) => ({
  routing: { hostname, event_time: at }, f0rtika: { test_uuid: uuid },
});
const report = (cert: typeof CERT | null = CERT) => service().getExclusionGaps(RESULTS, null, cert);
const critical = async (...rules: Raw[]) => { docs = rules; return (await report()).critical; };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  search.mockClear();
  docs = [];
  results = [];
  missing = false;
});
afterEach(() => vi.useRealTimers());

describe('status, health, score and profiles', () => {
  const health = (days: number, total: number) => ({ ...META, doc_type: 'endpoint_health', timestamp: ago(days), counts: { total } });
  const score = (days: number, value: number | null) => ({
    ...META, doc_type: 'protection_score', timestamp: ago(days), protection: { score: value, protected: 1, scored: 2, total: 2, checks: [] },
  });

  it.each([['the index is missing', true], ['nothing is stored', false]])('everything is empty when %s', async (_name, isMissing) => {
    missing = isMissing;
    expect(await service().getStatus()).toEqual({ timestamp: null, parts: null });
    expect(await service().getEndpointHealth()).toEqual({ latest: null, trend: [] });
    expect(await service().getProtectionScore()).toEqual({ latest: null, trend: [] });
    expect(await service().getProfiles()).toEqual({ state: 'not_read', items: [] });
    expect(await report()).toEqual({ critical: [], gaps: [], notes: NOT_READ });
  });

  it('the status is the stored one, without the stored tenant', async () => {
    docs = [status('refused')];
    expect(await service().getStatus()).toEqual({ timestamp: ago(0), parts: { endpoints: { state: 'refused', count: null, at: ago(0) } } });
  });

  it('health and score: the newest, and the trend oldest first within the days asked for', async () => {
    docs = [status('ok'), health(40, 1), health(1, 3), health(2, 2), score(40, 10), score(1, 50), score(2, null)];
    expect(await service().getEndpointHealth(30)).toEqual({
      latest: { timestamp: ago(1), counts: { total: 3 } },
      trend: [{ timestamp: ago(2), counts: { total: 2 } }, { timestamp: ago(1), counts: { total: 3 } }],
    });
    expect(await service().getProtectionScore(30)).toEqual({
      latest: { timestamp: ago(1), score: 50, protected: 1, scored: 2, total: 2, checks: [] },
      trend: [{ timestamp: ago(2), score: null }, { timestamp: ago(1), score: 50 }],
    });
  });

  it('a tenant without the endpoint list has no current health or score, only the trend', async () => {
    docs = [status('not_available'), health(1, 3), score(1, 50)];
    expect(await service().getEndpointHealth()).toEqual({ latest: null, trend: [{ timestamp: ago(1), counts: { total: 3 } }] });
    expect(await service().getProtectionScore()).toEqual({ latest: null, trend: [{ timestamp: ago(1), score: 50 }] });
  });

  it.each(['refused', 'error'])('%s: the last one read stays, however old', async (state) => {
    docs = [status(state), health(40, 3), score(40, 50)];
    expect(await service().getEndpointHealth(30)).toEqual({ latest: { timestamp: ago(40), counts: { total: 3 } }, trend: [] });
    expect((await service().getProtectionScore(30)).latest).toMatchObject({ timestamp: ago(40), score: 50 });
  });

  it('profiles, by platform and name', async () => {
    const profile = (profile_id: string, platform: string, name: string) => ({
      ...META, doc_type: 'profile', profile_id, name, platform, is_default: false, usage_count: 1, modified_at: ago(3),
    });
    docs = [profile('1', 'windows', 'b'), profile('2', 'windows', 'a'), profile('3', 'linux', 'c')];
    const { items } = await service().getProfiles();
    expect(items.map((p) => p.profile_id)).toEqual(['3', '2', '1']);
    expect(items[0]).toEqual({ profile_id: '3', name: 'c', platform: 'linux', is_default: false, usage_count: 1, modified_at: ago(3) });
  });

  it.each([
    ['ok', {}],
    ['not_available', {}],
    ['refused', { error: 'HTTP 403' }],
    ['error', { error: 'HTTP 500' }],
  ])('profiles say how their last read went: %s', async (state, reason) => {
    docs = [allRead({ profiles: { state, count: null, at: ago(0), ...reason } })];
    expect(await service().getProfiles()).toEqual({ state, ...reason, items: [] });
  });

  it('documents of another tenant are not read', async () => {
    docs = [
      status('ok', OTHER_TENANT), { ...health(1, 3), ...OTHER_TENANT }, { ...score(1, 50), ...OTHER_TENANT },
      { ...OTHER_TENANT, doc_type: 'profile', profile_id: '1' }, rule({ ...OTHER_TENANT, path: ['C:\\F0\\*'] }),
      exception({ ...OTHER_TENANT, mentions: ['folder'] }), endpoint('WIN-HOST-01', OTHER_TENANT),
    ];
    results = [result('WIN-HOST-01')];
    expect(await service().getStatus()).toEqual({ timestamp: null, parts: null });
    expect(await service().getEndpointHealth()).toEqual({ latest: null, trend: [] });
    expect(await service().getProtectionScore()).toEqual({ latest: null, trend: [] });
    expect(await service().getProfiles()).toEqual({ state: 'not_read', items: [] });
    expect(await report()).toEqual({ critical: [], gaps: [], notes: NOT_READ });
    // Nor its hosts, for a rule of ours.
    docs.push(rule({ path: ['C:\\F0\\*'] }));
    expect((await report()).gaps).toEqual([]);
  });
});

describe('findings', () => {
  it('a rule for C:\\F0\\* is critical', async () => {
    expect(await critical(rule({ path: ['C:\\F0\\*'] }))).toEqual([{
      kind: 'folder_exclusion', source: 'prevention_rule', name: 'Example rule', value: 'C:\\F0\\*', scope: 'global', narrowed_by: [],
      detail: expect.stringContaining('Achilles working folder'),
    }]);
  });

  it.each([
    ['C:\\F0'], ['c:\\f0\\'], ['C:\\F0\\tasks\\*'], ['*\\F0\\*.exe'], ['*'], ['C:\\'], ['C:'], ['c:/'], ['C:\\*'],
    ['%SystemDrive%\\'], ['%SystemDrive%\\F0\\*'],
  ])('so is one for %s', async (path) => {
    expect((await critical(rule({ path: [path] }))).map((c) => c.kind)).toEqual(['folder_exclusion']);
  });

  it.each([['C:\\F0x\\*'], ['C:\\Program Files\\Example\\*'], ['D:\\F0\\*'], ['D:\\'], ['/'], [`C:\\F0\\${TEST}.exe`]])('a rule for %s is not', async (path) => {
    expect(await critical(rule({ path: [path] }))).toEqual([]);
  });

  // A regular expression with these wildcards needs from seconds to longer than anyone waits.
  it.each([['adjacent', `${'*'.repeat(40)}|`], ['separated', `${'*?'.repeat(10)}|`]])(
    'many %s wildcards that match nothing are answered at once', async (_name, path) => {
      docs = [rule({ path: [path], platform: null }), endpoint('WIN-HOST-01')];
      results = [result('WIN-HOST-01')];
      const start = performance.now();
      expect(await report()).toMatchObject({ critical: [], gaps: [] });
      expect(performance.now() - start).toBeLessThan(2_000);
    });

  it.each([['********F0**\\********'], ['C:\\F?\\*'], ['*?:\\*?0\\*'], ['*\\tasks\\*\\*.exe']])('a rule for %s still covers the folder', async (path) => {
    expect((await critical(rule({ path: [path] }))).map((c) => c.kind)).toEqual(['folder_exclusion']);
  });

  it('one matching value of several is enough, and only that one is shown', async () => {
    const [found] = await critical(rule({ path: ['C:\\Users\\someuser\\*', 'C:\\F0\\*'] }));
    expect(found.value).toBe('C:\\F0\\*');
  });

  it.each([['/tmp/F0/*', 'linux'], ['/tmp/F0', 'linux'], ['/opt/f0/*', 'linux'], ['/opt/f0/', 'macos'], ['/private/tmp/F0/*', 'macos'],
    ['/', 'linux'], ['/', 'macos'], ['/', null], ['/*', 'linux'], ['/TMP/f0/*', 'macos'], ['/Opt/F0', 'macos']])(
    '%s on %s is critical', async (path, platform) => {
      expect((await critical(rule({ path: [path], platform }))).map((c) => c.kind)).toEqual(['folder_exclusion']);
    });

  it.each(['/tmp/f0/*', '/OPT/f0'])('on linux, %s is another folder', async (path) => {
    expect(await critical(rule({ path: [path], platform: 'linux' }))).toEqual([]);
  });

  it('a platform we have no tests for gives no finding; one we don\'t recognize counts for every platform', async () => {
    const fields = { path: ['*', 'achilles-agent'], signer: ['Example Signing'] };
    for (const platform of ['android', 'ios']) {
      expect(await critical(rule({ ...fields, platform }), exception({ mentions: ['folder'], platform })), platform).toEqual([]);
    }
    expect(await critical(rule({ path: ['/opt/f0/*'], platform: 'something_new' }), rule({ rule_id: 'r2', path: ['C:\\F0\\*'], platform: 'something_new' }))).toHaveLength(2);
  });

  it('a rule counts for its own platform, or for every one when it names none', async () => {
    expect(await critical(rule({ path: ['/opt/f0/*'], platform: 'windows' }))).toEqual([]);
    expect(await critical(rule({ path: ['/opt/f0/*'], platform: null }))).toHaveLength(1);
    expect(await critical(rule({ path: ['C:\\F0\\*'], platform: null }))).toHaveLength(1);
  });

  it('a disabled rule or exception is ignored; one of an unknown status counts', async () => {
    const path = ['C:\\F0\\*'];
    expect(await critical(rule({ path, status: 'disabled' }), exception({ mentions: ['folder'], status: 'disabled' }))).toEqual([]);
    expect(await critical(rule({ path, status: 'something_new' }), rule({ rule_id: 'r2', path, status: null }))).toHaveLength(2);
  });

  it('a rule that names the agent is critical, without the user its path names', async () => {
    const [found, ...rest] = await critical(rule({ path: ['C:\\Users\\someuser\\achilles-agent.exe'] }));
    expect(found).toMatchObject({ kind: 'agent_exclusion', narrowed_by: [], value: 'C:\\Users\\…\\achilles-agent.exe' });
    expect(rest).toEqual([]);
  });

  it.each([
    ['*achilles-agent.exe', 'windows'], ['*achilles-agent*', 'windows'], ['C:\\F0\\achilles-*', 'windows'], ['C:\\F0\\achilles*.exe', 'windows'],
    ['*achilles-agent*', 'linux'], ['/opt/f0/achilles-*', 'linux'], ['/opt/f0/achilles-*', 'macos'], ['achilles-agent.exe', null],
  ])('%s on %s covers the agent', async (path, platform) => {
    expect((await critical(rule({ path: [path], platform }))).map((c) => [c.kind, c.value])).toEqual([['agent_exclusion', path]]);
  });

  it('a rule for the folder is not reported for the agent in it as well', async () => {
    expect((await critical(rule({ path: ['C:\\F0\\*', 'C:\\F0\\achilles-*'] }))).map((c) => c.kind)).toEqual(['folder_exclusion']);
  });

  it.each([
    ['C:\\Users\\*someuser*\\achilles-agent.exe', 'C:\\Users\\…\\achilles-agent.exe'],
    ['C:\\Users\\a*someuser\\achilles-agent.exe', 'C:\\Users\\…\\achilles-agent.exe'],
    ['C:/Users/someuser/achilles-agent.exe', 'C:/Users/…/achilles-agent.exe'],
    ['C:\\Documents and Settings\\someuser\\achilles-agent.exe', 'C:\\Documents and Settings\\…\\achilles-agent.exe'],
    ['*\\users\\someuser\\achilles-agent.exe', '*\\users\\…\\achilles-agent.exe'],
    ['*Users\\someuser\\achilles-agent.exe', '*Users\\…\\achilles-agent.exe'],
    ['/home/some?user/achilles-agent', '/home/…/achilles-agent'],
    ['/Users/someuser/achilles-agent', '/Users/…/achilles-agent'],
  ])('%s is shown without the user', async (path, shown) => {
    const found = await critical(rule({ path: [path], platform: null }));
    expect(found.map((c) => c.value)).toEqual([shown]);
    expect(JSON.stringify(found)).not.toContain('someuser');
  });

  it('our certificate as signer is critical, by name or by SHA-256 thumbprint', async () => {
    const found = await critical(
      rule({ signer: ['Another Signer', 'example signing'] }),
      rule({ rule_id: 'r2', thumbprint: ['ab'.repeat(32)] }),
      rule({ rule_id: 'r3', signer: ['Another Signer'], thumbprint: ['cd'.repeat(32)] }),
    );
    expect(found.map((c) => [c.kind, c.value, c.narrowed_by])).toEqual([
      ['certificate_trust', 'Example Signing', []],
      ['certificate_trust', 'ab'.repeat(32), []],
    ]);
  });

  it('a rule that also needs a hash says narrowed_by hash', async () => {
    const [found] = await critical(rule({ path: ['C:\\F0\\*'], hash: ['aa11'] }));
    expect(found.narrowed_by).toEqual(['hash']);
    expect(found.detail).toContain('hash');
  });

  it.each([
    ['a command', { path: ['C:\\F0\\*'], has_command: true }, [['folder_exclusion', ['command']]]],
    ['a condition that can\'t be read', { path: ['C:\\F0\\*'], unreadable_conditions: ['path', 'signer'] }, [['folder_exclusion', ['path', 'signer']]]],
    ['another signer', { path: ['C:\\F0\\*'], signer: ['Another Signer'] }, [['folder_exclusion', ['signer']]]],
    ['our own signer', { path: ['C:\\F0\\*'], signer: ['Example Signing'] }, [['certificate_trust', []], ['folder_exclusion', []]]],
    ['another path', { path: ['C:\\Example\\*'], signer: ['Example Signing'] }, [['certificate_trust', ['path']]]],
    ['only the agent\'s path', { path: ['C:\\F0\\achilles-agent.exe'], signer: ['Example Signing'] }, [['certificate_trust', ['path']], ['agent_exclusion', []]]],
  ])('a rule with %s', async (_name, fields, expected) => {
    expect((await critical(rule(fields))).map((c) => [c.kind, c.narrowed_by])).toEqual(expected);
  });

  it.each(['linux', 'macos'])('our certificate in a rule for %s is no finding, and narrows its path', async (platform) => {
    const certificates = [{ signer: ['Example Signing'] }, { thumbprint: ['ab'.repeat(32)] }];
    expect(await critical(...certificates.map((c, i) => rule({ rule_id: `r${i}`, ...c, platform })))).toEqual([]);
    const found = await critical(...certificates.map((c, i) => rule({ rule_id: `r${i}`, ...c, platform, path: ['/opt/f0/*'] })));
    expect(found.map((c) => [c.kind, c.narrowed_by])).toEqual([['folder_exclusion', ['signer']], ['folder_exclusion', ['thumbprint']]]);
    docs = [allRead(), rule({ thumbprint: ['ab'.repeat(20)], platform })];
    expect((await report()).notes).toEqual([]);
  });

  it('our signer with a Windows folder is narrowed by neither', async () => {
    const found = await critical(rule({ path: ['C:\\'], signer: ['Example Signing'], platform: null }));
    expect(found.map((c) => [c.kind, c.narrowed_by])).toEqual([['certificate_trust', []], ['folder_exclusion', []]]);
  });

  it.each(['/', '/*'])('our signer with the path %s: signed tests are not there, and the tests there are not signed', async (path) => {
    docs = [allRead(), rule({ path: [path], signer: ['Example Signing'], platform: null }), endpoint('LIN-HOST-01', { os_type: 'linux' }), endpoint('WIN-HOST-01')];
    results = [result('LIN-HOST-01'), result('WIN-HOST-01')];
    const { critical: found, gaps } = await report();
    expect(found.map((c) => [c.kind, c.narrowed_by])).toEqual([['certificate_trust', ['path']], ['folder_exclusion', ['signer']]]);
    expect(gaps).toEqual([]);
  });

  it('a rule with a path for each system is judged on each, and names only the paths that count', async () => {
    const found = await critical(rule({ path: ['C:\\F0\\*', '/tmp/F0/*'], signer: ['Example Signing'], platform: null }));
    expect(found.map((c) => [c.kind, c.value, c.narrowed_by])).toEqual([['certificate_trust', 'Example Signing', []], ['folder_exclusion', 'C:\\F0\\*', []]]);
    const open = await critical(rule({ path: ['C:\\F0\\*', '/tmp/F0/*'], platform: null }));
    expect(open.map((c) => [c.kind, c.value, c.narrowed_by])).toEqual([['folder_exclusion', 'C:\\F0\\*, /tmp/F0/*', []]]);
  });

  it('our signer does not vouch for an agent path of another system', async () => {
    const found = await critical(rule({ path: ['/srv/tools/achilles-agent'], signer: ['Example Signing'], platform: null }));
    expect(found.filter((c) => c.kind === 'agent_exclusion').map((c) => c.narrowed_by)).toEqual([['signer']]);
  });

  it('a SHA-1 thumbprint gives a note, not a finding', async () => {
    docs = [allRead(), rule({ thumbprint: ['ab'.repeat(20)] })];
    expect(await report()).toEqual({ critical: [], gaps: [], notes: ['cert_thumbprint_unchecked'] });
    docs = [allRead(), rule({ thumbprint: ['ab'.repeat(20)], status: 'disabled' })];
    expect((await report()).notes).toEqual([]);
  });

  it('without an active certificate, signers are not checked, and a note says so', async () => {
    docs = [allRead(), rule({ signer: ['Example Signing'] }), rule({ rule_id: 'r2', path: ['C:\\F0\\*'] })];
    const { critical: found, notes } = await report(null);
    expect(notes).toEqual(['cert_unavailable']);
    expect(found.map((c) => c.kind)).toEqual(['folder_exclusion']);
  });

  it('a legacy exception reports what it mentions, as a mention', async () => {
    const found = await critical(exception({ mentions: ['agent', 'folder', 'certificate'] }), exception({ exception_id: 'x2', is_global: false }));
    expect(found.map((c) => c.kind)).toEqual(['agent_exclusion', 'folder_exclusion', 'certificate_trust']);
    for (const c of found) {
      expect(c).toMatchObject({ source: 'legacy_exception', name: 'Example exception', value: null, scope: 'global', narrowed_by: [] });
      expect(c.detail).toMatch(/mentions .* in its text/);
    }
  });
});

describe('notes on what was not read', () => {
  const PART_NAMES = [['prevention_rules', 'Prevention rules'], ['legacy_exceptions', 'Legacy exceptions'], ['endpoints', 'Endpoints']];
  it.each(PART_NAMES)('%s: each state has words of its own', async (part, name) => {
    const words = { not_available: 'not available', refused: 'refused', error: 'failed' };
    for (const [state, word] of Object.entries(words)) {
      docs = [allRead({ [part]: { state, count: null, at: ago(0) } })];
      const { notes } = await report();
      expect(notes).toHaveLength(1);
      expect(notes[0].startsWith(`${name}: `)).toBe(true);
      for (const w of [...Object.values(words), 'not read yet']) expect(notes[0].includes(w), `${state}: ${w}`).toBe(w === word);
    }
  });

  it('nothing is noted when all three were read; profiles don\'t matter here', async () => {
    docs = [allRead({ profiles: { state: 'refused', count: null, at: ago(0) } })];
    expect((await report()).notes).toEqual([]);
  });

  it.each([['path'], ['signer'], ['conditions']])('an active rule whose %s can\'t be read and that gave no finding is named', async (field) => {
    const unreadable = { unreadable_conditions: [field] };
    docs = [allRead(), rule(unreadable), rule({ rule_id: 'r2', name: 'Switched off', status: 'disabled', ...unreadable })];
    const { critical: found, notes } = await report();
    expect(found).toEqual([]);
    expect(notes).toEqual([expect.stringMatching(/^Prevention rules: Achilles can't read every condition of 1 rule \(Example rule\)/)]);
  });

  it('a rule that gave a finding needs no such note: the finding names the condition', async () => {
    docs = [allRead(), rule({ path: ['C:\\F0\\*'], unreadable_conditions: ['signer'] })];
    const { critical: found, notes } = await report();
    expect(found).toHaveLength(1);
    expect(notes).toEqual([]);
  });

  it.each([
    ['not named: a path read completely that covers neither our folders nor the agent', { path: ['C:\\Example\\*'], unreadable_conditions: ['signer'] }, 0],
    ['named: such a path of which a part could not be read', { path: ['C:\\Example\\*'], unreadable_conditions: ['path'] }, 1],
    ['named: another signer beside a hash that can\'t be read', { signer: ['Another Signer'], unreadable_conditions: ['hash'] }, 1],
  ])('%s', async (_name, fields, notes) => {
    docs = [allRead(), rule(fields)];
    expect((await report()).notes).toHaveLength(notes);
  });

  it('many such rules are counted, and only the first three named', async () => {
    docs = [allRead(), ...['a', 'b', 'c', 'd', 'e'].map((id) => rule({ rule_id: id, name: id, unreadable_conditions: ['path'] }))];
    expect((await report()).notes).toEqual([expect.stringContaining('5 rules (a, b, c and 2 more)')]);
  });

  it('an active exception whose text can\'t be read is named, also without any rule; one stored before the flag is not', async () => {
    docs = [
      allRead(), exception({ text_unreadable: true }), exception({ exception_id: 'x2', name: 'Read', text_unreadable: false }),
      exception({ exception_id: 'x3', name: 'Stored before' }), exception({ exception_id: 'x4', name: 'Off', status: 'disabled', text_unreadable: true }),
    ];
    expect((await report()).notes).toEqual([expect.stringMatching(/^Legacy exceptions: Achilles can't read the text of 1 exception \(Example exception\)/)]);
  });
});

describe('missed tests under a rule', () => {
  const gapsOf = async (...given: Raw[]) => { docs = given; return (await report()).gaps; };

  it('lists the newest missed run per test and host, on hosts Cortex covers', async () => {
    results = [
      result('win-host-01.example.local', TEST, ago(1)), result('WIN-HOST-01', TEST, ago(2)), result('WIN-HOST-01', TEST_2, ago(3)),
      result('WIN-HOST-02'),
    ];
    expect(await gapsOf(rule({ path: ['C:\\F0\\*'] }), endpoint('WIN-HOST-01'))).toEqual([
      { testUuid: TEST, hostname: 'WIN-HOST-01', path: `c:\\f0\\tasks\\task-0\\${TEST}.exe`, rule: 'Example rule', lastRunAt: ago(1) },
      { testUuid: TEST_2, hostname: 'WIN-HOST-01', path: `c:\\f0\\tasks\\task-0\\${TEST_2}.exe`, rule: 'Example rule', lastRunAt: ago(3) },
    ]);
  });

  it('asks for unprotected attack simulations in the window without a Cortex detection', async () => {
    docs = [rule({ path: ['C:\\F0\\*'] }), endpoint('WIN-HOST-01')];
    await service().getExclusionGaps(RESULTS, { from: ago(7), to: ago(0) }, CERT);
    const req = search.mock.calls.map((c) => c[0]).find((r) => r.index === RESULTS);
    expect(req?.size).toBe(2000);
    expect(req?.query.bool.filter).toEqual([
      { term: { 'event.ERROR': 101 } }, { range: { 'routing.event_time': expect.objectContaining({ gte: ago(7) }) } },
    ]);
    expect(req?.query.bool.must_not).toEqual(expect.arrayContaining([
      { term: { 'f0rtika.cortex_detected': true } }, { term: { 'f0rtika.category': 'cyber-hygiene' } },
    ]));
  });

  it('reads only the results of the organization asked for', async () => {
    docs = [rule({ path: ['C:\\F0\\*'] }), endpoint('WIN-HOST-01')];
    await service().getExclusionGaps(RESULTS, null, CERT, 'org_a');
    const req = search.mock.calls.map((c) => c[0]).find((r) => r.index === RESULTS);
    expect(req?.query.bool.filter).toEqual([{ term: { 'event.ERROR': 101 } }, { term: { 'routing.oid': 'org_a' } }]);
  });

  it('a rule for one test covers that test only', async () => {
    results = [result('WIN-HOST-01', TEST), result('WIN-HOST-01', TEST_2)];
    expect((await gapsOf(rule({ path: [`C:\\F0\\*\\${TEST}.exe`] }), endpoint('WIN-HOST-01'))).map((g) => g.testUuid)).toEqual([TEST]);
  });

  it('/tmp/F0 on linux, by the path that is covered', async () => {
    results = [result('linux-host-01')];
    const host = endpoint('LINUX-HOST-01', { os_type: 'linux' });
    expect(await gapsOf(rule({ path: ['/tmp/F0/*'], platform: 'linux', name: null }), host)).toMatchObject([{ path: `/tmp/F0/${TEST}`, rule: 'r1' }]);
    expect(await gapsOf(rule({ path: ['/tmp/F0/*'], platform: 'macos' }), host)).toEqual([]);
  });

  it('a rule that trusts our certificate covers Windows hosts; other platforms carry no such signature', async () => {
    results = [result('WIN-HOST-01'), result('LINUX-HOST-01')];
    const trust = rule({ signer: ['Example Signing'], platform: null });
    const found = await gapsOf(trust, endpoint('WIN-HOST-01'), endpoint('LINUX-HOST-01', { os_type: 'linux' }));
    expect(found.map((g) => g.hostname)).toEqual(['WIN-HOST-01']);
  });

  it.each([
    ['disabled', { path: ['C:\\F0\\*'], status: 'disabled' }],
    ['narrowed by a hash', { path: ['C:\\F0\\*'], hash: ['aa11'] }],
    ['narrowed by a command', { signer: ['Example Signing'], has_command: true }],
    ['narrowed by another path', { signer: ['Example Signing'], path: ['C:\\Example\\*'] }],
    ['narrowed by another signer', { signer: ['Another Signer'], path: ['C:\\F0\\*'] }],
    ['partly unreadable', { path: ['C:\\F0\\*'], unreadable_conditions: ['conditions'] }],
    ['without any condition', {}],
  ])('a rule %s explains no missed test', async (_name, fields) => {
    results = [result('WIN-HOST-01')];
    expect(await gapsOf(rule(fields), endpoint('WIN-HOST-01'))).toEqual([]);
  });

  it('a host read twice keeps the platform one of them reports', async () => {
    results = [result('WIN-HOST-01')];
    const again = endpoint('WIN-HOST-01', { endpoint_id: 'z', os_type: null });
    expect(await gapsOf(rule({ path: ['C:\\F0\\*'] }), endpoint('WIN-HOST-01'), again)).toHaveLength(1);
  });
});

describe('more than one search can return', () => {
  const MANY = 10_050;
  const pad = (i: number) => String(i).padStart(6, '0');

  it('a host beyond the first 10,000 is found, for missed tests and for technique coverage', async () => {
    const last = `WIN-HOST-${pad(MANY - 1)}`;
    docs = [rule({ path: ['C:\\F0\\*'] }), ...Array.from({ length: MANY }, (_, i) => endpoint(`WIN-HOST-${pad(i)}`))];
    results = [result(last)];
    expect((await report()).gaps.map((g) => g.hostname)).toEqual([last]);
    const scope = await resolveVendorHostScope(es, 'cortex', 'achilles-cortex', NOW);
    expect(scope?.hostnames).toHaveLength(MANY);
    expect(scope?.hostnames).toContain(last);
  });

  it('so is a rule', async () => {
    docs = Array.from({ length: MANY }, (_, i) => rule({ rule_id: pad(i), path: i === MANY - 1 ? ['C:\\F0\\*'] : null }));
    expect((await report()).critical).toHaveLength(1);
  });
});

describe('the hosts technique coverage counts', () => {
  const scope = () => resolveVendorHostScope(es, 'cortex', 'achilles-cortex', NOW);

  it('technique coverage counts only Cortex endpoints, uninstalled ones left out', async () => {
    const raw = [
      { endpoint_id: '1', endpoint_name: 'win-host-01.example.local', endpoint_status: 'CONNECTED' },
      { endpoint_id: '2', endpoint_name: 'WIN-HOST-02', endpoint_status: 'UNINSTALLED' },
      { endpoint_id: '3', endpoint_status: 'CONNECTED' },
    ];
    await new CortexPostureService(es, {
      listEndpoints: async () => ({ endpoints: raw, total: raw.length }),
      listPreventionProfiles: async () => [],
      listDisabledPreventionRules: async () => ({ rules: [], total: 0 }),
      listLegacyExceptions: async () => ({ exceptions: [], total: 0 }),
    }, URL_A).runPosturePass();
    docs.push(endpoint('WIN-HOST-03', OTHER_TENANT));
    expect(await scope()).toEqual({ source: 'inventory', hostnames: ['WIN-HOST-01'] });
  });

  it('falls back to hosts with alerts when there is no inventory', async () => {
    docs = [status('not_available'), endpoint('WIN-HOST-03', OTHER_TENANT)];
    expect(await scope()).toEqual({ source: 'alerts', hostnames: ['WIN-HOST-09'] });
  });
});
