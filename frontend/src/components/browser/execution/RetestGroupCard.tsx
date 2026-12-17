import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '@/components/shared/ui/Button';
import type { BuildInfo } from '@/types/test';
import { runKey, LEFT_OUT_TEXT, type RetestGroup, type RetestHost, type LeftOut } from '@/lib/retestPlan';
import DrawerBuildSection from './DrawerBuildSection';

interface RetestGroupCardProps {
  group: RetestGroup;
  /** The group's hosts that are ticked now. */
  ticked: RetestHost[];
  selection: ReadonlySet<string>;
  expanded: boolean;
  /** Set while the test has no build: shows the build control, ticked host or not. */
  build?: { info: BuildInfo | null; onBuildComplete: (uuid: string, info: BuildInfo) => void };
  onToggleExpanded: () => void;
  onToggleHost: (key: string) => void;
  onRemove: () => void;
}

/** One test of the re-test pane, with the hosts it failed on. */
export default function RetestGroupCard({
  group, ticked, selection, expanded, build, onToggleExpanded, onToggleHost, onRemove,
}: RetestGroupCardProps) {
  const uuid = group.test.uuid;
  return (
    <div role="group" aria-label={group.test.name} className="border border-border rounded-lg p-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggleExpanded}
          className="flex items-center gap-1 min-w-0 flex-1 text-left text-sm font-medium"
        >
          {expanded ? <ChevronDown className="w-4 h-4 shrink-0" /> : <ChevronRight className="w-4 h-4 shrink-0" />}
          <span className="truncate">{group.test.name}</span>
        </button>
        <span className="text-xs text-muted-foreground shrink-0">
          {`${ticked.length} of ${group.hosts.length} host(s)`}
        </span>
        <Button variant="ghost" size="sm" aria-label={`Remove ${group.test.name}`} onClick={onRemove}>
          Remove
        </Button>
      </div>
      {build && (
        <div className="mt-2">
          <DrawerBuildSection builds={new Map([[uuid, build.info]])} onBuildComplete={build.onBuildComplete} />
        </div>
      )}
      {expanded && (
        <div className="mt-1 pl-5">
          {group.hosts.map((h) => {
            const key = runKey(uuid, h.agent.id);
            return (
              <label key={key} className="flex items-center gap-2 py-1 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  className="h-4 w-4 appearance-auto accent-primary"
                  checked={selection.has(key)}
                  onChange={() => onToggleHost(key)}
                />
                <span className={`inline-block h-2 w-2 rounded-full shrink-0 ${h.agent.is_online ? 'bg-accent' : 'bg-faint'}`} />
                <span className="truncate">{`${h.agent.hostname} (${h.agent.os}/${h.agent.arch})`}</span>
                {h.queued && (
                  <span className="ml-auto text-xs text-muted-foreground shrink-0">{' already queued'}</span>
                )}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The runs of the plan the pane cannot send, and why. */
export function LeftOutList({ entries }: { entries: LeftOut[] }) {
  if (entries.length === 0) return null;
  return (
    <div>
      <h3 className="text-xs font-semibold uppercase text-muted-foreground mb-2">
        {`Left out (${entries.length})`}
      </h3>
      <ul className="space-y-1">
        {entries.map((entry, i) => (
          <li key={`${entry.testUuid}|${entry.hostname ?? ''}|${i}`} className="flex items-center gap-2 text-sm">
            <span className="truncate">
              {entry.hostname ? `${entry.hostname} · ${entry.testName}` : entry.testName}
            </span>
            <span className="ml-auto text-xs text-muted-foreground shrink-0">{LEFT_OUT_TEXT[entry.reason]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
