// Redaction for Cortex XDR captures.
//
// A capture leaves the organization it was made in, so this works the other
// way round from a scrubber: a value is kept only when it is positively known
// to be safe, and nothing is searched for things to hide.
//
//  - A field that is not in FIELDS is dropped, its name included. Command lines
//    and hashes are not in it.
//  - Hosts, users, domains, IPs, SIDs and ids become stand-ins, the same one for
//    the same value in the whole capture.
//  - Paths and file names keep only standard folders, common Windows programs
//    and Achilles' own names; every other part becomes a stand-in.
//  - Labels (source, action, title...) are kept only when every word is a known
//    product word.
//
// When a capture shows that something useful was removed, add the exact word,
// folder or field here. Never loosen a rule.

import { shortHostname } from '../../edr/agent-kill-evidence.js';
import type { CortexRawAlert } from '../../../types/cortex.js';

/** What stands where a value was removed, so that the reader sees there was one. */
export const REMOVED = '[removed]';

type StandInKind = 'host' | 'user' | 'domain' | 'ip' | 'mac' | 'sid' | 'endpoint' | 'dir' | 'file' | 'variant' | 'unknown';
type Rule = StandInKind | 'number' | 'enum' | 'title' | 'time' | 'version' | 'technique' | 'path' | 'removed';

const PROCESS_ROLES = ['actor_process', 'causality_actor_process', 'os_actor_process', 'action_process'];

/** The only fields that reach the output, with what may be left of their values. */
const FIELDS: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['alert_id', 'number'], ['case_id', 'number'],
  ['source', 'enum'], ['action', 'enum'], ['action_pretty', 'enum'], ['category', 'enum'], ['severity', 'enum'],
  ['resolution_status', 'enum'], ['event_type', 'enum'], ['agent_os_type', 'enum'],
  ['name', 'title'], ['description', 'removed'],
  ['detection_timestamp', 'time'], ['local_insert_ts', 'time'], ['last_modified_ts', 'time'],
  ['creation_time', 'time'], ['server_creation_time', 'time'], ['event_timestamp', 'time'],
  ['agent_version', 'version'],
  ['mitre_technique_id_and_name', 'technique'], ['mitre_tactic_id_and_name', 'technique'],
  ['host_name', 'host'], ['agent_hostname', 'host'], ['agent_fqdn', 'host'], ['action_external_hostname', 'host'],
  ['endpoint_id', 'endpoint'],
  ['user_name', 'user'], ['actor_effective_username', 'user'], ['causality_actor_effective_username', 'user'],
  ['os_actor_effective_username', 'user'], ['actor_primary_username', 'user'],
  ['actor_primary_user_sid', 'sid'], ['causality_actor_primary_user_sid', 'sid'], ['os_actor_primary_user_sid', 'sid'],
  ['agent_device_domain', 'domain'], ['dns_query_name', 'domain'],
  ['host_ip', 'ip'], ['host_ip_list', 'ip'], ['agent_ip_addresses', 'ip'], ['agent_ip_addresses_v6', 'ip'],
  ['action_local_ip', 'ip'], ['action_remote_ip', 'ip'],
  ['mac', 'mac'], ['mac_addresses', 'mac'],
  ...PROCESS_ROLES.flatMap((r): [string, Rule][] => [[`${r}_image_name`, 'path'], [`${r}_image_path`, 'path']]),
  ['action_file_name', 'path'], ['action_file_path', 'path'],
]);

/** Words of Palo Alto's own labels, and of ATT&CK's tactics. Nothing an organization would name something after. */
const PRODUCT_WORDS: ReadonlySet<string> = new Set((
  'xdr cortex agent traps analytics bioc ioc pan ngfw firewall correlation managed threat hunting intelligence '
  + 'blocked block prevented prompt detected detect reported report post scanned scan quarantined quarantine terminated '
  + 'terminate allowed allow failed raised alert only '
  + 'sev info informational low medium high critical unknown '
  + 'status new under investigation resolved other true false positive known issue duplicate security testing auto not applicable '
  + 'malware wildfire behavioral behavior local analysis suspicious executable file process creation child protection prevention '
  + 'ransomware anti exploit restriction restrictions module dll hijacking credential credentials gathering grayware hash '
  + 'injection script macro powershell shellcode kernel memory webshell reverse shell password theft cryptominers driver '
  + 'reconnaissance resource development initial access execution persistence privilege escalation defense evasion discovery '
  + 'lateral movement collection command and control exfiltration impact '
  + 'event network registry load image rpc call log '
  + 'windows linux macos'
).split(' '));

