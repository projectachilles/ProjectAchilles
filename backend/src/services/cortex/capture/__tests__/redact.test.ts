import { describe, it, expect } from 'vitest';
import { droppedFieldNames, redactCortexCapture } from '../redact.js';
import { transformCortexAlert } from '../../normalize.js';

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
      mitre_technique_id_and_name: ['T1059.001'],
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
