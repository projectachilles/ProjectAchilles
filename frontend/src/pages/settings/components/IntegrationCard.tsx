import { useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

/** `warning`: works, but something needs the reader's attention (amber). */
export type IntegrationStatus = 'connected' | 'not-configured' | 'warning' | 'error';

interface IntegrationCardProps {
  icon: LucideIcon;
  title: string;
  description: string;
  status: IntegrationStatus;
  statusMessage?: string;
  children: ReactNode;
  defaultExpanded?: boolean;
}

function StatusBadge({ status, message }: { status: IntegrationStatus; message?: string }) {
  const statusConfig = {
    connected: {
      bg: 'bg-accent-dim border border-accent/30',
      text: 'text-accent',
      label: message || 'Connected',
    },
    'not-configured': {
      bg: 'bg-raised border border-border',
      text: 'text-muted',
      label: message || 'Not configured',
    },
    warning: {
      bg: 'bg-warning-dim border border-warning/30',
      text: 'text-warning',
      label: message || 'Needs attention',
    },
    error: {
      bg: 'bg-danger-dim border border-danger/30',
      text: 'text-danger',
      label: message || 'Error',
    },
  };

  const config = statusConfig[status];

  return (
    <span
      className={cn(
        'px-2 py-1 rounded-md text-xs font-medium',
        config.bg,
        config.text
      )}
    >
      {config.label}
    </span>
  );
}

export function IntegrationCard({
  icon: Icon,
  title,
  description,
  status,
  statusMessage,
  children,
  defaultExpanded = false,
}: IntegrationCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  return (
    <div className="rounded-lg border border-border bg-card text-card-foreground overflow-hidden">
      {/* Header - always visible */}
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-4 p-4 hover:bg-raised/50 transition-colors text-left"
      >
        <div
          className={cn(
            'flex items-center justify-center w-10 h-10 rounded-lg shrink-0',
            status === 'connected' && 'bg-accent-dim',
            status === 'not-configured' && 'bg-raised',
            status === 'warning' && 'bg-warning-dim',
            status === 'error' && 'bg-danger-dim'
          )}
        >
          <Icon
            className={cn(
              'w-5 h-5',
              status === 'connected' && 'text-accent',
              status === 'not-configured' && 'text-muted-foreground',
              status === 'warning' && 'text-warning',
              status === 'error' && 'text-danger'
            )}
          />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="font-medium text-card-foreground">{title}</h3>
          <p className="text-sm text-muted-foreground truncate">{description}</p>
        </div>
        <StatusBadge status={status} message={statusMessage} />
        <ChevronDown
          className={cn(
            'w-5 h-5 text-muted-foreground transition-transform duration-200',
            expanded && 'rotate-180'
          )}
        />
      </button>

      {/* Content - collapsible */}
      <div
        className={cn(
          'overflow-hidden transition-all duration-200 ease-in-out',
          expanded ? 'max-h-[2000px] opacity-100' : 'max-h-0 opacity-0'
        )}
      >
        <div className="border-t border-border p-4">{children}</div>
      </div>
    </div>
  );
}
