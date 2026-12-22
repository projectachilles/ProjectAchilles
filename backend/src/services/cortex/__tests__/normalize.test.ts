// The fixtures are PROVISIONAL: built from Palo Alto's public documentation,
// not captured from a tenant.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cortexDocId, KNOWN_ACTIONS, isAgentSource, preventionAction, transformCortexAlert } from '../normalize.js';

const dir = dirname(fileURLToPath(import.meta.url));
const fx = (n: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, 'fixtures', `alert-${n}_provisional.json`), 'utf8'));

const UUID = '11111111-2222-4333-8444-555555555555';
const stage = (control: string) => `${UUID}-${control}.exe`;
const alert = (over: Record<string, unknown> = {}) => ({
  alert_id: '1', source: 'XDR Agent', action: 'BLOCKED', host_name: 'WIN-HOST-01', ...over,
});
const doc = (over: Record<string, unknown> = {}) => transformCortexAlert(alert(over))!;

const DETECTED_AT = new Date(1798000000000).toISOString();

describe('fixtures', () => {
  it('v2 blocked agent alert', () => {
    const updated = new Date(1798000120000).toISOString();
    expect(transformCortexAlert(fx('v2-blocked'))).toEqual({
      doc_type: 'alert',
      source_type: 'agent',
      service_source: 'Cortex XDR',
      timestamp: DETECTED_AT,
      alert_id: '1001',
      alert_title: 'Behavioral Threat',
      description: 'Behavioral threat detected',
      severity: 'high',
      status: 'new',
      category: 'Malware',
      mitre_techniques: ['T1059.001'],
      created_at: DETECTED_AT,
      updated_at: updated,
      resolved_at: null,
      recommended_actions: '',
      evidence_hostnames: ['WIN-HOST-01'],
      evidence_filenames: ['powershell.exe', `${UUID}-t1059.001.exe`, `${UUID}.exe`, 'payload.bin'],
      evidence_filepaths: [
        'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe',
        `c:\\f0\\${UUID}-t1059.001.exe`,
        `c:\\f0\\${UUID}.exe`,
        'c:\\f0\\payload.bin',
      ],
      alert_source: 'XDR Agent',
      action_raw: 'BLOCKED',
      action_label: 'Prevented (Blocked)',
      endpoint_id: 'ep-example-01',
      case_id: '42',
      sha256: 'a'.repeat(64),
      prevention_action: 'blocked',
    });
  });

  it('v2 detected alert from another source', () => {
    expect(transformCortexAlert(fx('v2-detected'))).toEqual({
      doc_type: 'alert',
      source_type: 'other',
      service_source: 'Cortex XDR',
      timestamp: DETECTED_AT,
      alert_id: '1002',
      alert_title: 'Suspicious Process Creation',
      description: 'Analytics detection',
      severity: 'medium',
      status: 'resolved',
      category: 'Execution',
      mitre_techniques: [],
      created_at: DETECTED_AT,
      updated_at: DETECTED_AT,
      resolved_at: DETECTED_AT,
      recommended_actions: '',
      evidence_hostnames: ['WIN-HOST-01'],
      evidence_filenames: [`${UUID}.exe`],
      evidence_filepaths: [],
      alert_source: 'XDR Analytics',
      action_raw: 'DETECTED',
      action_label: 'Detected (Reported)',
      endpoint_id: null,
      case_id: null,
      sha256: null,
      prevention_action: null,
    });
  });

  it('v1 alert with the process fields in events[]', () => {
    const updated = new Date(1798000030000).toISOString();
    expect(transformCortexAlert(fx('v1-events'))).toEqual({
      doc_type: 'alert',
      source_type: 'agent',
      service_source: 'Cortex XDR',
      timestamp: DETECTED_AT,
      alert_id: '1003',
      alert_title: 'WildFire Malware',
      description: 'Suspicious executable',
      severity: 'unknown',
      status: 'in_progress',
      category: 'Malware',
      mitre_techniques: ['T1204.002'],
      created_at: DETECTED_AT,
      updated_at: updated,
      resolved_at: null,
      recommended_actions: '',
      evidence_hostnames: [],
      evidence_filenames: ['cmd.exe', `${UUID}-t1204.002.exe`],
      evidence_filepaths: ['c:\\windows\\system32\\cmd.exe'],
      alert_source: 'XDR Agent',
      action_raw: 'PROMPT_BLOCK',
      action_label: 'Prevented (Prompt Block)',
      endpoint_id: 'ep-example-01',
      case_id: '7',
      sha256: 'b'.repeat(64),
      prevention_action: 'blocked',
    });
  });

  it.each(['v2-blocked', 'v2-detected', 'v1-events'])('%s: no command line is stored', (name) => {
    expect(JSON.stringify(fx(name))).toContain('EXAMPLE-SECRET');
    expect(JSON.stringify(transformCortexAlert(fx(name)))).not.toMatch(/EXAMPLE-SECRET|command_line/);
  });
});

