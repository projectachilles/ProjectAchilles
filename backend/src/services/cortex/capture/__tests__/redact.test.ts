import { describe, it, expect } from 'vitest';
import { droppedFieldNames, redactCortexCapture } from '../redact.js';
import { EVIDENCE_FILE_FIELDS, transformCortexAlert } from '../../normalize.js';

const UUID = '11111111-2222-4333-8444-555555555555';
const TASK = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const STAGE = `${UUID}-T1059.001.exe`;

/** Every planted identifier; none may appear anywhere in the output. */
const PLANTED = [
  'win-host-01', 'corp', 'jane', 'acme', '10.20.30.40', 'fe80', '2a01', 'S-1-5-21', 'ep-secret', 'EXAMPLE-SECRET',
  'fileserver', 'payroll', 'intranet',
];

const planted = {
  alert_id: 700123,
  case_id: '4455',
  detection_timestamp: 1798000000000,
  local_insert_ts: 1798000060000,
  name: 'Payroll upload blocked on WIN-HOST-01 (https://intranet.acme.example/x)',
  description: 'User jane@acme.example ran a file on WIN-HOST-01',
  category: 'Malware',
  severity: 'SEV_040_HIGH',
  source: 'XDR Agent',
  action: 'BLOCKED',
  action_pretty: 'Prevented (Blocked)',
  resolution_status: 'STATUS_010_NEW',
  host_name: 'WIN-HOST-01.corp.example',
  endpoint_id: 'ep-secret-01',
  host_ip: ['10.20.30.40', ['fe80::1c2d:3e4f:5a6b:7c8d']],
  user_name: 'CORP\\jane',
  actor_primary_user_sid: 'S-1-5-21-1-2-3-1001',
  mitre_technique_id_and_name: ['T1059.001 - PowerShell for acme'],
  actor_process_image_name: ['powershell.exe'],
  actor_process_image_path: ['C:\\Users\\jane\\AppData\\Local\\Temp\\payroll.exe'],
  actor_process_command_line: ['cmd.exe /c EXAMPLE-SECRET'],
  causality_actor_process_image_name: [STAGE],
  causality_actor_process_image_path: [`C:\\F0\\task-${TASK}-123456\\${STAGE}`],
  action_file_path: ['\\\\fileserver\\WIN-HOST-01\\acme.docx'],
  vendor_added_field: 'acme',
  nested: { host_name: 'WIN-HOST-01', deep: [{ user: 'jane' }] },
  events: [
    null,
    'jane',
    {
      host_name: 'win-host-01',
      user_name: 'jane@acme.example',
      action_remote_ip: '2a01:4b00:1::7',
      action_process_image_path: 'c:\\users\\jane\\win-host-01\\fe80::1\\jane@acme.example\\corp\\jane\\cmd.exe',
      action_process_image_command_line: 'cmd.exe /c EXAMPLE-SECRET',
      actor_process_image_name: { text: 'jane' },
      other: ['10.20.30.40'],
    },
  ],
};

const one = (alert: Record<string, unknown>) => redactCortexCapture([alert])[0];

