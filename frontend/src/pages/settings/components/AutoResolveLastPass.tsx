import { Alert } from '@/components/shared/ui/Alert';

/** The last auto-resolve pass as each EDR's status endpoint returns it (`lastAutoResolve`). */
export interface AutoResolveLastPassResult {
  mode: string;
  candidates: number;
  patched?: number;
  wouldPatch?: number;
  errors: string[];
  /** Matched alerts a pass that ended early did not get to (Cortex XDR only). */
  leftForNextPass?: number;
}

/**
 * Shown on an auto-resolve card when the last pass reported errors, so a
 * refusal (for example the EDR answering 403 because the API user's role
 * can't change alert status) is visible here instead of only as a count in
 * the backend log, or when it ended before it got to every alert. Renders
 * nothing when the last pass was clean and complete.
 */
export function AutoResolveLastPass({ last }: { last: AutoResolveLastPassResult | null | undefined }) {
  if (!last) return null;
  const n = last.errors.length;
  const left = last.leftForNextPass ?? 0;
  if (n === 0 && left === 0) return null;
  const outcome = last.mode === 'dry_run'
    ? `${last.wouldPatch ?? 0} would be resolved`
    : `${last.patched ?? 0} resolved`;
  return (
    <Alert
      variant={n > 0 ? 'warning' : 'default'}
      title={n > 0 ? `Last pass: ${n} error${n === 1 ? '' : 's'}` : 'Last pass ended early'}
    >
      <p className="text-sm">
        {last.candidates} matched alert{last.candidates === 1 ? '' : 's'}, {outcome}{left > 0 && `, ${left} left for the next pass`}.
      </p>
      {n > 0 && <p className="mt-1 break-words font-mono text-xs">{last.errors[0]}</p>}
      {n > 1 && <p className="mt-1 text-xs">+{n - 1} more in the backend log.</p>}
    </Alert>
  );
}
