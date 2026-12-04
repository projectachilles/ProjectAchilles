import { GitBranch, RefreshCw, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { LibrarySourceStatus } from '@/types/test';
import { sourceLabel, sourceTooltipLine, worstStatus } from '@/lib/librarySource';

interface SyncChipProps {
  branch?: string;
  commit?: string;
  lastSyncedAgo?: string;
  /** When the published versions were last checked, e.g. "5m ago". */
  checkedAgo?: string;
  syncing?: boolean;
  canSync: boolean;
  onSync: () => void;
  /** Set to show a Check now button (left of Sync). */
  onCheck?: () => void;
  checking?: boolean;
  /** Quiet secondary text after the library line, e.g. why published versions are not checked. */
  note?: string;
  /** Every test source; with more than one the chip shows the worst state and lists each in its tooltip. */
  sources?: LibrarySourceStatus[];
}

export function SyncChip({ branch, commit, lastSyncedAgo, checkedAgo, syncing, canSync, onSync, onCheck, checking, note, sources }: SyncChipProps) {
  const multi = sources && sources.length > 1 ? sources : null;
  const state = multi ? worstStatus(multi) : null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {(branch || multi) && (
        <span
          {...(multi && { 'data-testid': 'sync-chip-state', 'data-state': state, title: multi.map(sourceTooltipLine).join('\n') })}
          className={cn('flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 font-mono text-xs text-muted',
            state === 'error' && 'border-danger text-danger',
            state === 'syncing' && 'text-accent',
          )}
        >
          <GitBranch className="h-3.5 w-3.5 text-accent" />
          {branch}
          {commit && <span>({commit.slice(0, 7)})</span>}
          {lastSyncedAgo && <span>· {lastSyncedAgo}</span>}
          {checkedAgo && <span>· checked {checkedAgo}</span>}
          {multi && state !== 'synced' && (
            <span>· {sourceLabel(multi.find((x) => x.status === state)!)}: {state!.replace('_', ' ')}</span>
          )}
        </span>
      )}
      {note && <span className="text-xs text-muted">{note}</span>}
      {canSync && onCheck && (
        <Button variant="outline" size="sm" onClick={onCheck} disabled={checking} aria-label="Check now" title="Check now">
          <RotateCw className={cn('h-3.5 w-3.5 sm:hidden', checking && 'animate-spin')} aria-hidden="true" />
          <span className="max-sm:sr-only">Check now</span>
        </Button>
      )}
      {canSync && (
        <Button variant="secondary" size="sm" onClick={onSync} disabled={syncing}>
          <RefreshCw className={cn('h-3.5 w-3.5', syncing && 'animate-spin')} />
          Sync
        </Button>
      )}
    </div>
  );
}