describe('prevention action', () => {
  it.each(['BLOCKED', 'PROMPT_BLOCK'])('%s on an agent alert is blocked', (action) => {
    expect(preventionAction('XDR Agent', action)).toBe('blocked');
    expect(doc({ action }).prevention_action).toBe('blocked');
  });

  it.each(['DETECTED', 'REPORTED', 'POST_DETECTED', 'SCANNED', 'BLOCKED_1', 'BLOCKED_25', 'SOMETHING_NEW', 'blocked', ''])(
    '"%s" is no prevention',
    (action) => {
      expect(preventionAction('XDR Agent', action)).toBeNull();
      expect(doc({ action }).prevention_action).toBeNull();
    },
  );

  it.each(['PAN NGFW', 'XDR Analytics', ''])('BLOCKED from source "%s" is no prevention', (source) => {
    expect(preventionAction(source, 'BLOCKED')).toBeNull();
    expect(doc({ source })).toMatchObject({ prevention_action: null, source_type: 'other', action_raw: 'BLOCKED' });
  });

  it('matches the agent source trimmed and in any case', () => {
    expect(isAgentSource('  xdr agent ')).toBe(true);
    expect(isAgentSource('XDR Agents')).toBe(false);
  });

  it('is never guessed from action_pretty', () => {
    expect(doc({ action: null, action_pretty: 'Prevented (Blocked)' })).toMatchObject({
      prevention_action: null, action_raw: null,
    });
  });

  it.each([
    [{ action: ['BLOCKED', 'DETECTED'] }],
    [{ events: [{ action: 'DETECTED' }] }],
  ])('is nothing when the collected actions disagree: %j', (over) => {
    expect(doc(over)).toMatchObject({ prevention_action: null, action_raw: 'DETECTED' });
  });

  it('is nothing when one of the collected sources is not the agent', () => {
    expect(doc({ events: [{ source: 'PAN NGFW' }] })).toMatchObject({
      prevention_action: null, source_type: 'other', alert_source: 'PAN NGFW',
    });
  });

  it('lists the documented actions as known', () => {
    expect([...KNOWN_ACTIONS].sort()).toEqual(
      ['BLOCKED', 'DETECTED', 'POST_DETECTED', 'PROMPT_BLOCK', 'REPORTED', 'SCANNED'],
    );
  });
});

describe('evidence files and stages', () => {
  it.each(['actor_process', 'causality_actor_process', 'os_actor_process', 'action_process'])(
    'finds the stage binary in %s, by name or by path',
    (role) => {
      expect(doc({ [`${role}_image_name`]: [stage('t1055')] }).evidence_filenames).toEqual([stage('t1055')]);
      expect(doc({ events: [{ [`${role}_image_path`]: `/tmp/F0/${stage('t1055')}` }] }).evidence_filenames)
        .toEqual([stage('t1055')]);
    },
  );

  it.each([
    [[stage('t1055'), stage('t1059')]],
    [[stage('t1059'), stage('t1059.001')]],
    [[`${UUID}-t1055`, `${UUID}-t1059`]],
    // testOfFile does not know a variant after a sub-technique; the stage query does.
    [[stage('t1562.001-svcnotify'), stage('t1055')]],
    [[stage('ch-iep-001'), stage('ch-iep-002')]],
    [[`${UUID}-t1562.001-svcnotify`, `${UUID}-t1055`]],
    [[stage('t1055'), 'aaaaaaaa-2222-4333-8444-555555555555-t1055.exe']],
  ])('gives no prevention for two stages: %j', (names) => {
    expect(doc({ actor_process_image_name: names })).toMatchObject({ prevention_action: null, action_raw: 'BLOCKED' });
  });

  it.each([
    [[stage('t1055'), `${UUID}.exe`]],
    [[stage('t1055'), stage('t1055-helper')]],
    [[stage('t1562.001'), stage('t1562.001-svcnotify')]],
    [[stage('ch-iep-001'), stage('ch-iep-001-helper')]],
    [[`${UUID}-t1562.001`, `${UUID}-t1562.001-svcnotify`]],
    [[stage('t1055'), `${UUID}-t1562.001-svcnotify_output.txt`, `${UUID}-t1562.001-x.ps1`]],
    [[stage('t1055'), `${UUID}-t1055_output.txt`, `${UUID}-t1059.ps1`]],
  ])('keeps the prevention for one stage: %j', (names) => {
    expect(doc({ actor_process_image_name: names }).prevention_action).toBe('blocked');
  });

  // The shared multi-test rule reads names with testOfFile, so it would miss the second of these.
  it.each([
    [[`${UUID}.exe`, 'aaaaaaaa-2222-4333-8444-555555555555-t1562.001-svcnotify.exe']],
    [[`${UUID}.exe`, 'aaaaaaaa-2222-4333-8444-555555555555.exe']],
  ])('gives no prevention for binaries of two tests: %j', (names) => {
    expect(doc({ actor_process_image_name: names }).prevention_action).toBeNull();
  });

  it('sees a second stage named only by a path', () => {
    expect(doc({
      actor_process_image_name: stage('t1055'),
      action_file_path: `C:\\F0\\${stage('t1059')}`,
    }).prevention_action).toBeNull();
  });
});

