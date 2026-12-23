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
//    and Achilles' own names; every other part becomes a stand-in. A name known
//    from an identifier field is replaced even when it is on one of these lists.
//  - Labels (source, action, title...) are kept only when every word is a known
//    product word.
//
// When a capture shows that something useful was removed, add the exact word,
// folder or field here. Never loosen a rule.

import { normalizeTechniqueId } from '../../../data/techniqueAliases.js';
import { shortHostname } from '../../edr/agent-kill-evidence.js';
import { EVIDENCE_FILE_FIELDS } from '../normalize.js';
import type { CortexRawAlert } from '../../../types/cortex.js';

/** What stands where a value was removed, so that the reader sees there was one. */
export const REMOVED = '[removed]';

type StandInKind = 'host' | 'user' | 'domain' | 'ip' | 'mac' | 'sid' | 'endpoint' | 'dir' | 'file' | 'variant' | 'unknown';
type Rule = StandInKind | 'number' | 'enum' | 'label' | 'title' | 'time' | 'version' | 'technique' | 'path' | 'removed';

/** The only fields that reach the output, with what may be left of their values. */
const FIELDS: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['alert_id', 'number'], ['case_id', 'number'],
  ['source', 'enum'], ['action', 'enum'], ['action_pretty', 'label'], ['category', 'label'], ['severity', 'label'],
  ['resolution_status', 'label'], ['event_type', 'label'], ['agent_os_type', 'label'],
  ['name', 'title'], ['description', 'removed'],
  ['detection_timestamp', 'time'], ['local_insert_ts', 'time'], ['last_modified_ts', 'time'],
  ['creation_time', 'time'], ['server_creation_time', 'time'], ['event_timestamp', 'time'],
  ['agent_version', 'version'],
  ['mitre_technique_id_and_name', 'technique'], ['mitre_tactic_id_and_name', 'technique'],
  // The host field transformCortexAlert reads, first.
  ['host_name', 'host'], ['agent_hostname', 'host'], ['agent_fqdn', 'host'], ['action_external_hostname', 'host'],
  ['endpoint_id', 'endpoint'],
  ['user_name', 'user'], ['actor_effective_username', 'user'], ['causality_actor_effective_username', 'user'],
  ['os_actor_effective_username', 'user'], ['actor_primary_username', 'user'],
  ['actor_primary_user_sid', 'sid'], ['causality_actor_primary_user_sid', 'sid'], ['os_actor_primary_user_sid', 'sid'],
  ['agent_device_domain', 'domain'], ['dns_query_name', 'domain'],
  ['host_ip', 'ip'], ['host_ip_list', 'ip'], ['agent_ip_addresses', 'ip'], ['agent_ip_addresses_v6', 'ip'],
  ['action_local_ip', 'ip'], ['action_remote_ip', 'ip'],
  ['mac', 'mac'], ['mac_addresses', 'mac'],
  ...EVIDENCE_FILE_FIELDS.flatMap((f): [string, Rule][] => [[f.name, 'path'], [f.path, 'path']]),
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

/** Words of the statuses, scopes and platforms of the posture reads: a list of its own, so that alert labels stay as strict as they are. */
const POSTURE_WORDS: ReadonlySet<string> = new Set((
  'agent os windows linux macos mac android ios chromeos chrome '
  + 'connected disconnected lost uninstalled protected partially unprotected up to out of date outdated '
  + 'isolated unisolated pending isolation cancellation enabled disabled active inactive global profile unknown'
).split(' '));

/**
 * Folders every system has, under the folder each belongs in; `drive` and `/` are
 * the top, `profile` is the folder of a person. Kept wherever they stand, except
 * when a host, user or other known name is spelled the same: then only here.
 */
