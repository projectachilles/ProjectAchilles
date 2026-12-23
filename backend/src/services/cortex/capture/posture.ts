// The posture part of a Cortex XDR capture: what each posture read answers,
// which known fields it carries, and the values of a few status fields.
//
// Like redact.ts it shows only what is known to be safe. A field's name is
// written when it is listed here, never its value, only the kind of value; the
// values of STATE fields go through the redaction. A field that is not listed is
// counted, and named to the terminal alone: a name could hold data too.

import { PostureStates } from './redact.js';
import { readAll } from '../posture.service.js';
import type { CortexClient } from '../cortex-client.js';
import type { CortexPosturePart } from '../../../types/cortex.js';

/** What a request came to: a status or a count, never a message. */
export type CaptureAnswer = { status: 'ok' | 'error' | number; count?: number };

/** Runs a request that returns a count; never throws. */
export type CaptureAsk = (what: string, request: () => Promise<number>) => Promise<CaptureAnswer>;

export type PostureCaptureClient = Pick<CortexClient, 'listEndpoints' | 'listPreventionProfiles' | 'listDisabledPreventionRules' | 'listLegacyExceptions'>;

export interface CapturedPosturePart extends CaptureAnswer {
  /** Per known field, how many items hold which kind of value. */
  fields?: Record<string, Record<string, number>>;
  /** Fields that are not listed here. */
  unknown_fields?: number;
  /** Per status field, how many items hold which value. */
  values?: Record<string, Record<string, number>>;
}

type Raw = Record<string, unknown>;

/**
 * The field names this version expects; not validated live. A wrong one only
 * shows as absent, and a missing one is named in the terminal. `state` fields
 * also show their values. `a.b` is field b of the object a.
 */
const FIELDS: Readonly<Record<CortexPosturePart, { state: readonly string[]; other: readonly string[] }>> = {
  endpoints: {
    state: ['endpoint_status', 'operational_status', 'content_status', 'is_isolated', 'os_type'],
    other: [
      'endpoint_id', 'endpoint_name', 'endpoint_type', 'endpoint_version', 'content_version', 'last_seen', 'first_seen', 'install_date',
      'assigned_prevention_policy', 'assigned_extensions_policy', 'operational_status_description', 'scan_status', 'isolated_date',
      'last_content_update_time', 'content_release_timestamp', 'operating_system', 'os_version', 'installation_package', 'active_directory',
      'group_name', 'tags', 'users', 'domain', 'alias', 'ip', 'ipv6', 'public_ip', 'mac_address', 'token_hash',
    ],
  },
  profiles: {
    state: [],
    other: [
      'id', 'uuid', 'name', 'description', 'type', 'is_default', 'usage_count', 'modules', 'creation_time', 'modification_time',
      'created_by', 'created_by_pretty', 'modified_by', 'modified_by_pretty',
    ],
  },
  prevention_rules: {
    state: ['status', 'scope', 'platform'],
    other: [
      'rule_id', 'rule_name', 'description', 'conditions', 'conditions.path', 'conditions.hash', 'conditions.signer',
      'conditions.sign_thumbprint', 'conditions.command', 'created_by', 'user_email', 'modification_time',
    ],
  },
  legacy_exceptions: {
    state: ['status', 'platform'],
    other: ['id', 'rule_name', 'description', 'module_name', 'profile_ids', 'conditions', 'created_by', 'user_email', 'modification_time'],
  },
};

const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The kind of a value, which tells "none assigned" from "not reported" without showing it. */
function kindOf(value: unknown): string {
  if (value === undefined) return 'absent';
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length === 0 ? 'empty list' : 'list';
  if (typeof value === 'string') return value.trim() === '' ? 'empty text' : 'text';
  return typeof value;
}

function valueOf(item: Raw, field: string): unknown {
  const [outer, inner] = field.split('.');
  const value = item[outer];
  return inner === undefined ? value : isObject(value) ? value[inner] : undefined;
}

function countBy(texts: string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  return Object.fromEntries(counts);
}

function describePart(part: CortexPosturePart, read: unknown[], states: PostureStates): { shown: Omit<CapturedPosturePart, 'status'>; unknown: string[] } {
  const { state, other } = FIELDS[part];
  const items = read.filter(isObject);
  const known = [...state, ...other];
  const listed = new Set(known);
  const unknown = new Set<string>();
  for (const item of items) {
    for (const [name, value] of Object.entries(item)) {
      if (!listed.has(name)) unknown.add(name);
      if (!known.some((k) => k.startsWith(`${name}.`)) || !isObject(value)) continue;
      for (const inner of Object.keys(value)) if (!listed.has(`${name}.${inner}`)) unknown.add(`${name}.${inner}`);
    }
  }
  const reported = (v: unknown) => !['absent', 'null', 'empty text'].includes(kindOf(v));
  return {
    shown: {
      fields: Object.fromEntries(known.map((field) => [field, countBy(items.map((item) => kindOf(valueOf(item, field))))])),
      unknown_fields: unknown.size,
      values: Object.fromEntries(state.map((field) => [field, countBy(items.map((item) => item[field]).filter(reported).map((v) => states.show(v)))])),
    },
    unknown: [...unknown].sort().map((name) => `${part}.${name}`),
  };
}

/** Every posture read, each on its own. `unknownFields` is for the terminal of whoever runs the capture, never the output. */
export async function captureCortexPosture(
  client: PostureCaptureClient,
  ask: CaptureAsk,
): Promise<{ posture: Record<CortexPosturePart, CapturedPosturePart>; unknownFields: string[] }> {
  const states = new PostureStates();
  const unknownFields: string[] = [];
  const capture = async (part: CortexPosturePart, read: () => Promise<unknown[]>): Promise<CapturedPosturePart> => {
    let items: unknown[] = [];
    const answer = await ask(`posture, ${part}`, async () => {
      items = await read();
      return items.length;
    });
    if (answer.status !== 'ok') return answer;
    const { shown, unknown } = describePart(part, items, states);
    unknownFields.push(...unknown);
    return { ...answer, ...shown };
  };
  const posture = {
    endpoints: await capture('endpoints', () => readAll(async (offset) => {
      const { endpoints, total } = await client.listEndpoints(offset);
      return { items: endpoints, total };
    })),
    profiles: await capture('profiles', () => client.listPreventionProfiles()),
    prevention_rules: await capture('prevention_rules', () => readAll(async (offset) => {
      const { rules, total } = await client.listDisabledPreventionRules(offset);
      return { items: rules, total };
    })),
    legacy_exceptions: await capture('legacy_exceptions', () => readAll(async (offset) => {
      const { exceptions, total } = await client.listLegacyExceptions(offset);
      return { items: exceptions, total };
    })),
  };
  return { posture, unknownFields };
}
