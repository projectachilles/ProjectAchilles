// What a Cortex XDR capture says at a glance. Works on redacted alerts only,
// so nothing in it can identify anyone.

import { testOfFile } from '../../edr/multiTestEvidence.js';
import { transformCortexAlert } from '../normalize.js';
import type { CortexRawAlert } from '../../../types/cortex.js';

/** The process roles, and the file acted on. */
const ROLES = ['causality_actor_process', 'os_actor_process', 'actor_process', 'action_process', 'action_file'] as const;

export interface CortexCaptureSummary {
  alerts: number;
  by_source_and_action: Record<string, number>;
  /** Alerts in which the role names a stage binary or the orchestrator of an Achilles test. */
  test_binary_by_role: Record<string, { stage: number; orchestrator: number }>;
  /** `local_insert_ts` minus `detection_timestamp`; null when no alert has both. */
  arrival_delay_seconds: { alerts: number; min: number; median: number; max: number } | null;
  /** What this version's normalizer makes of the alerts. */
  read_as: { prevented: number; not_prevented: number; skipped: number; without_techniques: number };
}

/** A field's strings and numbers, from the alert and its events. */
function values(alert: CortexRawAlert, field: string): (string | number)[] {
  const events = Array.isArray(alert.events) ? (alert.events as CortexRawAlert[]) : [];
  return [alert, ...events]
    .flatMap((r) => [r[field]].flat(Infinity))
    .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number');
}

function timeMs(alert: CortexRawAlert, field: string): number | null {
  const n = Number(values(alert, field)[0]);
  if (!(n > 0)) return null;
  return n < 1e12 ? n * 1000 : n;
}

export function summarizeCortexCapture(redacted: CortexRawAlert[]): CortexCaptureSummary {
  const bySourceAndAction: Record<string, number> = {};
  const byRole: CortexCaptureSummary['test_binary_by_role'] = {};
  const readAs = { prevented: 0, not_prevented: 0, skipped: 0, without_techniques: 0 };
  const delays: number[] = [];

  for (const alert of redacted) {
    const label = (field: string) => values(alert, field).join(', ') || '(none)';
    const key = `${label('source')} × ${label('action')}`;
    bySourceAndAction[key] = (bySourceAndAction[key] ?? 0) + 1;

    for (const role of ROLES) {
      const fields = role === 'action_file' ? ['action_file_name', 'action_file_path'] : [`${role}_image_name`, `${role}_image_path`];
      const files = fields.flatMap((f) => values(alert, f)).map((v) => String(v).split(/[\\/]/).pop() ?? '');
      const uuidLength = 36;
      const stage = files.some((f) => f[uuidLength] === '-' && testOfFile(f.slice(0, uuidLength)) !== null);
      const orchestrator = files.some((f) => f[uuidLength] !== '-' && testOfFile(f) !== null);
      if (!stage && !orchestrator) continue;
      const count = (byRole[role] ??= { stage: 0, orchestrator: 0 });
      if (stage) count.stage++;
      if (orchestrator) count.orchestrator++;
    }

    const detected = timeMs(alert, 'detection_timestamp');
    const arrived = timeMs(alert, 'local_insert_ts');
    if (detected !== null && arrived !== null) delays.push(Math.round((arrived - detected) / 1000));

    const doc = transformCortexAlert(alert);
    if (!doc) readAs.skipped++;
    else if (doc.prevention_action) readAs.prevented++;
    else readAs.not_prevented++;
    if (!doc?.mitre_techniques.length) readAs.without_techniques++;
  }

  delays.sort((a, b) => a - b);
  return {
    alerts: redacted.length,
    by_source_and_action: bySourceAndAction,
    test_binary_by_role: byRole,
    arrival_delay_seconds: delays.length > 0
      ? { alerts: delays.length, min: delays[0], median: delays[Math.floor(delays.length / 2)], max: delays[delays.length - 1] }
      : null,
    read_as: readAs,
  };
}