const FOLDERS_IN: Readonly<Record<string, readonly string[]>> = {
  drive: ['windows', 'program files', 'program files (x86)', 'programdata', 'users', 'documents and settings', 'temp', '$recycle.bin', 'f0', 'device'],
  '/': [
    'users', 'usr', 'bin', 'sbin', 'lib', 'lib64', 'etc', 'var', 'opt', 'home', 'root', 'dev', 'proc', 'run', 'tmp', 'library', 'applications', 'private',
  ],
  windows: ['system32', 'syswow64', 'winsxs', 'temp', 'fonts', 'tasks', 'start menu'],
  system32: ['windowspowershell', 'wbem', 'drivers', 'tasks'],
  syswow64: ['windowspowershell', 'wbem', 'drivers', 'tasks'],
  windowspowershell: ['v1.0'],
  users: ['public', 'default'],
  'documents and settings': ['public', 'default'],
  profile: ['appdata', 'desktop', 'documents', 'downloads'],
  appdata: ['local', 'locallow', 'roaming'],
  local: ['temp', 'microsoft', 'programs', 'bin', 'sbin', 'lib', 'etc'],
  locallow: ['microsoft'],
  roaming: ['microsoft'],
  programdata: ['microsoft'],
  microsoft: ['windows'],
  'start menu': ['programs'],
  programs: ['startup'],
  usr: ['bin', 'sbin', 'lib', 'lib64', 'local'],
  var: ['tmp', 'run', 'lib'],
  private: ['tmp', 'var', 'etc'],
  opt: ['f0'],
  tmp: ['f0'],
};
const STANDARD_FOLDERS: ReadonlySet<string> = new Set(Object.values(FOLDERS_IN).flat());
const DRIVE = /^(?:[a-z]:|harddiskvolume\d{1,3})$/i;
/** Below `\Device\`, a network path: the server follows. */
const NETWORK_DEVICES: ReadonlySet<string> = new Set(['mup', 'lanmanredirector']);
/** `\\?\`, `\\.\` and `\??\`. */
const DEVICE_PREFIX = /^(?:\?{1,2}|\.)$/;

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
const TEST_FILE = new RegExp(`^((${UUID})(?:-(t\\d{4}(?:\\.\\d{3})?|ch-[a-z][a-z0-9]{1,2}-\\d{3}))?)(?:-([a-z0-9_-]+))?(\\.exe)?$`, 'i');
/** The agent's folder for a run: `task-<id>-<random number>`. */
const TASK_FOLDER = new RegExp(`^task-(${UUID})(?:-\\d+)?$`, 'i');

const EARLIEST_MS = Date.UTC(2000, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);

/** True for an epoch time in milliseconds or seconds, as a number or in digits. */
function isTime(value: string): boolean {
  if (!/^\d{9,13}(?:\.\d+)?$/.test(value)) return false;
  const n = Number(value);
  const ms = n < 1e12 ? n * 1000 : n;
  return ms >= EARLIEST_MS && ms <= LATEST_MS;
}

const wordsOf = (value: string): string[] => value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Every word is a product word. `numbers` also allows one short number (`SEV_040_HIGH`, `BLOCKED_12`). */
function isProductLabel(value: string, numbers: boolean, known = PRODUCT_WORDS): boolean {
  // The character check comes first: splitting would otherwise skip over a name in another script.
  if (!/^[a-z0-9 _()&/-]+$/i.test(value)) return false;
  const words = wordsOf(value);
  const unknown = words.filter((w) => !known.has(w));
  return words.length > unknown.length && (unknown.length === 0 || (numbers && unknown.length === 1 && /^\d{1,3}$/.test(unknown[0])));
}

/** No label of the product is longer; also bounds the comparison with the known names. */
const MAX_LABEL_WORDS = 20;

/** Kinds that name someone or something of the organization. */
const IDENTIFIER_KINDS = ['host', 'user', 'domain', 'endpoint', 'ip', 'sid', 'mac'] as const;

class Redactor {
  private readonly standIns = new Map<string, Map<string, number>>();
  /** The words of every known identifier, joined by spaces. */
  private readonly identifierWords = new Set<string>();

  /** While `learning`, only stand-ins are collected: the known names are incomplete, so comparing with them is of no use. */
  constructor(public learning = true) {}

  /** The number standing for a value; the same for the same value, whatever its case. */
  private numberOf(kind: string, value: string): number {
    let known = this.standIns.get(kind);
    if (!known) this.standIns.set(kind, (known = new Map()));
    const key = value.trim().toLowerCase();
    const n = known.get(key) ?? known.size + 1;
    if (!known.has(key)) {
      known.set(key, n);
      if ((IDENTIFIER_KINDS as readonly string[]).includes(kind)) this.identifierWords.add(wordsOf(key).join(' '));
    }
    return n;
  }

