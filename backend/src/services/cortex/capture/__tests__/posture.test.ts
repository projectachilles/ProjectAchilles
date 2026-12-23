import { describe, it, expect } from 'vitest';
import { captureCortexPosture } from '../posture.js';
import type { CaptureAnswer, PostureCaptureClient } from '../posture.js';
import { CortexApiError } from '../../cortex-client.js';

type Raw = Record<string, unknown>;

const KEY = 'EXAMPLE-api-KEY-0123456789';

/** Every planted identifier; none may appear anywhere in the output, whatever its case. */
const PLANTED = [
  'WIN-HOST-01', 'EXAMPLECORP', 'jane', 'someone@example.com', '192.0.2.10', '02:00:5e', 'ep-secret', 'Payroll', 'C:\\', 'tool.exe', 'planted-command',
  'Example Signer', 'aa11bb22', 'Example policy', 'Example profile', 'Example rule', 'Example exception', 'Example module', 'Example group', KEY,
];

const ENDPOINT: Raw = {
  endpoint_id: 'ep-secret-01', endpoint_name: 'WIN-HOST-01.examplecorp.example', endpoint_status: 'CONNECTED', os_type: 'AGENT_OS_WINDOWS',
  endpoint_version: '8.5.0', content_version: '1200-1', content_status: 'UP_TO_DATE', operational_status: 'PROTECTED',
  is_isolated: 'AGENT_UNISOLATED', last_seen: 1798000000000, assigned_prevention_policy: 'Example policy',
  users: ['EXAMPLECORP\\jane'], ip: ['192.0.2.10'], mac_address: ['02:00:5e:00:00:01'], domain: 'EXAMPLECORP', group_name: ['Example group'],
  'WIN-HOST-01': { user: 'jane' }, vendor_added: KEY,
};
const PROFILE: Raw = { id: 11, name: 'Example profile', type: 'AGENT_OS_WINDOWS', is_default: true, usage_count: 3, created_by: 'someone@example.com' };
const RULE: Raw = {
  rule_id: 21, rule_name: 'Example rule', description: 'Payroll, asked by jane', platform: 'windows', status: 'ENABLED', scope: 'GLOBAL',
  conditions: { path: 'C:\\Users\\jane\\Payroll\\*', hash: ['aa11bb22'], signer: 'Example Signer', command: 'tool.exe run planted-command', jane: KEY },
  user_email: 'someone@example.com',
};
const EXCEPTION: Raw = {
  id: 31, rule_name: 'Example exception', platform: 'AGENT_OS_WINDOWS', status: 'enabled', module_name: 'Example module', profile_ids: [],
  conditions: 'path = C:\\Payroll\\tool.exe AND cmd = run planted-command', user_email: 'someone@example.com',
};

type Lists = { endpoints: unknown[]; profiles: unknown[]; rules: unknown[]; exceptions: unknown[] };

function clientOf(lists: Partial<Lists>, fail: Partial<Record<keyof Lists, Error>> = {}): PostureCaptureClient {
  const read = (what: keyof Lists, offset = 0, size = 100) => {
    if (fail[what]) throw fail[what];
    const all = (lists[what] ?? []) as Raw[];
    return { items: all.slice(offset, offset + size), total: all.length };
  };
  return {
    listEndpoints: async (o) => { const p = read('endpoints', o); return { endpoints: p.items, total: p.total }; },
    listPreventionProfiles: async () => read('profiles', 0, Infinity).items,
    listDisabledPreventionRules: async (o) => { const p = read('rules', o); return { rules: p.items, total: p.total }; },
    listLegacyExceptions: async (o) => { const p = read('exceptions', o); return { exceptions: p.items, total: p.total }; },
  };
}

/** As the script asks: a status or a count, never the message. */
async function ask(_what: string, request: () => Promise<number>): Promise<CaptureAnswer> {
  try {
    return { status: 'ok', count: await request() };
  } catch (err) {
    return { status: err instanceof CortexApiError ? err.statusCode : 'error' };
  }
}

const capture = (lists: Partial<Lists>, fail: Partial<Record<keyof Lists, Error>> = {}) => captureCortexPosture(clientOf(lists, fail), ask);
const endpointValues = async (...endpoints: unknown[]) => (await capture({ endpoints })).posture.endpoints.values;

