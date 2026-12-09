import { describe, it, expect } from 'vitest';
import { hygieneView } from '../verdict.js';

describe('hygieneView', () => {
  it('counts compliant and evaluated controls and names the failed ones', () => {
    expect(hygieneView([
      { control_id: 'A', control_name: 'Firewall on', exit_code: 126, compliant: true },
      { control_id: 'B', control_name: 'BitLocker', exit_code: 101, compliant: false },
      { control_id: 'C', control_name: 'X', exit_code: 0, status: 'NOT_APPLICABLE' },
    ])).toEqual({ compliant: 1, evaluated: 2, failed: [{ id: 'B', name: 'BitLocker' }], compliantIds: ['A'] });
  });

  it('falls back to the exit code when a control has no compliant flag, and names a failure by id without a name', () => {
    expect(hygieneView([
      { control_id: 'A', exit_code: 126 },
      { control_id: 'B', exit_code: 101 },
      { control_id: 'D', exit_code: 101, skipped: true },
    ])).toEqual({ compliant: 1, evaluated: 2, failed: [{ id: 'B', name: 'B' }], compliantIds: ['A'] });
  });

  it('is null when no control was evaluated', () => {
    expect(hygieneView([])).toBeNull();
    expect(hygieneView(null)).toBeNull();
    expect(hygieneView('x')).toBeNull();
    expect(hygieneView([{ control_id: 'C', exit_code: 0, status: 'UNKNOWN' }])).toBeNull();
  });
});
