import { describe, it, expect } from 'vitest';
import { summarizeCortexCapture } from '../summary.js';

const UUID = '11111111-2222-4333-8444-555555555555';

describe('summarizeCortexCapture', () => {
  it('counts source × action, the role naming a test binary, the delay and the readings', () => {
    const summary = summarizeCortexCapture([
      {
        alert_id: 1, host_name: 'host-001', source: 'XDR Agent', action: 'BLOCKED',
        detection_timestamp: 1798000000000, local_insert_ts: 1798000060000,
        mitre_technique_id_and_name: ['T1059.001'],
        causality_actor_process_image_path: [`C:\\F0\\${UUID}-T1059.001.exe`],
        os_actor_process_image_name: [`${UUID}.exe`],
      },
      {
        alert_id: 2, host_name: 'host-001', source: 'XDR Agent', action: 'BLOCKED',
        detection_timestamp: 1798000000, local_insert_ts: 1798000180,
        events: [{ actor_process_image_name: `${UUID}-T1059.001.exe` }],
      },
      { alert_id: 3, source: 'PAN NGFW', action: 'DETECTED' },
    ]);
    expect(summary).toEqual({
      alerts: 3,
      by_source_and_action: { 'XDR Agent × BLOCKED': 2, 'PAN NGFW × DETECTED': 1 },
      test_binary_by_role: {
        causality_actor_process: { stage: 1, orchestrator: 0 },
        os_actor_process: { stage: 0, orchestrator: 1 },
        actor_process: { stage: 1, orchestrator: 0 },
      },
      arrival_delay_seconds: { alerts: 2, min: 60, median: 180, max: 180 },
      read_as: { prevented: 2, not_prevented: 0, skipped: 1, without_techniques: 2 },
    });
  });

  it('answers for an empty capture', () => {
    expect(summarizeCortexCapture([])).toMatchObject({ alerts: 0, arrival_delay_seconds: null });
  });
});