describe('redactCortexCapture', () => {
  it('lets no planted identifier through, at any depth', () => {
    const text = JSON.stringify(redactCortexCapture([planted])).toLowerCase();
    for (const value of PLANTED) expect(text).not.toContain(value.toLowerCase());
    expect(text).not.toContain('700123');
    expect(text).not.toContain('4455');
  });

  it('gives the same host and user the same stand-in, across alerts, forms and paths', () => {
    const [a, b, c] = redactCortexCapture([
      { actor_process_image_path: 'C:\\Users\\Jane\\win-host-01\\x.exe' },
      { host_name: 'WIN-HOST-01.corp.example', user_name: 'CORP\\jane' },
      { host_name: ['win-host-01', 'win-host-02'], user_name: 'jane@corp' },
    ]);
    expect(b.host_name).toBe('host-001.example.test');
    expect(c.host_name).toEqual(['host-001', 'host-002']);
    expect(a.actor_process_image_path).toBe('C:\\Users\\user-001\\host-001\\file-001.exe');
    expect(b.user_name).toBe('domain-002\\user-001');
    expect(c.user_name).toBe('user-001@domain-002');
  });

  it('keeps what the correlation reads', () => {
    const out = one(planted);
    expect(out).toMatchObject({
      source: 'XDR Agent',
      action: 'BLOCKED',
      action_pretty: 'Prevented (Blocked)',
      resolution_status: 'STATUS_010_NEW',
      severity: 'SEV_040_HIGH',
      category: 'Malware',
      detection_timestamp: 1798000000000,
      local_insert_ts: 1798000060000,
      mitre_technique_id_and_name: ['T1059.001 - [removed]'],
      actor_process_image_name: ['powershell.exe'],
      causality_actor_process_image_name: [STAGE],
      causality_actor_process_image_path: [`C:\\F0\\task-${TASK}-123456\\${STAGE}`],
    });
    expect((out.events as unknown[]).length).toBe(3);
  });

  it('is read by the normalizer like the original', () => {
    const before = transformCortexAlert(planted);
    const after = transformCortexAlert(one(planted));
    for (const key of ['source_type', 'prevention_action', 'status', 'severity', 'mitre_techniques', 'created_at'] as const) {
      expect(after?.[key]).toEqual(before?.[key]);
    }
    expect(after?.evidence_filenames).toContain(STAGE.toLowerCase());
  });

  it('drops a field that is not on the list, and every command line', () => {
    const out = one(planted);
    for (const key of ['vendor_added_field', 'nested', 'actor_process_command_line']) expect(out).not.toHaveProperty(key);
    expect(JSON.stringify(out)).not.toContain('command_line');
    expect(one(JSON.parse('{"__proto__": {"a": "jane"}, "constructor": "jane"}'))).toEqual({});
  });

  it('replaces free text, unless every word is a known product word', () => {
    expect(one({ name: 'WildFire Malware' }).name).toBe('WildFire Malware');
    expect(one({ name: 'Malware on jane' }).name).toBe('[removed]');
    expect(one({ name: 'Malware 10.20.30.40' }).name).toBe('[removed]');
    expect(one({ name: 'Malware 山田' }).name).toBe('[removed]');
    expect(one({ host_name: 'SECURITY.corp.example', name: 'Security Event' }).name).toBe('[removed]');
    expect(one({ description: 'Malware' }).description).toBe('[removed]');
  });

  it('gives an unknown source or action a stand-in, the same for the same value', () => {
    const [a, b, c] = redactCortexCapture([{ source: 'ACME-FW', action: 'BLOCKED_12' }, { source: 'acme-fw' }, { action: 'JANE' }]);
    expect(a).toEqual({ source: 'unknown-001', action: 'BLOCKED_12' });
    expect(b.source).toBe('unknown-001');
    expect(c.action).toBe('unknown-002');
    expect(one({ category: 'Malware 10.20.30.40' }).category).toBe('unknown-001');
    expect(one({ category: '10-20-30-40' }).category).toBe('unknown-001');
  });

  it('keeps Achilles file names, with a stand-in for what follows the control id', () => {
    const names = (n: string) => one({ action_file_name: n }).action_file_name;
    for (const kept of [`${UUID}.exe`, UUID, `${UUID}-T1059.exe`, `${UUID}-t1562.001`, `${UUID}-ch-iep-001.exe`, `${UUID}-CH-S1-001.exe`]) expect(names(kept)).toBe(kept);
    expect(names(`${UUID}-t1562.001-jane.exe`)).toBe(`${UUID}-t1562.001-variant-001.exe`);
    expect(names(`${UUID}-win-host-01.exe`)).toBe(`${UUID}-variant-001.exe`);
    for (const gone of [`${UUID}-10.20.30.40.exe`, `${UUID} jane.exe`, `${UUID}.exe:jane`]) {
      expect(names(gone)).toMatch(/^file-\d{3}(\.exe)?$/);
    }
  });

  it('replaces a value of the wrong kind', () => {
    expect(one({
      detection_timestamp: '10.20.30.40', mitre_technique_id_and_name: 'jane', host_name: { a: 'jane' }, agent_version: '10.20.30.40', name: 7,
    })).toEqual({
      detection_timestamp: '[removed]', mitre_technique_id_and_name: '[removed]', host_name: '[removed]', agent_version: '10.20', name: '[removed]',
    });
  });

  it('keeps ids as the type Cortex sent and survives items that are not alerts', () => {
    expect(redactCortexCapture([{ alert_id: 9001 }, { alert_id: '9002' }, { alert_id: '9001' }])).toEqual([
      { alert_id: 1 }, { alert_id: '2' }, { alert_id: '1' },
    ]);
    expect(redactCortexCapture([null, 'jane', ['jane']] as never)).toEqual([{}, {}, {}]);
  });
});

