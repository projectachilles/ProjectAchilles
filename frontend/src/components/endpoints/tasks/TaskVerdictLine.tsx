import { Link } from 'react-router-dom';
import { joinFilterList } from '@/lib/filterList';
import type { AgentTask, TaskVerdict } from '@/types/agent';
import { isHygieneResult } from '@/utils/testOutcome';
import { cn } from '@/lib/utils';
import { CONFIRMED_MARK } from '@/lib/edrVendors';
import { useTaskVerdict } from './useTaskVerdict';

/** The verdict's words, as Analytics and the campaign matrix say them. A run with none says so. */
const STATE_LABEL: Record<TaskVerdict['state'], string> = {
  protected: 'Protected',
  prevented: 'Prevented',
  detected: 'Detected',
  unprotected: 'Unprotected',
  error: 'No verdict',
};

/** The campaign matrix's colours for the same states. */
const STATE_CLASS: Record<TaskVerdict['state'], string> = {
  protected: 'bg-success/15 text-success',
  prevented: 'bg-success/15 text-success',
  detected: 'bg-warning-dim text-warning',
  unprotected: 'bg-danger-dim text-danger',
  error: 'bg-info-dim text-info',
};

const RULE_NOTE = 'By the rule Analytics, campaigns and the Finished email share: the stage exit codes plus the alerts of the connected EDRs.';
/** The note of a verdict the rules alone would not give. */
const CONFIRMED_NOTE = 'A person confirmed this, from the run\'s reading or by hand. By the stage exit codes and the alerts of the connected EDRs alone, the rule Analytics, campaigns and the Finished email share gives another verdict.';

/** Says so when the EDR's alerts were not weighed, so an "Unprotected" read from exit codes alone is not taken for more. */
export function verdictCaveat(verdict: TaskVerdict, hygiene: boolean): string | null {
  // A hygiene bundle's verdict never reads an EDR alert.
  if (hygiene) return null;
  if (verdict.edr_status === 'not_configured') return 'Analytics is not connected, so only the exit codes were read.';
  if (verdict.edr_status === 'unavailable') return 'Analytics could not be read, so only the exit codes were read.';
  if (!verdict.in_analytics) return 'This result is not in Analytics yet, so no EDR alert was weighed.';
  return null;
}

/** The run in the Executions list, narrowed to its host so the run is on the first page. */
export function analyticsRunLink(verdict: TaskVerdict): string | null {
  if (!verdict.run_key || !verdict.hostname) return null;
  const params = new URLSearchParams({ tab: 'executions', hostnames: joinFilterList([verdict.hostname]), expanded: verdict.run_key });
  return `/analytics?${params.toString()}`;
}

/**
 * The verdict of the shown task, under what the test reported. Nothing for a
 * task that has none, on a server without the route, or for a user who cannot
 * read Analytics.
 */
export function TaskVerdictLine({ task, refreshKey = 0 }: { task: AgentTask; refreshKey?: number }) {
  const answer = useTaskVerdict(task, refreshKey);
  if (answer.state === 'none') return null;

  if (answer.state !== 'ready') {
    return (
      <p data-testid="task-verdict" role="status" className="mt-3 text-xs text-faint">
        {answer.state === 'loading' ? 'Reading the verdict…' : 'The verdict could not be read.'}
      </p>
    );
  }

  const { verdict } = answer;
  const caveat = verdictCaveat(verdict, isHygieneResult(task.result));
  const link = analyticsRunLink(verdict);
  return (
    <div data-testid="task-verdict" className="mt-3 rounded-md border border-border bg-background p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex items-center gap-2">
          <span className="text-[10px] uppercase tracking-wider text-faint" title={verdict.confirmed ? CONFIRMED_NOTE : RULE_NOTE}>Verdict</span>
          <span className={cn('rounded px-1.5 py-0.5 font-mono text-[11px] uppercase', STATE_CLASS[verdict.state])}>
            {STATE_LABEL[verdict.state]}
          </span>
          {verdict.confirmed && <span data-testid="task-verdict-confirmed" className="text-[10px] text-faint">{CONFIRMED_MARK}</span>}
        </div>
        {link && (
          <Link to={link} className="text-xs text-accent hover:underline">
            Open in Analytics
          </Link>
        )}
      </div>
      <p className="mt-1.5 text-xs text-muted">{verdict.reason}</p>
      {caveat && <p className="mt-1 text-[11px] text-faint">{caveat}</p>}
    </div>
  );
}
