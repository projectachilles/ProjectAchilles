import type { AgentMetrics, TaskBreakdownRow, TaskOutcomes7d } from '@/types/agent';

export interface TaskTile {
  id: 'protected' | 'unprotected' | 'compliant' | 'not-compliant' | 'no-verdict' | 'in-progress' | 'completed' | 'failed' | 'success-rate';
  label: string;
  value: string;
  /** Tailwind text colour for the value. */
  cls: string;
  sub?: string;
}

export interface TaskTiles {
  /** What the tiles cover, for the page subtitle. */
  window: 'last 7 days' | 'last 24 hours';
  tiles: TaskTile[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Why a count of unblocked runs is not a count of unprotected endpoints. */
const REPORT_NOTE = 'what the tests reported; Analytics gives the verdict';

/**
 * Tasks page KPI tiles. With task_outcomes_7d they count test runs by what the
 * tests reported, the same rules and words as the task rows (only "ran
 * unblocked" and "not compliant" are red, "—" when nothing ran). Cyber-hygiene
 * bundles are counted apart, as compliant or not, and their two tiles appear
 * only when one ran. These are never verdicts: Analytics gives those. Without
 * task_outcomes_7d (serverless, older backend) the tiles fall back to the 24h
 * lifecycle counts.
 */
export function taskTiles(metrics: AgentMetrics): TaskTiles {
  const inProgress = metrics.task_activity_24h.in_progress;
  const o = metrics.task_outcomes_7d;
  if (!o) {
    const a = metrics.task_activity_24h;
    return {
      window: 'last 24 hours',
      tiles: [
        { id: 'completed', label: 'Completed', value: String(a.completed), cls: 'text-accent' },
        { id: 'failed', label: 'Failed', value: String(a.failed), cls: a.failed > 0 ? 'text-danger' : '' },
        { id: 'in-progress', label: 'In progress', value: String(inProgress), cls: '' },
        { id: 'success-rate', label: 'Success rate', value: a.total > 0 ? `${Math.round(a.success_rate)}%` : '—', cls: a.total > 0 ? '' : 'text-muted' },
      ],
    };
  }

  const t = o.tests;
  const compliant = t.hygiene_protected ?? 0;
  const notCompliant = t.hygiene_unprotected ?? 0;
  const noVerdict = t.not_run + t.run_failed + t.test_error + t.inconclusive;
  const ran = t.protected + t.unprotected + noVerdict > 0;
  const count = (n: number, cls: string) => (ran ? { value: String(n), cls: n > 0 ? cls : '' } : { value: '—', cls: 'text-muted' });
  const breakdown = [
    t.not_run && `${t.not_run} not run`,
    t.run_failed && `${t.run_failed} run failed`,
    t.test_error && `${t.test_error} did not complete`,
    t.inconclusive && `${t.inconclusive} inconclusive`,
  ].filter(Boolean).join(' · ');

  return {
    window: 'last 7 days',
    tiles: [
      {
        id: 'protected',
        label: 'Blocked',
        ...count(t.protected - compliant, 'text-accent'),
        sub: !ran ? 'no test runs in 7 days' : t.edr_stopped > 0 ? `incl. ${t.edr_stopped} stopped by EDR` : undefined,
      },
      {
        id: 'unprotected',
        label: 'Ran unblocked',
        ...count(t.unprotected - notCompliant, 'text-danger'),
        sub: ran && t.unprotected - notCompliant > 0 ? REPORT_NOTE : undefined,
      },
      ...(compliant + notCompliant > 0
        ? [
            { id: 'compliant' as const, label: 'Compliant', ...count(compliant, 'text-accent'), sub: 'cyber-hygiene bundles' },
            { id: 'not-compliant' as const, label: 'Not compliant', ...count(notCompliant, 'text-danger'), sub: 'cyber-hygiene bundles' },
          ]
        : []),
      { id: 'no-verdict', label: 'No result', ...count(noVerdict, 'text-warning'), sub: breakdown || undefined },
      {
        id: 'in-progress',
        label: 'In progress',
        value: String(inProgress),
        cls: '',
        sub: o.other.total > 0
          ? `+ ${plural(o.other.total, 'other task')}${o.other.failed > 0 ? ` · ${o.other.failed} failed` : ''}`
          : undefined,
      },
    ],
  };
}

export interface BreakdownGroup { title: string | null; total: number; rows: TaskBreakdownRow[] }

const NO_VERDICT_GROUPS: Array<[string, TaskBreakdownRow['outcome']]> = [
  ['Not run', 'not-run'],
  ['Run failed', 'run-failed'],
  ['Did not complete', 'test-error'],
  ['Inconclusive', 'inconclusive'],
];

/** The 7-day counts that open an exit-code menu and filter the task list. */
export type BreakdownTile = 'protected' | 'unprotected' | 'compliant' | 'not-compliant' | 'no-verdict';

export const BREAKDOWN_TILE_LABEL: Record<BreakdownTile, string> = {
  protected: 'Blocked',
  unprotected: 'Ran unblocked',
  compliant: 'Compliant',
  'not-compliant': 'Not compliant',
  'no-verdict': 'No result',
};

/** A tile that opens a breakdown, from a tile's id. */
export function breakdownTileOf(id: TaskTile['id']): BreakdownTile | null {
  return id in BREAKDOWN_TILE_LABEL ? (id as BreakdownTile) : null;
}

/** The outcome a tile's rows have, and whether they are the cyber-hygiene ones (their own breakdown key). */
const TILE_ROWS: Record<Exclude<BreakdownTile, 'no-verdict'>, { outcome: TaskBreakdownRow['outcome']; hygiene: boolean }> = {
  protected: { outcome: 'protected', hygiene: false },
  unprotected: { outcome: 'unprotected', hygiene: false },
  compliant: { outcome: 'protected', hygiene: true },
  'not-compliant': { outcome: 'unprotected', hygiene: true },
};

const isHygieneRow = (row: TaskBreakdownRow) => row.key.startsWith('hygiene:');

/** Exit codes / reasons behind a tile; null when the backend sent no breakdown. */
export function breakdownGroups(o: TaskOutcomes7d, tile: BreakdownTile): BreakdownGroup[] | null {
  if (!o.breakdown) return null;
  const group = (title: string | null, outcome: TaskBreakdownRow['outcome'], hygiene?: boolean): BreakdownGroup => {
    const rows = o.breakdown!.filter((r) => r.outcome === outcome && (hygiene === undefined || isHygieneRow(r) === hygiene));
    return { title, total: rows.reduce((n, r) => n + r.count, 0), rows };
  };
  // Each of the four result tiles is one untitled list (ran unblocked is always
  // exit 101: a single-binary run, or a multi-stage run where a stage ran).
  if (tile !== 'no-verdict') return [group(null, TILE_ROWS[tile].outcome, TILE_ROWS[tile].hygiene)];
  return NO_VERDICT_GROUPS.map(([title, outcome]) => group(title, outcome)).filter((g) => g.rows.length > 0);
}
