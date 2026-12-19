// Stand-ins: host names, user names, tenant ids and email addresses are
// replaced before a pack leaves the install, and put back for display.
//
// A name enters the table from a structured field (the task's host, an alert's
// hosts, a caller's list) or from a pattern in the text (a user profile path,
// `DOMAIN\account`, an email address). Numbering follows the order names are
// added, so the same evidence always gives the same text, and so the same hash.
//
// Patterns are best effort in both directions: a name no field and no pattern
// gives is sent as it is, and a pattern can take an ordinary word for a name.

export type StandInKind = 'HOST' | 'DOMAIN' | 'USER' | 'TENANT' | 'EMAIL';

/** Profile folders and accounts that name no person. */
const NOT_A_PERSON = new Set([
  'public', 'default', 'default user', 'all users', 'defaultapppool', 'shared',
  'administrator', 'system', 'root', 'fortika-test', 'local service', 'network service',
]);

/** Domain suffixes that name no organization: adding one would replace an ordinary word everywhere. */
const NOT_A_SUFFIX = new Set(['local', 'lan', 'home', 'internal', 'localdomain', 'localhost', 'test', 'example', 'invalid']);

/**
 * What stands left of a backslash without being an account's domain: built-in
 * authorities, registry hives, and folder names a relative path starts with.
 */
const NOT_A_DOMAIN = new Set([
  'nt authority', 'nt service', 'builtin', 'workgroup', 'authority', 'service',
  'hklm', 'hkcu', 'hkcr', 'hku', 'hkcc', 'sam', 'security', 'software', 'system', 'registry', 'machine', 'user',
  'temp', 'tmp', 'windows', 'winnt', 'system32', 'syswow64', 'programdata', 'appdata', 'users', 'local', 'roaming',
  'desktop', 'documents', 'downloads', 'public', 'microsoft', 'program', 'files', 'device', 'global', 'root', 'f0',
]);

/** An "account" that ends like a file is a file: `TOOLS\p.exe` is a path. */
const FILE_ENDING = /\.(?:exe|dll|sys|ps1|psm1|bat|cmd|vbs|js|msi|lnk|txt|log|json|xml|ya?ml|ini|cfg|dat|db|tmp|zip|7z|py|sh|go|bin|key|pem)$/i;

/** A value shorter than this is too likely an ordinary word to replace everywhere. */
const MIN_LENGTH = 3;
/** Nothing longer is a name; it also bounds how much a replacement can shorten a text. */
export const MAX_NAME_LENGTH = 255;

/** A name: letters, digits, `_`, `$`, `-`, with single dots inside (`j.smith`), never a dot at the end. */
const NAME = '[A-Za-z0-9_$-]{1,64}(?:\\.[A-Za-z0-9_$-]{1,64}){0,4}';

