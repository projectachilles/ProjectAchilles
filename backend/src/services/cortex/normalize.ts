// Pure normalization of a Cortex XDR alert into the alert document shape the
// shared EDR correlation reads. Tolerant of unknown / absent fields: nothing
// here throws, and whatever is in doubt gives no prevention.
//
// PROVISIONAL: field choices follow Palo Alto's public documentation and its
// XSOAR connector until a capture from a tenant replaces the fixtures.
//
// v2 sends the process fields as arrays, v1 nests them in `events[]`; every
// field is collected from both. Command lines are never read (they can hold
// secrets).

import { createHash } from 'node:crypto';
import { normalizeTechniqueId } from '../../data/techniqueAliases.js';
import { shortHostname } from '../edr/agent-kill-evidence.js';
import { testOfFile } from '../edr/multiTestEvidence.js';
import { normalizeCortexApiUrl } from './cortex-client.js';
import type { CortexRawAlert } from '../../types/cortex.js';
import type { SentinelOneAlertDoc, SentinelOneSeverity } from '../../types/sentinelone.js';

type SharedAlertFields = Pick<
  SentinelOneAlertDoc,
  | 'doc_type' | 'timestamp' | 'alert_id' | 'alert_title' | 'description' | 'severity' | 'status' | 'category'
  | 'mitre_techniques' | 'created_at' | 'updated_at' | 'resolved_at' | 'recommended_actions'
  | 'evidence_hostnames' | 'evidence_filenames' | 'evidence_filepaths'
>;

/**
 * Every field is always written (null when absent): alerts are stored with
 * partial updates, so an absent key would keep what an earlier read stored.
 */
export interface CortexAlertDoc extends SharedAlertFields {
  service_source: 'Cortex XDR';
  /** 'agent' only when the endpoint agent raised the alert: the only kind that can carry a prevention. */
  source_type: 'agent' | 'other';
  alert_source: string | null;
  action_raw: string | null;
  action_label: string | null;
  endpoint_id: string | null;
  case_id: string | null;
  sha256: string | null;
  prevention_action: 'blocked' | null;
}

/** An alert document as stored: the sync adds the tenant it was read from. */
export interface StoredCortexAlertDoc extends CortexAlertDoc {
  /** cortexTenantKey(). */
  tenant: string;
}

const BLOCKING_ACTIONS: ReadonlySet<string> = new Set(['BLOCKED', 'PROMPT_BLOCK']);

/** Actions with a known meaning; any other value is worth logging once. */
export const KNOWN_ACTIONS: ReadonlySet<string> = new Set([
  ...BLOCKING_ACTIONS, 'DETECTED', 'REPORTED', 'POST_DETECTED', 'SCANNED',
]);

export function isAgentSource(source: string): boolean {
  return source.trim().toLowerCase() === 'xdr agent';
}

export function preventionAction(source: string, action: string): 'blocked' | null {
  return isAgentSource(source) && BLOCKING_ACTIONS.has(action) ? 'blocked' : null;
}

/**
 * The fields whose file names and paths are evidence: the four process roles
 * and the file acted on. The capture (capture/) reads the same list.
 */
export const EVIDENCE_FILE_FIELDS: ReadonlyArray<{ role: string; name: string; path: string }> = [
  ...['actor_process', 'causality_actor_process', 'os_actor_process', 'action_process'].map((role) => ({
    role, name: `${role}_image_name`, path: `${role}_image_path`,
  })),
  { role: 'action_file', name: 'action_file_name', path: 'action_file_path' },
];
const NAME_FIELDS = EVIDENCE_FILE_FIELDS.map((f) => f.name);
const PATH_FIELDS = EVIDENCE_FILE_FIELDS.map((f) => f.path);
/** The file acted on first, then the processes. */
const HASH_FIELDS = ['action_file_sha256', 'action_process_image_sha256', 'actor_process_image_sha256'];

/** Dates before this are placeholders or counters, not alert times. */
const EARLIEST_DATE_MS = Date.UTC(2000, 0, 1);