describe('droppedFieldNames', () => {
  it('names the fields left out, from alerts and events, without values', () => {
    expect(droppedFieldNames([{ host_name: 'a', hostname: 'jane', events: [{ new_field: 'x' }, null] }, null as never])).toEqual(['hostname', 'new_field']);
  });
});

describe('known names inside paths and labels', () => {
  const ENDPOINT = '9f8e7d6c-1111-4222-8333-444455556666';
  /** The path as redacted at the top level and in an event, with `known` in the same alert; both must agree. */
  const pathWith = (known: Record<string, unknown>, path: string) => {
    const out = one({ ...known, action_file_path: path, events: [{ ...known, action_file_path: path }] });
    expect((out.events as Record<string, unknown>[])[0].action_file_path).toBe(out.action_file_path);
    return out.action_file_path;
  };

  it.each([
    ['\\\\LIBRARY\\temp\\x.docx', '\\\\host-001\\temp\\file-001.docx'],
    ['//LIBRARY/temp/x.docx', '//host-001/temp/file-001.docx'],
    ['\\\\?\\UNC\\LIBRARY\\temp\\x.docx', '\\\\?\\UNC\\host-001\\temp\\file-001.docx'],
    ['\\Device\\Mup\\LIBRARY\\temp\\x.docx', '\\Device\\Mup\\host-001\\temp\\file-001.docx'],
    ['\\Device\\Mup\\;LanmanRedirector\\;Z:0001\\LIBRARY\\temp\\x.docx', '\\Device\\Mup\\dir-001\\dir-002\\host-001\\temp\\file-001.docx'],
    ['\\Device\\LanmanRedirector\\LIBRARY\\temp\\x.docx', '\\Device\\LanmanRedirector\\host-001\\temp\\file-001.docx'],
    ['  \\\\LIBRARY\\temp\\x.docx', '  \\\\host-001\\temp\\file-001.docx'],
    ['"\\\\LIBRARY\\temp\\x.docx', '"\\\\host-001\\temp\\file-001.docx'],
    [' \'//LIBRARY/temp/x.docx', ' \'//host-001/temp/file-001.docx'],
    ['"\\Device\\Mup\\LIBRARY\\temp\\x.docx', '"\\Device\\Mup\\host-001\\temp\\file-001.docx'],
    ['\\\\LIBRARY.corp.example\\temp\\x.docx', '\\\\host-001.example.test\\temp\\file-001.docx'],
    ['\\\\LIBRARY', '\\\\host-001'],
    ['file://LIBRARY/temp/x.docx', 'dir-001//host-001/temp/file-001.docx'],
    ['\\\\?\\C:\\Windows\\cmd.exe', '\\\\?\\C:\\Windows\\cmd.exe'],
    ['\\\\.\\C:\\Windows\\cmd.exe', '\\\\.\\C:\\Windows\\cmd.exe'],
  ])('takes the server of %s for a host nobody named before', (path, expected) => {
    expect(pathWith({}, path)).toBe(expected);
  });

  it('gives a server the stand-in of the host it is', () => {
    expect(pathWith({ host_name: ['FIRST', 'LIBRARY.corp.example'] }, '\\\\LIBRARY\\temp\\x.docx')).toBe('\\\\host-002\\temp\\file-001.docx');
  });

  it('never takes a known endpoint id for a test file or a run folder', () => {
    for (const known of [{ endpoint_id: ENDPOINT }, { endpoint_id: ENDPOINT.replaceAll('-', '') }]) {
      for (const path of [`C:\\F0\\${ENDPOINT}`, `C:\\F0\\${ENDPOINT}.exe`, `C:\\F0\\${ENDPOINT}-t1059.exe`, `C:\\${ENDPOINT}\\a.txt`, `C:\\F0\\task-${ENDPOINT}-12\\a.txt`]) {
        expect(pathWith(known, path)).not.toContain(ENDPOINT);
      }
    }
  });

  it('keeps a standard folder with the name of a user only where that folder belongs', () => {
    const user = { user_name: 'temp' };
    expect(pathWith(user, 'C:\\Windows\\Temp\\cmd.exe')).toBe('C:\\Windows\\Temp\\cmd.exe');
    expect(pathWith(user, 'C:\\Users\\x\\AppData\\Local\\Temp\\cmd.exe')).toBe('C:\\Users\\user-002\\AppData\\Local\\Temp\\cmd.exe');
    expect(pathWith(user, 'C:\\Users\\temp\\cmd.exe')).toBe('C:\\Users\\user-001\\cmd.exe');
    expect(pathWith(user, 'C:\\\\Users\\\\temp\\\\cmd.exe')).toBe('C:\\\\Users\\\\user-001\\\\cmd.exe');
    expect(pathWith(user, 'D:\\data\\temp\\cmd.exe')).toBe('D:\\dir-001\\user-001\\cmd.exe');
    expect(pathWith({ host_name: 'LIBRARY' }, '/Library/cmd.exe')).toBe('/Library/cmd.exe');
    expect(pathWith({ host_name: 'LIBRARY' }, 'C:\\Library\\cmd.exe')).toBe('C:\\host-001\\cmd.exe');
    expect(pathWith({}, 'D:\\data\\temp\\cmd.exe')).toBe('D:\\dir-001\\temp\\cmd.exe');
  });

  it.each([
    ['agent_device_domain', 'temp.local'], ['dns_query_name', 'temp.local'],
    ['user_name', 'jane@temp.local'], ['user_name', 'temp.local\\jane'], ['user_name', 'TEMP\\jane'], ['host_name', 'pc.temp.local'],
  ])('knows the short name of the domain in %s %s', (field, value) => {
    expect(pathWith({ [field]: value }, 'D:\\data\\temp\\x.exe')).toMatch(/^D:\\dir-001\\domain-00\d\\file-001\.exe$/);
    expect(pathWith({ [field]: value }, 'C:\\Windows\\Temp\\x.exe')).toBe('C:\\Windows\\Temp\\file-001.exe');
  });

  // Every kind of identifier, among them words on the redactor's own lists, in every position of a path.
  const IDENTIFIERS: [string, string][] = [
    ['host_name', 'zorg-pc'], ['host_name', 'LIBRARY'], ['host_name', 'powershell'], ['host_name', 'achilles-agent'],
    ['user_name', 'zed'], ['user_name', 'temp'], ['user_name', 'public'], ['user_name', 'curl'],
    ['agent_device_domain', 'ZORG'], ['agent_device_domain', 'microsoft'], ['endpoint_id', ENDPOINT], ['endpoint_id', 'f0'],
    ['host_ip', '10.20.30.40'], ['host_ip', 'fe80::1:2'], ['actor_primary_user_sid', 'S-1-5-21-1-2-3-1001'],
  ];
  const PATHS = [
    'X', 'X.exe', 'X.docx', 'X\\a.txt', 'C:\\data\\X', 'C:\\data\\X.exe', 'C:\\data\\X\\a.txt', 'C:\\data\\X\\b\\a.txt',
    'C:\\Users\\x\\X\\a.txt', 'C:\\\\data\\\\X\\\\a.txt', 'C:/data/X/a.txt', '/srv/X/a.txt', '/srv/X',
    '\\\\X\\s\\a.txt', '\\\\X', '\\\\s\\X\\a.txt', '\\\\?\\UNC\\X\\s\\a.txt', '\\\\?\\C:\\data\\X\\a.txt', '\\Device\\Mup\\X\\s\\a.txt',
    '\\Device\\Mup\\;LanmanRedirector\\;Z:0001\\X\\s\\a.txt', '\\Device\\LanmanRedirector\\X\\s\\a.txt', '\\Device\\LanmanRedirector\\;Z:0001\\X\\s\\a.txt',
    '  \\\\X\\s\\a.txt', '"\\\\X\\s\\a.txt', '"C:\\data\\X\\a.txt',
    `C:\\data\\${UUID}-X.exe`, `C:\\data\\${UUID}-t1059-X.exe`, `C:\\data\\task-X-12\\a.txt`, 'C:\\data\\a.exe:X', 'C:\\data\\a.exe X',
  ];
  const PATH_NAMES = EVIDENCE_FILE_FIELDS.flatMap((f) => [f.name, f.path]);

  it.each(IDENTIFIERS)('lets %s %s through in no path position', (field, id) => {
    for (const path of PATHS) {
      const planted = Object.fromEntries(PATH_NAMES.map((name) => [name, [path.replace('X', () => id)]]));
      // The path comes before the alert that names the identifier.
      const [first] = redactCortexCapture([{ ...planted, events: [planted] }, { events: [{ [field]: id }] }]);
      expect(JSON.stringify(first).toLowerCase(), path).not.toContain(id.toLowerCase());
    }
  });

  it('takes a server spelled like a standard folder for a host in every network path', () => {
    const servers = PATHS.filter((path) => /X\\s\\a\.txt$/.test(path));
    expect(servers.length).toBeGreaterThanOrEqual(8);
    for (const path of servers) {
      for (const name of ['LIBRARY', 'temp', 'Windows', 'public', 'f0', 'users']) {
        const out = String(pathWith({}, path.replace('X', name)));
        expect(out, path).toContain('\\host-001\\');
        expect(out.toLowerCase().split('\\'), path).not.toContain(name.toLowerCase());
      }
    }
  });

  it('checks titles and labels for known names, but not source and action', () => {
    const label = { name: 'Malware Analysis', category: 'Malware', action_pretty: 'Prevented (Blocked)', source: 'XDR Agent', action: 'BLOCKED' };
    expect(one({ ...label, user_name: 'malware', host_name: 'BLOCKED', agent_device_domain: 'xdr' })).toMatchObject({
      name: '[removed]', category: 'unknown-001', action_pretty: 'unknown-002', source: 'XDR Agent', action: 'BLOCKED',
    });
    expect(one({ ...label, host_name: 'MALWARE-ANALYSIS' })).toMatchObject({ name: '[removed]', category: 'Malware' });
    expect(one({ ...label, host_name: 'pc.malware.example' }).category).toBe('unknown-001');
  });
});

describe('techniques', () => {
  it('keeps every id the normalizer reads, and the form it came in', () => {
    const ids = (raw: string) => one({ mitre_technique_id_and_name: raw }).mitre_technique_id_and_name;
    expect(ids(' T1059 - jane')).toBe('T1059 - [removed]');
    expect(ids('t1059.001 - jane')).toBe('T1059.001 - [removed]');
    expect(ids('T1059')).toBe('T1059');
    expect(ids('T1059 (jane)')).toBe('T1059');
    expect(ids('jane T1059')).toBe('[removed]');
    expect(one({ mitre_tactic_id_and_name: 'TA0002 - Execution' }).mitre_tactic_id_and_name).toBe('TA0002 - [removed]');
  });
});
