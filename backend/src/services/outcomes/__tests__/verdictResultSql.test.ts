import { describe, it, expect } from 'vitest';
import { verdictResultSql } from '../taskOutcome.js';
import { createTestDatabase } from '../../../__tests__/helpers/db.js';

const read = (raw: string | null) => {
  const db = createTestDatabase();
  const row = db.prepare(`SELECT ${verdictResultSql('t.result')} AS result FROM (SELECT ? AS result) t`).get(raw) as { result: string | null };
  return row.result;
};

describe('verdictResultSql: the part of a stored result a verdict reads', () => {
  it('keeps what a verdict needs and drops the output and the control details', () => {
    const raw = JSON.stringify({
      error: 'boom', exit_code: 101, hostname: 'WS-014', stdout: 'o'.repeat(50_000), stderr: 'e',
      bundle_results: {
        bundle_category: 'intel-driven',
        controls: [
          { control_id: 'S1', control_name: 'Dropper', exit_code: 126, skipped: false, compliant: true, status: 'PASS', details: 'd'.repeat(300), expected: 'x' },
          { control_id: 'S2', control_name: 'Beacon', exit_code: 0, skipped: true, details: 'y', expected: 'z' },
        ],
      },
    });
    const out = read(raw)!;
    expect(out.length).toBeLessThan(600);
    expect(JSON.parse(out)).toEqual({
      error: 'boom', exit_code: 101, edr_terminated: null, hostname: 'WS-014',
      bundle_results: {
        controls: [
          { control_id: 'S1', control_name: 'Dropper', exit_code: 126, skipped: false, compliant: true, status: 'PASS' },
          { control_id: 'S2', control_name: 'Beacon', exit_code: 0, skipped: true, compliant: null, status: null },
        ],
      },
    });
  });

  it('keeps an EDR termination as an object', () => {
    const term = { vendors: ['defender'], alert_ids: ['a'], killed_at: 'k', reconciled_at: 'r' };
    const out = JSON.parse(read(JSON.stringify({ exit_code: -1, edr_terminated: term }))!);
    expect(out.edr_terminated).toEqual(term);
  });

  it('gives bundle_results null when the result has none', () => {
    expect(JSON.parse(read(JSON.stringify({ exit_code: 101 }))!).bundle_results).toBeNull();
  });

  it('reads invalid JSON, and no result, as NULL', () => {
    expect(read('{not json')).toBeNull();
    expect(read(null)).toBeNull();
  });
});