  private standIn(kind: StandInKind, value: string): string {
    return `${kind}-${String(this.numberOf(kind, value)).padStart(3, '0')}`;
  }

  private knows(kind: StandInKind, value: string): boolean {
    return this.standIns.get(kind)?.has(value.trim().toLowerCase()) ?? false;
  }

  /** The stand-in of a whole value that is a known identifier of any kind, else null. */
  private known(value: string): string | null {
    const short = shortHostname(value);
    if (short !== '' && this.knows('host', short)) return this.standIn('host', short);
    const kind = IDENTIFIER_KINDS.find((k) => this.knows(k, value));
    return kind ? this.standIn(kind, value) : null;
  }

  /** Cortex writes ids without dashes, so a UUID is looked up both ways. */
  private knownUuid(uuid: string): boolean {
    return this.known(uuid) !== null || this.known(uuid.replaceAll('-', '')) !== null;
  }

  /** A run of the label's words is the name of a host, user, domain... seen anywhere in the capture. */
  private holdsIdentifier(value: string): boolean {
    if (this.learning) return false;
    const words = wordsOf(value);
    if (words.length > MAX_LABEL_WORDS) return true;
    return words.some((_, from) => words.slice(from).some((__, n) => this.identifierWords.has(words.slice(from, from + n + 1).join(' '))));
  }

  private host(value: string): string {
    // A server given by address: its first number is not a name.
    if (/^\s*\d+(?:\.\d+){3}\s*$/.test(value)) return this.standIn('ip', value);
    const short = shortHostname(value);
    const name = this.standIn('host', short);
    const suffix = value.trim().slice(short.length + 1);
    if (!suffix) return name;
    this.domain(suffix);
    return `${name}.example.test`;
  }

  private domain(value: string): string {
    const standIn = this.standIn('domain', value);
    // Its short name is learned too: that is how it appears in `DOMAIN\user` and in folders.
    const short = shortHostname(value);
    if (short) this.standIn('domain', short);
    return standIn;
  }

  private user(value: string): string {
    const slash = value.indexOf('\\');
    if (slash >= 0) return `${this.domain(value.slice(0, slash))}\\${this.standIn('user', value.slice(slash + 1))}`;
    const at = value.lastIndexOf('@');
    if (at >= 0) return `${this.standIn('user', value.slice(0, at))}@${this.domain(value.slice(at + 1))}`;
    return this.standIn('user', value);
  }

  private file(name: string): string {
    const standIn = () => `${this.standIn('file', name)}${KEPT_EXTENSION.exec(name)?.[0].toLowerCase() ?? ''}`;
    // Known names first: a host may be called `powershell`.
    if (this.known(name) || this.known(name.replace(/\.[^.]*$/, ''))) return standIn();
    if (KNOWN_FILES.has(name.toLowerCase())) return name;
    const [, kept, uuid, control, variant, exe] = TEST_FILE.exec(name) ?? [];
    if (!kept || this.knownUuid(uuid) || (control && this.known(control))) return standIn();
    return `${kept}${variant ? `-${this.standIn('variant', variant)}` : ''}${exe ?? ''}`;
  }

  /** A folder's name in the output, and its place for the folder below it (a key of FOLDERS_IN, or nothing). */
  private folder(name: string, parent: string, place: string): { out: string; place: string } {
    const lower = name.toLowerCase();
    if (DRIVE.test(name)) return { out: name, place: 'drive' };
    if (USER_FOLDERS.has(parent) && !SHARED_PROFILES.has(lower)) return { out: this.standIn('user', name), place: 'profile' };
    const belongs = FOLDERS_IN[place]?.includes(lower) ?? false;
    // Known names first, so that a list keeps none of them outside its place.
    const known = belongs ? null : this.known(name);
    if (known) return { out: known, place: '' };
    if (STANDARD_FOLDERS.has(lower)) {
      const below = SHARED_PROFILES.has(lower) ? 'profile' : lower;
      return { out: name, place: belongs ? below : '' };
    }
    const task = TASK_FOLDER.exec(name);
    return { out: task && !this.knownUuid(task[1]) ? name : this.standIn('dir', name), place: '' };
  }