/** Strings and finite numbers in a value, however it is wrapped in arrays. */
function scalars(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(scalars);
  if (typeof v === 'number') return Number.isFinite(v) ? [String(v)] : [];
  if (typeof v !== 'string') return [];
  const s = v.trim();
  return s ? [s] : [];
}

/** A field's values, from the alert itself and then from each of its events. */
function collector(raw: CortexRawAlert): (field: string) => string[] {
  const events: unknown[] = Array.isArray(raw.events) ? raw.events : [];
  const records = [raw, ...events.filter((e): e is CortexRawAlert => typeof e === 'object' && e !== null)];
  return (field) => records.flatMap((r) => scalars(r[field]));
}

const unique = (values: string[]): string[] => Array.from(new Set(values));

const basename = (path: string): string => path.split(/[\\/]/).pop() ?? '';

/** ISO time of an epoch value in milliseconds (or seconds, under 1e12); null when unusable. */
function toIso(value: string): string | null {
  const n = Number(value);
  const d = new Date(n < 1e12 ? n * 1000 : n);
  return d.getTime() >= EARLIEST_DATE_MS && d.getUTCFullYear() <= 9999 ? d.toISOString() : null;
}

/** The usable dates among a field's values, in the order collected. */
const isoDates = (values: string[]): string[] => values.map(toIso).filter((d): d is string => d !== null);

/** A technique (`t1562.001`) or cyber-hygiene (`ch-iep-001`) control id; what follows it is a variant. */
const CONTROL_ID = /^(?:t\d{4}(?:\.\d{3})?|ch-[a-z0-9]+-\d+)(?=-|$)/;
/** An extensionless variant after a sub-technique, which testOfFile misses. */
const DOTTED_VARIANT = /^t\d{4}\.\d{3}-[a-z0-9_-]+$/;

/** `<uuid>::<control>` when the file is a stage binary of an Achilles test, else null. */
function stageOfFile(name: string): string | null {
  const uuid = name.slice(0, 36);
  if (testOfFile(`${uuid}.exe`) === null || name[36] !== '-') return null;
  const rest = name.slice(37);
  // testOfFile misses a variant after a sub-technique (`-t1562.001-x`, with or
  // without `.exe`; the stage evidence query does match the `.exe` one).
  if (!rest.endsWith('.exe') && testOfFile(name) === null && !DOTTED_VARIANT.test(rest)) return null;
  const suffix = rest.replace(/\.exe$/, '');
  // Any other control id can't be told from a variant, so each counts as its
  // own stage (no prevention if unsure).
  const control = CONTROL_ID.exec(suffix)?.[0] ?? suffix;
  return `${uuid}::${control}`;
}

function severityOf(raw: string | undefined): SentinelOneSeverity {
  switch ((raw ?? '').replace(/^SEV_\d+_/i, '').toLowerCase()) {
    case 'critical': return 'critical';
    case 'high': return 'high';
    case 'medium': return 'medium';
    case 'low': return 'low';
    case 'info':
    case 'informational': return 'informational';
    default: return 'unknown';
  }
}

const resolutionOf = (raw: string | undefined): string => (raw ?? '').replace(/^STATUS_\d+_/i, '').toLowerCase();

/** Cortex's own status, e.g. `resolved_security_testing`; the document's `status` has only `resolved`. */
export function cortexResolution(raw: CortexRawAlert): string {
  return resolutionOf(collector(raw)('resolution_status')[0]);
}

function statusOf(raw: string | undefined): string {
  const status = resolutionOf(raw);
  if (status === 'under_investigation') return 'in_progress';
  return status.startsWith('resolved') ? 'resolved' : status;
}

/** The alert's id; undefined when the item has none, or is not an object. */
export function cortexAlertId(raw: CortexRawAlert): string | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  return collector(raw)('alert_id')[0];
}

