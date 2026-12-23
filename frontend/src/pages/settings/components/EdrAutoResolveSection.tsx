// The auto-resolve section of an EDR's Settings card: mode, counts, last pass and
// receipts. Sophos and Cortex XDR differ only in their API and their words.
// "Enabled" needs Response mode: the backend refuses writes in read-only mode.

import { useState, useEffect, useCallback, useRef } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, Info, ChevronDown, ChevronRight } from 'lucide-react';
import { describeAutoResolveReceipt } from '@/pages/analytics/components/integrations/autoResolveReceipt';
import { Alert } from '@/components/shared/ui/Alert';
import { Button } from '@/components/shared/ui/Button';
import { Spinner } from '@/components/shared/ui/Spinner';
import { AutoResolveLastPass } from './AutoResolveLastPass';
import type { AutoResolveLastPassResult } from './AutoResolveLastPass';

const RECEIPT_PAGE_SIZE = 20;
const fmtTs = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().slice(0, 19).replace('T', ' ') : '—');
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

type AutoMode = 'disabled' | 'dry_run' | 'enabled';

interface ReceiptCounts { last24h: number; last7d: number; last30d: number }

interface AutoResolveStatus {
  mode: AutoMode;
  /** Real resolutions only. */
  counts: ReceiptCounts;
  /** Dry-run "would resolve" receipts, counted separately. */
  dry_run_counts?: ReceiptCounts;
  lastAutoResolve: AutoResolveLastPassResult | null;
}

interface Receipt {
  alert_id: string;
  alert_title: string;
  severity: string;
  source_type: string | null;
  achilles_test_uuid: string | null;
  auto_resolved_at?: string | null;
  auto_resolve_mode?: AutoMode | null;
  auto_resolve_dry_run_at?: string | null;
  auto_resolve_error?: string | null;
}

export interface EdrAutoResolveSectionProps {
  /** Keep it stable between renders (the vendor's API object): the section loads again when it changes. */
  api: {
    getAutoResolveStatus(): Promise<AutoResolveStatus>;
    setAutoResolveMode(mode: AutoMode): Promise<unknown>;
    getAutoResolveReceipts(limit: number, offset: number): Promise<{ items: Receipt[] }>;
  };
  /** Permission mode as saved on the server (not the unsaved form value). */
  permissionMode: 'read_only' | 'response';
  /** Raise it after a save: another tenant can have another mode. */
  revision?: number;
  onModeChange?: (mode: AutoMode) => void;
  /** Name of the radio group. */
  name: string;
  /** What is resolved, what is not, and what is never touched. */
  description: ReactNode;
  modeDescriptions: Record<AutoMode, string>;
  /** Shown while enabled: which right the credential needs. */
  roleNotice: string;
  /** Labels of `source_type` in the receipts. */
  sourceLabels: Record<string, string>;
}

