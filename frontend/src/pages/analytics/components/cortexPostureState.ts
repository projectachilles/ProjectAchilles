// How the last read of a Cortex XDR posture part went, in words. A part that
// was not read well must never look like zero or "nothing found".

import type { CortexPosturePart, CortexPosturePartStatus } from '@/services/api/cortex';
import type { CortexPostureStatus, CortexProtectionScore } from '@/services/api/cortexAnalytics';

/** `failed`: the status itself could not be loaded. Null while it loads. */
export type PostureStatusState = CortexPostureStatus | 'failed' | null;

export interface PartReading {
  state: CortexPosturePartStatus['state'] | 'not_read' | 'loading' | 'unknown';
  at?: string;
  error?: string;
}

export const fmt = (iso: string) => new Date(iso).toLocaleString();

export function partReading(status: PostureStatusState, part: CortexPosturePart): PartReading {
  if (status === null) return { state: 'loading' };
  if (status === 'failed') return { state: 'unknown' };
  return status.parts?.[part] ?? { state: 'not_read' };
}

/** A sentence on the last read. `shownFrom` is the time of the data shown, when it is older than that read. */
export function describeReading({ state, at, error }: PartReading, shown?: { from?: string }): string {
  const when = at ? ` (${fmt(at)})` : '';
  const kept = shown ? ` Shown is the last good read${shown.from ? `, ${fmt(shown.from)}` : ''}.` : '';
  switch (state) {
    case 'ok': return at ? `Read ${fmt(at)}.` : 'Read.';
    case 'not_available': return `Not available in this Cortex XDR tenant${at ? `, asked ${fmt(at)}` : ''}.`;
    case 'refused': return `Refused: the key's role can't read it${when}.${kept}`;
    case 'error': return `The last read failed${when}${error ? `: ${error}` : ''}.${kept}`;
    case 'not_read': return 'Not read yet. Posture is read with a sync, every 6 hours.';
    case 'loading': return 'Checking how the last read went…';
    case 'unknown': return 'Could not load how the last read went.';
  }
}

/** The same where there is no data to show: a good read must not leave an empty place. */
export function describeMissing(reading: PartReading): string {
  return reading.state === 'ok' && reading.at ? `Read ${fmt(reading.at)}, but nothing of it is stored.` : describeReading(reading);
}

/** Why there is a protection score document but no score. */
export function noScoreReason({ total }: Pick<CortexProtectionScore, 'total'>): string {
  return total === 0
    ? 'Cortex XDR lists no endpoints, so there is nothing to score.'
    : `None of the ${total.toLocaleString()} endpoints reports a value that the checks can use, so there is no score.`;
}