const STANDARD_FOLDERS: ReadonlySet<string> = new Set([
  'windows', 'system32', 'syswow64', 'winsxs', 'windowspowershell', 'v1.0', 'wbem', 'drivers', 'tasks', 'fonts',
  'program files', 'program files (x86)', 'programdata', 'users', 'documents and settings', 'appdata', 'local', 'locallow', 'roaming',
  'temp', 'tmp', 'microsoft', 'start menu', 'programs', 'startup', 'desktop', 'documents', 'downloads', 'public', 'default',
  '$recycle.bin', 'device',
  'usr', 'bin', 'sbin', 'lib', 'lib64', 'etc', 'var', 'opt', 'home', 'root', 'dev', 'proc', 'run', 'library', 'applications', 'private',
  'f0',
]);
/** The folder below these is named after a person. */
const USER_FOLDERS: ReadonlySet<string> = new Set(['users', 'home', 'documents and settings']);
const SHARED_PROFILES: ReadonlySet<string> = new Set(['public', 'default']);

const KNOWN_FILES: ReadonlySet<string> = new Set([
  'cmd', 'powershell', 'pwsh', 'powershell_ise', 'conhost', 'rundll32', 'regsvr32', 'mshta', 'wscript', 'cscript', 'certutil', 'bitsadmin',
  'schtasks', 'reg', 'regedit', 'sc', 'net', 'net1', 'netsh', 'wmic', 'wmiprvse', 'vssadmin', 'wbadmin', 'bcdedit', 'wevtutil', 'whoami',
  'tasklist', 'taskkill', 'nltest', 'ipconfig', 'systeminfo', 'msiexec', 'installutil', 'msbuild', 'csc', 'svchost', 'services', 'lsass',
  'winlogon', 'wininit', 'csrss', 'smss', 'explorer', 'taskhostw', 'dllhost', 'werfault', 'notepad', 'curl', 'icacls', 'attrib', 'fsutil',
  'achilles-agent',
].map((name) => `${name}.exe`).concat(['achilles-agent', 'sh', 'bash', 'sudo', 'systemd', 'launchd', 'osascript', 'python3', 'curl']));

const KEPT_EXTENSION = /\.(?:exe|dll|sys|ps1|bat|cmd|vbs|js|hta|msi|lnk|bin|dat|tmp|txt|log|json|zip|docx?|docm|xlsx?|xlsm|pdf|sh|py)$/i;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** `<uuid>`, `<uuid>-<control>` or `<uuid>-<control>-<variant>`, with or without `.exe`. The variant is free text. */
const TEST_FILE = new RegExp(`^(${UUID}(?:-(?:t\\d{4}(?:\\.\\d{3})?|ch-[a-z][a-z0-9]{1,2}-\\d{3}))?)(?:-([a-z0-9_-]+))?(\\.exe)?$`, 'i');
/** The agent's folder for a run: `task-<id>-<random number>`. */
const TASK_FOLDER = new RegExp(`^task-${UUID}(?:-\\d+)?$`, 'i');

const EARLIEST_MS = Date.UTC(2000, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);

/** True for an epoch time in milliseconds or seconds, as a number or in digits. */
function isTime(value: string): boolean {
  if (!/^\d{9,13}(?:\.\d+)?$/.test(value)) return false;
  const n = Number(value);
  const ms = n < 1e12 ? n * 1000 : n;
  return ms >= EARLIEST_MS && ms <= LATEST_MS;
}

/** Every word is a product word. `numbers` also allows one short number (`SEV_040_HIGH`, `BLOCKED_12`). */
function isProductLabel(value: string, numbers: boolean): boolean {
  // The character check comes first: splitting would otherwise skip over a name in another script.
  if (!/^[a-z0-9 _()&/-]+$/i.test(value)) return false;
  const words = value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const unknown = words.filter((w) => !PRODUCT_WORDS.has(w));
  return words.length > unknown.length && (unknown.length === 0 || (numbers && unknown.length === 1 && /^\d{1,3}$/.test(unknown[0])));
}

class Redactor {
  private readonly standIns = new Map<string, Map<string, number>>();

  /** The number standing for a value; the same for the same value, whatever its case. */
  private numberOf(kind: string, value: string): number {
    let known = this.standIns.get(kind);
    if (!known) this.standIns.set(kind, (known = new Map()));
    const key = value.trim().toLowerCase();
    const n = known.get(key) ?? known.size + 1;
    known.set(key, n);
    return n;
  }

  private standIn(kind: StandInKind, value: string): string {
    return `${kind}-${String(this.numberOf(kind, value)).padStart(3, '0')}`;
  }

  private knows(kind: StandInKind, value: string): boolean {
    return this.standIns.get(kind)?.has(value.trim().toLowerCase()) ?? false;
  }