/** A short hash of the tenant's API URL, which tells the stored documents of two tenants apart. */
export function cortexTenantKey(apiUrl: string): string {
  return createHash('sha256').update(normalizeCortexApiUrl(apiUrl)).digest('hex').slice(0, 12);
}

/**
 * The `_id` an alert is stored under. Alert ids are numbered per tenant, so the
 * id holds the tenant key. Changing this stores every alert a second time.
 */
export function cortexDocId(apiUrl: string, alertId: string): string {
  return `alert-${cortexTenantKey(apiUrl)}-${alertId}`;
}

/**
 * Null when the list item is not an object, has no alert id, or names neither a
 * host nor an endpoint.
 */
export function transformCortexAlert(raw: CortexRawAlert): CortexAlertDoc | null {
  // The client does not check list items, and one bad entry must not fail a batch.
  const alertId = cortexAlertId(raw);
  if (!alertId) return null;
  const all = collector(raw);
  const first = (field: string): string | undefined => all(field)[0];

  const hosts = unique(all('host_name').map((h) => shortHostname(h).toUpperCase()).filter(Boolean));
  const endpointId = first('endpoint_id') ?? null;
  if (hosts.length === 0 && !endpointId) return null;

  const filepaths = unique(PATH_FIELDS.flatMap(all).map((p) => p.toLowerCase()));
  const filenames = unique(
    [...NAME_FIELDS.flatMap(all), ...filepaths].map((f) => basename(f).toLowerCase()).filter(Boolean),
  );

  // Where the alert or its events disagree, the value that allows no
  // prevention wins.
  const sources = all('source');
  const otherSource = sources.find((s) => !isAgentSource(s));
  const alertSource = otherSource ?? sources[0] ?? null;
  const actions = all('action');
  const action = actions.find((a) => !BLOCKING_ACTIONS.has(a)) ?? actions[0] ?? null;
  // A block on an alert naming several stages (or tests) can't be given to one
  // of them, and the shared correlation would credit it to each.
  const stages = unique(filenames.map(stageOfFile).filter((s): s is string => s !== null));
  const tests = unique([
    ...stages.map((s) => s.split('::')[0]),
    ...filenames.map(testOfFile).filter((t): t is string => t !== null),
  ]);
  const ambiguous = stages.length > 1 || tests.length > 1;

  const createdAt = isoDates(all('detection_timestamp'))[0] ?? null;
  const updatedAt = [
    ...isoDates([...all('last_modified_ts'), ...all('local_insert_ts')]),
    ...(createdAt ? [createdAt] : []),
  ].sort().pop() ?? null;
  const status = statusOf(first('resolution_status'));

  return {
    doc_type: 'alert',
    source_type: alertSource !== null && isAgentSource(alertSource) ? 'agent' : 'other',
    service_source: 'Cortex XDR',
    // The shared time window also looks for open alerts by `timestamp`. The last
    // change must not count: it would credit an old alert, touched during a
    // later run of the same test, to that run.
    timestamp: createdAt,
    alert_id: alertId,
    alert_title: first('name') ?? 'Cortex XDR alert',
    description: first('description') ?? '',
    severity: severityOf(first('severity')),
    status,
    category: first('category') ?? '',
    mitre_techniques: unique(
      all('mitre_technique_id_and_name').map(normalizeTechniqueId).filter((t): t is string => t !== null),
    ),
    created_at: createdAt,
    updated_at: updatedAt,
    resolved_at: status === 'resolved' ? updatedAt : null,
    recommended_actions: '',
    evidence_hostnames: hosts,
    evidence_filenames: filenames,
    evidence_filepaths: filepaths,
    alert_source: alertSource,
    action_raw: action,
    action_label: first('action_pretty') ?? null,
    endpoint_id: endpointId,
    case_id: first('case_id') ?? null,
    sha256: HASH_FIELDS.flatMap(all).map((h) => h.toLowerCase()).find((h) => /^[a-f0-9]{64}$/.test(h)) ?? null,
    prevention_action: ambiguous ? null : preventionAction(alertSource ?? '', action ?? ''),
  };
}