export function EdrAutoResolveSection({
  api, permissionMode, revision = 0, onModeChange, name, description, modeDescriptions, roleNotice, sourceLabels,
}: EdrAutoResolveSectionProps) {
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<AutoResolveStatus | null>(null);
  /** Null: not read, or the read failed. */
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** Number of the newest load; the answers of an older one are dropped. */
  const loads = useRef(0);

  const loadData = useCallback(async () => {
    const id = ++loads.current;
    setLoading(true);
    setLoadError(null);
    // Apart: the mode must stay changeable when the receipts can't be read.
    const [s, r] = await Promise.allSettled([
      api.getAutoResolveStatus(),
      api.getAutoResolveReceipts(RECEIPT_PAGE_SIZE, 0),
    ]);
    if (loads.current !== id) return;
    // A failed refresh keeps the known mode: the selector is also the off switch.
    if (s.status === 'fulfilled') setStatus(s.value);
    setReceipts(r.status === 'fulfilled' ? r.value.items : null);
    const failed = s.status === 'rejected' ? s : r.status === 'rejected' ? r : null;
    if (failed) setLoadError(errMsg(failed.reason) || 'Failed to load auto-resolve status');
    setLoading(false);
  }, [api]);

  // A save can change the mode: neither the badge of a closed section, a load
  // that still runs nor an earlier refusal may go on showing the old one.
  useEffect(() => {
    loads.current++;
    setStatus(null);
    setSaveError(null);
    setLoading(false);
  }, [permissionMode, revision]);

  useEffect(() => {
    if (expanded) void loadData();
  }, [expanded, loadData, permissionMode, revision]);

  const handleModeChange = async (mode: AutoMode) => {
    if (!status || mode === status.mode) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.setAutoResolveMode(mode);
      setStatus((s) => s && { ...s, mode });
      onModeChange?.(mode);
      await loadData();
    } catch (err) {
      setSaveError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const responseMode = permissionMode === 'response';

  return (
    <div className="border-t border-border pt-4">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex items-center gap-2 w-full text-left text-sm font-semibold text-foreground hover:text-primary"
      >
        {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        <span>Alert auto-resolution</span>
        {status && status.mode !== 'disabled' && <ModeBadge mode={status.mode} />}
      </button>

      {expanded && (
        <div className="mt-4 space-y-4">
          {loading && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner /> Loading…</div>}
          {saveError && <Alert variant="destructive">{saveError}</Alert>}
          {loadError && (
            <Alert variant="destructive">
              <p>{loadError}</p>
              <Button variant="outline" size="sm" className="mt-2" onClick={() => void loadData()} disabled={loading}>Try again</Button>
            </Alert>
          )}
          <p className="text-xs text-muted-foreground">{description}</p>
          {status && (
            <>
              <ModeSelector
                name={name}
                currentMode={status.mode}
                onChange={handleModeChange}
                disabled={saving}
                enabledLocked={!responseMode}
                descriptions={modeDescriptions}
              />
              {!responseMode && (
                <p className="text-xs text-muted-foreground">
                  <Info size={12} className="inline mr-1" />
                  Enabled requires Response mode: in read-only mode the backend never sends write requests.
                </p>
              )}
              {status.mode === 'enabled' && (
                <Alert variant="default" className="text-sm">
                  <AlertTriangle size={16} className="inline mr-1" />
                  {roleNotice}
                </Alert>
              )}
              <StatsStrip counts={status.counts} />
              <AutoResolveLastPass last={status.lastAutoResolve} />
              {status.dry_run_counts && (
                <>
                  <p className="text-xs text-muted-foreground">Dry run: would resolve</p>
                  <StatsStrip counts={status.dry_run_counts} />
                </>
              )}
              {receipts && (
                <ReceiptsTable
                  receipts={receipts}
                  sourceLabels={sourceLabels}
                  empty="No auto-resolve receipts yet. They appear once alerts that name their test are processed."
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ModeBadge({ mode }: { mode: AutoMode }) {
  return (
    <span className="ml-2 text-xs px-2 py-0.5 rounded bg-primary/10 text-primary font-medium">
      {mode === 'dry_run' ? 'Dry-run' : 'Enabled'}
    </span>
  );
}

interface ModeSelectorProps {
  name: string;
  currentMode: AutoMode;
  onChange: (mode: AutoMode) => void;
  disabled: boolean;
  enabledLocked?: boolean;
  descriptions: Record<AutoMode, string>;
}

function ModeSelector({ name, currentMode, onChange, disabled, enabledLocked, descriptions }: ModeSelectorProps) {
  const modes: Array<{ value: AutoMode; label: string }> = [
    { value: 'disabled', label: 'Disabled' },
    { value: 'dry_run', label: 'Dry-run' },
    { value: 'enabled', label: 'Enabled' },
  ];
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="text-sm font-medium text-foreground mb-2">Mode</legend>
      {modes.map((m) => {
        const locked = m.value === 'enabled' && enabledLocked;
        return (
          <label
            key={m.value}
            className={`flex items-start gap-3 p-3 border border-border rounded ${locked ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-raised/30'}`}
          >
            <input
              type="radio"
              name={name}
              value={m.value}
              checked={currentMode === m.value}
              onChange={() => onChange(m.value)}
              disabled={locked}
              className="mt-1"
            />
            <div className="flex-1">
              <div className="text-sm font-medium text-foreground">{m.label}</div>
              <div className="text-xs text-muted-foreground">{descriptions[m.value]}</div>
            </div>
          </label>
        );
      })}
    </fieldset>
  );
}

function StatsStrip({ counts }: { counts: ReceiptCounts }) {
  return (
    <div className="grid grid-cols-3 gap-2 text-center">
      {([['Last 24h', counts.last24h], ['Last 7d', counts.last7d], ['Last 30d', counts.last30d]] as const).map(([label, n]) => (
        <div key={label} className="p-2 border border-border rounded">
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className="text-lg font-semibold text-foreground">{n}</div>
        </div>
      ))}
    </div>
  );
}

/** Dry-run receipts say what would have happened; errors go through the shared receipt label. */
function receiptResult(r: Receipt): string {
  const described = describeAutoResolveReceipt({
    auto_resolved: true,
    auto_resolve_mode: r.auto_resolve_mode,
    auto_resolve_error: r.auto_resolve_error,
  });
  if (r.auto_resolve_error && described) return described.label;
  // A leftover dry_run_at on an alert a later enabled pass really resolved must not read as a dry run.
  const realResolve = !!r.auto_resolved_at && r.auto_resolve_mode !== 'dry_run';
  if (!realResolve && (r.auto_resolve_mode === 'dry_run' || r.auto_resolve_dry_run_at)) return 'Would resolve';
  return described ? 'Resolved' : '—';
}

function ReceiptsTable({ receipts, sourceLabels, empty }: { receipts: Receipt[]; sourceLabels: Record<string, string>; empty: string }) {
  if (receipts.length === 0) {
    return (
      <div className="text-sm text-muted-foreground italic py-4 text-center border border-dashed border-border rounded">
        <Info size={14} className="inline mr-1" />
        {empty}
      </div>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs text-muted-foreground uppercase border-b border-border">
          <tr>
            <th className="text-left p-2">When</th>
            <th className="text-left p-2">Alert</th>
            <th className="text-left p-2">Type</th>
            <th className="text-left p-2">Sev</th>
            <th className="text-left p-2">Result</th>
            <th className="text-left p-2">Test</th>
          </tr>
        </thead>
        <tbody>
          {receipts.map((r) => (
            <tr key={`${r.source_type}-${r.alert_id}`} className="border-b border-border/50">
              <td className="p-2 text-xs font-mono">{fmtTs(r.auto_resolved_at ?? r.auto_resolve_dry_run_at)}</td>
              <td className="p-2 truncate max-w-[240px]" title={r.alert_title}>{r.alert_title || r.alert_id}</td>
              <td className="p-2 text-xs">{r.source_type ? sourceLabels[r.source_type] ?? r.source_type : '—'}</td>
              <td className="p-2 text-xs">{r.severity}</td>
              <td className={`p-2 text-xs ${r.auto_resolve_error ? 'text-destructive' : ''}`}>{receiptResult(r)}</td>
              <td className="p-2 font-mono text-xs" title={r.achilles_test_uuid ?? ''}>{r.achilles_test_uuid ? r.achilles_test_uuid.slice(0, 8) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