describe('captureCortexPosture', () => {
  it('no host, user, path, rule name, e-mail address or key reaches the output', async () => {
    // Each planted text also stands in every field whose values are shown.
    const everywhere = (item: Raw, fields: string[]) => [item, ...PLANTED.map((p) => ({ ...item, ...Object.fromEntries(fields.map((f) => [f, p])) }))];
    const { posture } = await capture({
      endpoints: everywhere(ENDPOINT, ['endpoint_status', 'operational_status', 'content_status', 'is_isolated', 'os_type']),
      profiles: everywhere(PROFILE, ['type', 'is_default']),
      rules: everywhere(RULE, ['status', 'scope', 'platform', 'conditions']),
      exceptions: everywhere(EXCEPTION, ['status', 'platform', 'profile_ids']),
    });
    const text = JSON.stringify(posture).toLowerCase();
    for (const value of PLANTED) {
      expect(text).not.toContain(value.toLowerCase());
      expect(text).not.toContain(JSON.stringify(value).slice(1, -1).toLowerCase());
    }
  });

  it('keeps a known status value, with its count', async () => {
    expect(await endpointValues(ENDPOINT, ENDPOINT, { ...ENDPOINT, endpoint_status: 'Lost', is_isolated: false, operational_status: 'PARTIALLY_PROTECTED' })).toEqual({
      endpoint_status: { CONNECTED: 2, Lost: 1 },
      operational_status: { PROTECTED: 2, PARTIALLY_PROTECTED: 1 },
      content_status: { UP_TO_DATE: 3 },
      is_isolated: { AGENT_UNISOLATED: 2, false: 1 },
      os_type: { AGENT_OS_WINDOWS: 3 },
    });
    const { posture } = await capture({ rules: [RULE], exceptions: [EXCEPTION] });
    expect(posture.prevention_rules.values).toEqual({ status: { ENABLED: 1 }, scope: { GLOBAL: 1 }, platform: { windows: 1 } });
    expect(posture.legacy_exceptions.values).toEqual({ status: { enabled: 1 }, platform: { AGENT_OS_WINDOWS: 1 } });
  });

  it('replaces an unknown one, the same for the same value', async () => {
    const values = await endpointValues(
      { endpoint_status: 'JANE' }, { endpoint_status: 'jane' }, { endpoint_status: 'CONNECTED jane' }, { endpoint_status: 'PROTECTED 山田' },
      { endpoint_status: 7 }, { endpoint_status: ['CONNECTED'] }, { endpoint_status: { a: 'jane' } }, { operational_status: 'JANE' },
    );
    expect(values?.endpoint_status).toEqual({ 'unknown-001': 2, 'unknown-002': 1, 'unknown-003': 1, 'unknown-004': 1, '[removed]': 2 });
    expect(values?.operational_status).toEqual({ 'unknown-001': 1 });
  });

  it('says of each known field what kind of value it had, and only counts the others', async () => {
    const { posture, unknownFields } = await capture({
      endpoints: [ENDPOINT, { endpoint_id: 'e2', assigned_prevention_policy: null }, { endpoint_id: 'e3', assigned_prevention_policy: ' ' }, null, 'jane'],
      rules: [RULE],
      exceptions: [EXCEPTION, { ...EXCEPTION, profile_ids: [4] }],
    });
    expect(posture.endpoints.count).toBe(5);
    expect(posture.endpoints.fields).toMatchObject({
      endpoint_id: { text: 3 },
      assigned_prevention_policy: { text: 1, null: 1, 'empty text': 1 },
      last_seen: { number: 1, absent: 2 },
    });
    expect(posture.endpoints.fields).not.toHaveProperty('vendor_added');
    expect(posture.endpoints.unknown_fields).toBe(2);
    expect(posture.prevention_rules.fields).toMatchObject({
      conditions: { object: 1 }, 'conditions.path': { text: 1 }, 'conditions.hash': { list: 1 }, 'conditions.command': { text: 1 },
    });
    expect(posture.prevention_rules.unknown_fields).toBe(1);
    expect(posture.legacy_exceptions.fields).toMatchObject({ profile_ids: { 'empty list': 1, list: 1 }, conditions: { text: 2 } });
    // For the terminal only.
    expect(unknownFields).toEqual(['endpoints.WIN-HOST-01', 'endpoints.vendor_added', 'prevention_rules.conditions.jane']);
  });

  it('reads every page', async () => {
    const { posture } = await capture({ endpoints: Array.from({ length: 250 }, (_, i) => ({ ...ENDPOINT, endpoint_id: `e${i}` })) });
    expect(posture.endpoints).toMatchObject({ status: 'ok', count: 250, values: { endpoint_status: { CONNECTED: 250 } } });
  });

  it('a failed read gives its status only and does not stop the others', async () => {
    const message = `HTTP 403 for WIN-HOST-01 with ${KEY}`;
    const { posture } = await capture(
      { endpoints: [ENDPOINT], exceptions: [EXCEPTION] },
      { profiles: new CortexApiError(message, 403, message), rules: new Error(message) },
    );
    expect(posture.profiles).toEqual({ status: 403 });
    expect(posture.prevention_rules).toEqual({ status: 'error' });
    expect(posture.endpoints.status).toBe('ok');
    expect(posture.legacy_exceptions).toMatchObject({ status: 'ok', count: 1 });
  });
});