describe('fields', () => {
  it('stores the upper-case short host name', () => {
    expect(doc({ host_name: 'win-host-01.corp.example' }).evidence_hostnames).toEqual(['WIN-HOST-01']);
  });

  it('reads the technique id', () => {
    expect(doc({ mitre_technique_id_and_name: ['T1059.001 - PowerShell', 'none', 7, null] }).mitre_techniques)
      .toEqual(['T1059.001']);
  });

  it('correlates by the detection time alone: a later change moves updated_at, not timestamp', () => {
    expect(doc({ detection_timestamp: 1798000000000, local_insert_ts: 1798000500000, last_modified_ts: 1798900000000 })).toMatchObject({
      timestamp: DETECTED_AT, created_at: DETECTED_AT, updated_at: new Date(1798900000000).toISOString(),
    });
    // No detection time, no correlation: the other dates don't stand in for it.
    expect(doc({ local_insert_ts: 1798000500000 })).toMatchObject({ timestamp: null, created_at: null });
  });

  it('takes the latest date there is for updated_at, in ms or seconds', () => {
    const d = doc({ detection_timestamp: '1798000000000', local_insert_ts: 1798000500, last_modified_ts: 'soon' });
    expect(d.created_at).toBe(DETECTED_AT);
    expect(d.updated_at).toBe(new Date(1798000500000).toISOString());
  });

  it.each([
    [{ detection_timestamp: 0, events: [{ detection_timestamp: 1798000000000 }] }],
    [{ detection_timestamp: [0, 1798000000000] }],
  ])('takes the first usable detection date: %j', (over) => {
    expect(doc(over)).toMatchObject({ created_at: DETECTED_AT, updated_at: DETECTED_AT });
  });

  it('takes the latest usable date of all the collected ones for updated_at', () => {
    expect(doc({
      last_modified_ts: [0, 1798000100000],
      local_insert_ts: 'soon',
      events: [{ local_insert_ts: 1798000900000 }, { last_modified_ts: 1798000300000 }],
    }).updated_at).toBe(new Date(1798000900000).toISOString());
  });

  it.each([null, undefined, 'an alert', 7, [], [alert()]])('gives null for the list item %j', (item) => {
    expect(transformCortexAlert(item as unknown as Record<string, unknown>)).toBeNull();
  });

  it.each([NaN, 0, -1, 5, 1e20, 'yesterday', '', null, {}])('treats the date %s as missing', (v) => {
    expect(doc({ detection_timestamp: v, local_insert_ts: v, last_modified_ts: v, resolution_status: 'STATUS_030_RESOLVED_TRUE_POSITIVE' }))
      .toMatchObject({ created_at: null, updated_at: null, timestamp: null, resolved_at: null, status: 'resolved' });
  });

  it('needs an alert id', () => {
    for (const alert_id of [undefined, null, '', '  ', {}, [], NaN]) {
      expect(transformCortexAlert(alert({ alert_id }))).toBeNull();
    }
  });

  it('needs a host name or an endpoint id', () => {
    expect(transformCortexAlert(alert({ host_name: null }))).toBeNull();
    expect(transformCortexAlert(alert({ host_name: '  ', endpoint_id: [null] }))).toBeNull();
    expect(transformCortexAlert(alert({ host_name: null, endpoint_id: 'ep-example-01' }))).not.toBeNull();
  });

  it('survives wrong types everywhere', () => {
    const junk = { x: 1 };
    const d = doc({
      events: 'not an array', name: junk, description: 3, severity: junk, resolution_status: [null], source: junk,
      action: junk, mitre_technique_id_and_name: junk, actor_process_image_name: [junk, null, ['a.exe']],
      action_file_sha256: 'short', case_id: junk,
    });
    expect(d).toMatchObject({
      alert_title: 'Cortex XDR alert', description: '3', severity: 'unknown', status: '', alert_source: null,
      source_type: 'other', action_raw: null, prevention_action: null, mitre_techniques: [],
      evidence_filenames: ['a.exe'], sha256: null, case_id: null,
    });
    expect(doc({ events: [null, 'x', 4] }).prevention_action).toBe('blocked');
  });
});

describe('cortexDocId', () => {
  const A = 'https://api-example.xdr.us.paloaltonetworks.com';
  it('is stable, tells tenants apart, and reads the URL normalized', () => {
    expect(cortexDocId(A, '42')).toMatch(/^alert-[0-9a-f]{12}-42$/);
    // Pinned: another value would store every alert a second time.
    expect(cortexDocId(A, '42')).toBe('alert-0eaf069e4b3a-42');
    expect(cortexDocId('https://EXAMPLE.xdr.us.paloaltonetworks.com/', '42')).toBe(cortexDocId(A, '42'));
    expect(cortexDocId('https://api-example.xdr.eu.paloaltonetworks.com', '42')).not.toBe(cortexDocId(A, '42'));
  });
});