const USER_PATH_PATTERNS = [
  // `C:\Users\<name>\`: up to the next backslash, so a name with a space is whole.
  /[A-Za-z]:\\{1,2}Users\\{1,2}([^\\/:*?"<>|\r\n]{1,64}?)\\/gi,
  // The same folder at the end of a path: the name stops at the first character a name cannot hold.
  new RegExp(`[A-Za-z]:\\\\{1,2}Users\\\\{1,2}(${NAME})`, 'gi'),
  new RegExp(`/home/(${NAME})`, 'g'),
  new RegExp(`/Users/(${NAME})`, 'gi'),
];

/**
 * `CORP\j.smith`: a domain, a backslash, an account. Never after a path
 * character, so `bin\tool.exe` and `C:\F0\x.exe` are left alone. A lower-case
 * left side counts only when it is a name already known (`ws1\jsmith`).
 */
const DOMAIN_ACCOUNT_PATTERN = /(?<![\\/:%\w.-])([A-Za-z][A-Za-z0-9-]{1,14})\\([A-Za-z0-9._$-]{1,64})(?![\\\w])/g;

/** Starts only where an address can start, so a long run of letters is read once. */
const EMAIL_PATTERN = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g;

/** Text that already looks like a stand-in, before any replacement. */
const STAND_IN_SHAPE = '(?:HOST|DOMAIN|USER|TENANT|EMAIL)-\\d+';
const IS_STAND_IN_SHAPE = new RegExp(`^${STAND_IN_SHAPE}$`);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class StandIns {
  /** Lower-cased real value → stand-in. */
  private readonly byValue = new Map<string, string>();
  /** Stand-in → the real value as first seen. */
  private readonly byStandIn = new Map<string, string>();
  /** Lower-cased hosts, domains and first labels of domains (`corp` of `corp.example.com`): what an account can belong to. */
  private readonly accountOwners = new Set<string>();
  private readonly counts: Record<StandInKind, number> = { HOST: 0, DOMAIN: 0, USER: 0, TENANT: 0, EMAIL: 0 };
  private pattern: RegExp | null = null;

  private add(kind: StandInKind, raw: string): void {
    const value = raw.trim().replace(/\.+$/, '');
    if (value.length < MIN_LENGTH || value.length > MAX_NAME_LENGTH) return;
    const key = value.toLowerCase();
    if (this.byValue.has(key)) return;
    const standIn = `${kind}-${++this.counts[kind]}`;
    this.byValue.set(key, standIn);
    this.byStandIn.set(standIn, value);
    if (kind === 'HOST' || kind === 'DOMAIN') this.accountOwners.add(key);
    this.pattern = null;
  }

  /**
   * `ws1.corp.example.com` adds `ws1` as a host, and `corp.example.com` and
   * `example.com` as domains, so another host of the organization is covered.
   */
  addHost(raw: string | null | undefined): void {
    if (typeof raw !== 'string') return;
    const labels = raw.trim().replace(/\.+$/, '').split('.');
    if (labels.some((l) => l === '')) { this.add('HOST', raw); return; }
    this.add('HOST', labels[0]);
    if (labels.length < 2) return;
    this.accountOwners.add(labels[1].toLowerCase());
    if (labels.length === 2) {
      // One label after the host: an organization's short domain, or a suffix like `.local`.
      if (!NOT_A_SUFFIX.has(labels[1].toLowerCase())) this.add('DOMAIN', labels[1]);
      return;
    }
    for (let i = 1; i <= labels.length - 2; i++) this.add('DOMAIN', labels.slice(i).join('.'));
  }

  addUser(raw: string | null | undefined): void {
    if (typeof raw !== 'string') return;
    const value = raw.trim();
    if (NOT_A_PERSON.has(value.toLowerCase())) return;
    this.add('USER', value);
    // `Ana Ruiz`: a log names a person by one of the two as well.
    const words = value.split(' ');
    if (words.length >= 2 && words.length <= 3 && words.every((w) => /^\p{Lu}/u.test(w))) {
      for (const w of words) this.add('USER', w);
    }
  }

  addTenant(raw: string | null | undefined): void {
    if (typeof raw === 'string') this.add('TENANT', raw);
  }

  /** Learn the user names, account domains and email addresses a text holds. */
  learn(text: string): void {
    for (const re of USER_PATH_PATTERNS) {
      for (const m of text.matchAll(re)) this.addUser(m[1]);
    }
    for (const m of text.matchAll(DOMAIN_ACCOUNT_PATTERN)) {
      const left = m[1].toLowerCase();
      if (NOT_A_DOMAIN.has(left) || FILE_ENDING.test(m[2])) continue;
      // A user's name left of a backslash is a folder (`Ana Ruiz\Desktop`), not a domain.
      if (!this.accountOwners.has(left) && m[1] !== m[1].toUpperCase()) continue;
      this.add('DOMAIN', m[1]);
      this.addUser(m[2]);
    }
    for (const m of text.matchAll(EMAIL_PATTERN)) this.add('EMAIL', m[0]);
  }

  private compiled(): RegExp {
    if (this.pattern) return this.pattern;
    // Longest first, so an email address goes before the user name inside it.
    const values = [...this.byValue.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
    // Known values first: a host really named HOST-1 is a name, not a stand-in's shape.
    const alternatives = [...values.map(escapeRegExp), STAND_IN_SHAPE];
    // Letters and digits bound a name; `_` and `-` do not, so `jsmith_notes.txt` is covered.
    this.pattern = new RegExp(`(?<![A-Za-z0-9])(?:${alternatives.join('|')})(?![A-Za-z0-9])`, 'gi');
    return this.pattern;
  }

  /**
   * Replace every known name. Text that already has a stand-in's shape
   * (`USER-1` printed by the test itself) is rewritten as `USER_1`, so putting
   * names back can never turn the test's own words into a real name.
   */
  apply(text: string): string {
    return text.replace(this.compiled(), (m) => {
      const standIn = this.byValue.get(m.toLowerCase());
      if (standIn) return standIn;
      return IS_STAND_IN_SHAPE.test(m) ? m.replace('-', '_') : m;
    });
  }

  /** Stand-in → real value, for putting names back when a reading is shown. */
  table(): Record<string, string> {
    return Object.fromEntries(this.byStandIn);
  }
}

// Bounded as `apply()` bounds a name: by anything but a letter or a digit, so `USER-1_notes.txt` is restored
// like `USER-1 notes`. `\b` would not do: `_` is a word character.
const STAND_IN_PATTERN = new RegExp(`(?<![A-Za-z0-9])${STAND_IN_SHAPE}(?![A-Za-z0-9])`, 'g');

/** Put the real names back into a text that came from the model. */
export function restoreNames(text: string, table: Record<string, string>): string {
  return text.replace(STAND_IN_PATTERN, (m) => (Object.hasOwn(table, m) ? table[m] : m));
}
