import type { CortexPosturePart, CortexPosturePartStatus } from '@/services/api/cortex';
import type { CortexExclusionGapReport, CortexPostureStatus } from '@/services/api/cortexAnalytics';

export const READ_AT = '2026-12-20T06:00:00.000Z';
export const local = (iso: string) => new Date(iso).toLocaleString();

/** Every part read well, except those overridden. */
export function postureStatus(over: Partial<Record<CortexPosturePart, Partial<CortexPosturePartStatus>>> = {}): CortexPostureStatus {
  const part = (key: CortexPosturePart): CortexPosturePartStatus => ({ state: 'ok', count: 3, at: READ_AT, ...over[key] });
  return {
    timestamp: READ_AT,
    parts: {
      endpoints: part('endpoints'),
      profiles: part('profiles'),
      prevention_rules: part('prevention_rules'),
      legacy_exceptions: part('legacy_exceptions'),
    },
  };
}

export const NOT_READ: CortexPostureStatus = { timestamp: null, parts: null };

export const PROTECTION = {
  timestamp: READ_AT,
  score: 62.5,
  protected: 5,
  scored: 8,
  total: 9,
  checks: [
    { id: 'reporting' as const, label: 'Checked in (7 days)', evaluated: 8, passed: 7 },
    { id: 'operational' as const, label: 'Agent protecting', evaluated: 8, passed: 6 },
    { id: 'content_up_to_date' as const, label: 'Content up to date', evaluated: 4, passed: 3 },
    { id: 'prevention_policy' as const, label: 'Prevention policy assigned', evaluated: 0, passed: 0 },
  ],
};

export const COUNTS = {
  total: 9, connected: 6, disconnected: 2, lost: 1, partially_protected: 1, unprotected: 0, content_outdated: null, isolated: 0,
};

export const NO_GAPS: CortexExclusionGapReport = { critical: [], gaps: [], notes: [] };