  /** A path or a bare file name: the last part is the file, the others are folders, and a network path starts with a host. */
  private path(raw: string): string {
    const lead = /^[\s"'`]*/.exec(raw)?.[0] ?? '';
    const value = raw.slice(lead.length);
    const parts = value.split(/([\\/])/);
    let parent = '';
    let place = value.startsWith('/') ? '/' : value.startsWith('\\') ? 'drive' : '';
    let serverNext = /^[\\/]{2}/.test(value);
    return lead + parts.map((part, i) => {
      // Separators, and the nothing between two of them: `C:\\\\Users` is `C:\\Users`.
      if (i % 2 === 1 || part === '') return part;
      const lower = part.toLowerCase();
      const above = parent;
      parent = lower;
      if (serverNext && DEVICE_PREFIX.test(part) || above === '' && part === '??') {
        serverNext = false;
        return part;
      }
      if (DEVICE_PREFIX.test(above) && lower === 'unc' || above === 'device' && NETWORK_DEVICES.has(lower)) {
        serverNext = true;
        return part;
      }
      // `\Device\Mup\;LanmanRedirector\;Z:0001\server`: the session comes before the server.
      if (serverNext && part.startsWith(';')) return this.standIn('dir', part);
      if (serverNext && !DRIVE.test(part)) {
        serverNext = false;
        place = '';
        return this.host(part);
      }
      serverNext = false;
      // `file://server/...`
      if (/^[a-z][a-z0-9+.-]+:$/i.test(part)) {
        serverNext = true;
        return this.standIn('dir', part);
      }
      // A path may end in the profile folder itself.
      if (i === parts.length - 1 && !USER_FOLDERS.has(above)) return this.file(part);
      const folder = this.folder(part, above, place);
      place = folder.place;
      return folder.out;
    }).join('');
  }

  /** The id as the normalizer reads it. `T1059 - PowerShell` keeps its form, not its name. */
  private technique(value: string): string {
    const id = normalizeTechniqueId(value) ?? /^\s*(TA\d{4})\b/i.exec(value)?.[1].toUpperCase();
    if (!id) return REMOVED;
    return value.trim().slice(id.length).startsWith(' - ') ? `${id} - ${REMOVED}` : id;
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
      case 'technique': return this.technique(value);
      // `source` and `action` are not compared with the known names: the
      // verdict rests on them, so they have to stay readable, and a value made
      // of product words alone says nothing about the host that shares one.
      case 'enum': return isProductLabel(value, true) ? value : this.standIn('unknown', value);
      case 'label': return isProductLabel(value, true) && !this.holdsIdentifier(value) ? value : this.standIn('unknown', value);
      case 'title': return isProductLabel(value, false) && !this.holdsIdentifier(value) ? value : REMOVED;
      case 'path': return this.path(value);
      case 'host': return this.host(value);
      case 'user': return this.user(value);
      case 'domain': return this.domain(value);
      case 'removed': return REMOVED;
      default: return this.standIn(rule, value);
    }
  }

  /** A status, scope or platform of a posture read. */
  state(raw: unknown): string {
    if (typeof raw === 'boolean') return String(raw);
    if (typeof raw !== 'string' && typeof raw !== 'number') return REMOVED;
    const value = String(raw);
    return isProductLabel(value, false, POSTURE_WORDS) ? value : this.standIn('unknown', value);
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
  redactor.learning = false;
  return alerts.map((alert) => redactor.record(alert));
}

/** Redacts the status values of one capture's posture reads. Its stand-ins are numbered apart from those of the alerts. */
export class PostureStates {
  private readonly redactor = new Redactor(false);

  show(raw: unknown): string {
    return this.redactor.state(raw);
  }
}

/** Names of the alerts' fields that the redaction drops: for the terminal of whoever runs the capture, never the output. */
export function droppedFieldNames(alerts: CortexRawAlert[]): string[] {
  const records = alerts.flatMap((alert) => [alert, ...(Array.isArray(alert?.events) ? (alert.events as unknown[]) : [])]);
  const names = records.flatMap((r) => (typeof r === 'object' && r !== null && !Array.isArray(r) ? Object.keys(r) : []));
  return [...new Set(names)].filter((name) => name !== 'events' && !FIELDS.has(name)).sort();
}