  /** The value holds a host, user, domain or endpoint id seen anywhere in the capture. */
  private holdsIdentifier(value: string): boolean {
    const text = value.toLowerCase();
    return (['host', 'user', 'domain', 'endpoint'] as const).some((kind) =>
      [...(this.standIns.get(kind)?.keys() ?? [])].some((known) => {
        const escaped = known.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return known !== '' && new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text);
      }));
  }

  private host(value: string): string {
    const short = shortHostname(value);
    const name = this.standIn('host', short);
    const suffix = value.trim().slice(short.length + 1);
    if (!suffix) return name;
    this.standIn('domain', suffix);
    return `${name}.example.test`;
  }

  private user(value: string): string {
    const slash = value.indexOf('\\');
    if (slash >= 0) return `${this.standIn('domain', value.slice(0, slash))}\\${this.standIn('user', value.slice(slash + 1))}`;
    const at = value.lastIndexOf('@');
    if (at >= 0) return `${this.standIn('user', value.slice(0, at))}@${this.standIn('domain', value.slice(at + 1))}`;
    return this.standIn('user', value);
  }

  private file(name: string): string {
    if (KNOWN_FILES.has(name.toLowerCase())) return name;
    const test = TEST_FILE.exec(name);
    if (test) return `${test[1]}${test[2] ? `-${this.standIn('variant', test[2])}` : ''}${test[3] ?? ''}`;
    return `${this.standIn('file', name)}${KEPT_EXTENSION.exec(name)?.[0].toLowerCase() ?? ''}`;
  }

  private folder(name: string, parent: string): string {
    const lower = name.toLowerCase();
    if (USER_FOLDERS.has(parent) && !SHARED_PROFILES.has(lower)) return this.standIn('user', name);
    if (name === '' || STANDARD_FOLDERS.has(lower) || TASK_FOLDER.test(name)) return name;
    if (/^(?:[a-z]:|[.?]|harddiskvolume\d{1,3})$/i.test(name)) return name;
    if (this.knows('host', shortHostname(name))) return this.standIn('host', shortHostname(name));
    for (const kind of ['user', 'domain'] as const) if (this.knows(kind, name)) return this.standIn(kind, name);
    return this.standIn('dir', name);
  }

  /** A path or a bare file name: the last part is the file, the others are folders. */
  private path(value: string): string {
    const parts = value.split(/([\\/])/);
    let parent = '';
    return parts.map((part, i) => {
      if (i % 2 === 1) return part; // the separator
      if (i === parts.length - 1) {
        if (part === '') return '';
        // A path may end in the profile folder itself.
        return USER_FOLDERS.has(parent) ? this.folder(part, parent) : this.file(part);
      }
      const kept = this.folder(part, parent);
      parent = part.toLowerCase();
      return kept;
    }).join('');
  }

  private scalar(rule: Rule, raw: string | number): string | number {
    const value = String(raw);
    if (value.trim() === '') return '';
    switch (rule) {
      case 'number': {
        // The type is kept: whether ids are numbers or strings is one of the questions.
        const n = this.numberOf('number', value);
        return typeof raw === 'number' ? n : String(n);
      }
      case 'time': return isTime(value) ? raw : REMOVED;
      // Major and minor only: four parts can't be told from an IP address.
      case 'version': return /^\d{1,2}\.\d{1,2}(?=\.\d+(?:\.\d+)?$|$)/.exec(value)?.[0] ?? REMOVED;
      case 'technique': return /^TA?\d{4}(?:\.\d{3})?(?![\w.])/.exec(value)?.[0] ?? REMOVED;
      case 'enum': return isProductLabel(value, true) ? value : this.standIn('unknown', value);
      case 'title': return isProductLabel(value, false) && !this.holdsIdentifier(value) ? value : REMOVED;
      case 'path': return this.path(value);
      case 'host': return this.host(value);
      case 'user': return this.user(value);
      case 'removed': return REMOVED;
      default: return this.standIn(rule, value);
    }
  }

  private value(rule: Rule, raw: unknown): unknown {
    if (raw === null || raw === undefined) return null;
    if (Array.isArray(raw)) return raw.map((item) => this.value(rule, item));
    if (typeof raw === 'string' || typeof raw === 'number') return this.scalar(rule, raw);
    return REMOVED;
  }

  record(raw: unknown): CortexRawAlert {
    const out: CortexRawAlert = {};
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw)) {
      const rule = FIELDS.get(key);
      if (rule) out[key] = this.value(rule, value);
      else if (key === 'events') out.events = Array.isArray(value) ? value.map((e) => this.record(e)) : null;
    }
    return out;
  }
}

/**
 * The alerts of a capture with every identifying value replaced or dropped.
 * Pass all of them at once: stand-ins are only the same within one call.
 */
export function redactCortexCapture(alerts: CortexRawAlert[]): CortexRawAlert[] {
  const redactor = new Redactor();
  // Twice: the first run learns every host and user, so that the second also
  // knows them in the paths of earlier alerts.
  alerts.forEach((alert) => redactor.record(alert));
  return alerts.map((alert) => redactor.record(alert));
}

/** Names of the alerts' fields that the redaction drops: for the terminal of whoever runs the capture, never the output. */
export function droppedFieldNames(alerts: CortexRawAlert[]): string[] {
  const records = alerts.flatMap((alert) => [alert, ...(Array.isArray(alert?.events) ? (alert.events as unknown[]) : [])]);
  const names = records.flatMap((r) => (typeof r === 'object' && r !== null && !Array.isArray(r) ? Object.keys(r) : []));
  return [...new Set(names)].filter((name) => name !== 'events' && !FIELDS.has(name)).sort();
}
