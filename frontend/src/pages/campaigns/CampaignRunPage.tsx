import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useParams, Link } from 'react-router-dom';
import { Download, Printer } from 'lucide-react';
import { PageContainer, PageHeader } from '@/components/endpoints/Layout';
import { Button } from '@/components/shared/ui/Button';
import { Alert } from '@/components/shared/ui/Alert';
import { Spinner } from '@/components/shared/ui/Spinner';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/shared/ui/Dialog';
import { RunReading } from '@/components/readings/RunReading';
import { RunOverride } from '@/components/readings/RunOverride';
import { useMarkGrid } from '@/pages/analytics/components/matrix/matrixGrid';
import { CONFIRMED_MARK } from '@/lib/edrVendors';
import { campaignsApi, type CellState, type RunMatrix, type RunNotice } from '@/services/api/campaigns';
import { summarizeTestVersion, versionHeader } from './testVersionSummary';

const POLL_MS = 15_000;
/** Printed columns per block: more than this and the matrix prints in blocks, one per page. */
const PRINT_COLS = 12;

const STATE_ORDER: CellState[] = [
  'protected', 'prevented', 'detected', 'unprotected', 'error', 'running', 'waiting_for_notice', 'not_run', 'na',
];

/** Same labels and order as Analytics. */
const STATE_LABEL: Record<CellState, string> = {
  waiting_for_notice: 'Waiting for notice',
  running: 'Running',
  protected: 'Protected',
  prevented: 'Prevented',
  detected: 'Detected',
  unprotected: 'Unprotected',
  error: 'Error',
  not_run: 'Not run',
  na: 'N/A',
};

/** Theme tokens only. Error is blue (info) so it never reads as Detected (amber). */
const STATE_CLASS: Record<CellState, string> = {
  waiting_for_notice: 'bg-raised text-muted',
  running: 'bg-raised text-foreground',
  protected: 'bg-success/15 text-success',
  prevented: 'bg-success/15 text-success',
  detected: 'bg-warning-dim text-warning',
  unprotected: 'bg-danger-dim text-danger',
  error: 'bg-info-dim text-info',
  not_run: 'bg-raised text-muted',
  na: 'bg-raised text-faint',
};

/**
 * The sign after the state of a cell that reads as it does because a person confirmed a reading's
 * proposal (the server says which). A character, so it prints with the cell; the line under the
 * totals spells it out.
 */
const CONFIRMED_SIGN = '†';
const stateText = (c: { state: CellState; confirmed?: string }) => (c.confirmed ? `${STATE_LABEL[c.state]} ${CONFIRMED_SIGN}` : STATE_LABEL[c.state]);
const stateName = (c: { state: CellState; confirmed?: string }) => (c.confirmed ? `${STATE_LABEL[c.state]} (${CONFIRMED_MARK})` : STATE_LABEL[c.state]);

const TERMINAL: CellState[] = ['protected', 'prevented', 'detected', 'unprotected', 'error', 'not_run'];
/** Counted as protected, like the Defense Score. */
const COVERED: CellState[] = ['protected', 'prevented', 'detected'];

type Cell = RunMatrix['cells'][string][string];
interface Axis {
  key: string;
  label: string;
  sub?: string;
  /** A test's version line (muted, under its name) and tooltip. */
  version?: { text: string; title: string };
}

/** Header tooltip: the name, then the version when there is one. */
function axisTitle(a: Axis): string {
  return a.version ? `${a.label}\n${a.version.title}` : a.label;
}

/**
 * The version basis sentence: 'compared' when some cell's version was compared with the synced
 * library (not_recorded needs no comparison); 'not_compared' when none was and some cell carries a
 * recorded version with no state (the library could not be read); null otherwise (no versions, or
 * all not recorded).
 */
function versionBasis(m: RunMatrix): 'compared' | 'not_compared' | null {
  const versions = Object.values(m.cells).flatMap((row) => Object.values(row).flatMap((c) => (c.version ? [c.version] : [])));
  if (versions.some((v) => v.state !== undefined && v.state !== 'not_recorded')) return 'compared';
  return versions.some((v) => v.state === undefined) ? 'not_compared' : null;
}

/** "covered/conclusive" for a row or column of cells, or "—" when nothing is conclusive. */
function coverage(cells: (Cell | undefined)[]): string {
  const covered = cells.filter((c) => c && COVERED.includes(c.state)).length;
  const conclusive = covered + cells.filter((c) => c?.state === 'unprotected').length;
  return conclusive === 0 ? '—' : `${covered}/${conclusive}`;
}

/** Hover text: outcome, reason, and the stage-by-stage result. */
function cellTitle(c: Cell): string | undefined {
  const lines = [c.reason ?? '', ...c.stages.map((s) => `${s.label}: ${s.outcome === 'skipped' ? 'skipped' : s.exit_code ?? '—'}`)];
  const text = lines.filter(Boolean).join('\n');
  return text || undefined;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out.length > 0 ? out : [[]];
}

/** Landscape while the run page is mounted, like the Analytics report: a named @page would add a blank page. */
function useLandscapePrint() {
  useEffect(() => {
    const style = document.createElement('style');
    style.setAttribute('data-campaign-print', '');
    style.textContent = '@page { size: landscape; margin: 10mm; }';
    document.head.appendChild(style);
    return () => style.remove();
  }, []);
}

function isUnsettled(m: RunMatrix): boolean {
  return m.totals.waiting_for_notice > 0 || m.totals.running > 0;
}

function progressPercent(m: RunMatrix): number {
  const t = m.totals;
  const applicable = STATE_ORDER.filter((s) => s !== 'na').reduce((n, s) => n + t[s], 0);
  if (applicable === 0) return 100;
  const done = TERMINAL.reduce((n, s) => n + t[s], 0);
  return Math.round((done / applicable) * 100);
}

const NOTICE_STATE_LABEL: Record<string, string> = {
  pending: 'pending',
  sent: 'sent',
  not_delivered: 'not delivered',
  overridden: 'overridden',
  skipped: 'skipped',
};

/** The notice record as one sentence: sent, released without notice, or none. */
function noticeRecordText(notice: RunNotice | null): string {
  if (!notice) return 'No pre-execution notice (notices off)';
  const tag = `Notice ${notice.run_tag}`;
  if (notice.state === 'sent') {
    const when = notice.sent_at ? ` ${new Date(notice.sent_at).toLocaleString()}` : '';
    const to = notice.recipients.length > 0 ? ` to ${notice.recipients.join(', ')}` : '';
    return `${tag} sent${when}${to}`;
  }
  if (notice.state === 'overridden') {
    const by = notice.override_by ? ` by ${notice.override_by}` : '';
    const at = notice.override_at ? ` at ${new Date(notice.override_at).toLocaleString()}` : '';
    const why = notice.override_reason ? `: ${notice.override_reason}` : '';
    return `${tag} released without notice${by}${at}${why}`;
  }
  return `${tag} · ${NOTICE_STATE_LABEL[notice.state] ?? notice.state}`;
}

export default function CampaignRunPage() {
  const { runId } = useParams<{ runId: string }>();
  useLandscapePrint();
  const [matrix, setMatrix] = useState<RunMatrix | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  // The cell whose detail is open, by test and agent: the matrix reloads under it.
  const [openCell, setOpenCell] = useState<{ test: string; agent: string } | null>(null);
  // The cells are one stop for the Tab key, moved through with the arrow keys: a run can have 5,000 of them.
  const { gridProps } = useMarkGrid();
  // While a cell's detail is open the keyboard stays in it, and closing it gives the focus back to the cell.
  const detail = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const detailOpen = openCell !== null;
  useEffect(() => {
    if (!detailOpen) return;
    detail.current?.querySelector<HTMLElement>('button')?.focus();
    return () => {
      if (opener.current?.isConnected) opener.current.focus();
    };
  }, [detailOpen]);
  const keepTabInDetail = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const stops = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button, a[href], [tabindex]:not([tabindex="-1"])'));
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (!first || !last) return;
    if (e.shiftKey ? document.activeElement === first : document.activeElement === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  };

  const load = useCallback(async () => {
    if (!runId) return;
    try {
      setMatrix(await campaignsApi.getRun(runId));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load run');
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  const unsettled = matrix !== null && isUnsettled(matrix);
  useEffect(() => {
    if (!unsettled) return;
    const id = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(id);
  }, [unsettled, load]);

  async function downloadCsv() {
    if (!runId || exporting) return;
    setExporting(true);
    try {
      const { blob, filename } = await campaignsApi.exportRunCsv(runId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename ?? `campaign-run-${runId}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export CSV');
    } finally {
      setExporting(false);
    }
  }

  if (!matrix) {
    return (
      <PageContainer>
        {error ? <Alert variant="destructive">{error}</Alert> : <div className="flex justify-center py-12"><Spinner /></div>}
      </PageContainer>
    );
  }

  const { run, tests, agents, cells, totals } = matrix;
  const percent = progressPercent(matrix);
  const notice = run.notice;

  // The longer list goes down the side, so the matrix grows downward, not sideways.
  const hostsAsRows = agents.length > tests.length;
  const testAxis: Axis[] = tests.map((t) => {
    const version = versionHeader(summarizeTestVersion(agents.map((a) => cells[t.uuid]?.[a.id])));
    return version ? { key: t.uuid, label: t.name, version } : { key: t.uuid, label: t.name };
  });
  const hostAxis: Axis[] = agents.map((a) => ({ key: a.id, label: a.hostname, sub: a.os }));
  const rows = hostsAsRows ? hostAxis : testAxis;
  const cols = hostsAsRows ? testAxis : hostAxis;
  const cellAt = (r: string, c: string): Cell | undefined =>
    hostsAsRows ? cells[c]?.[r] : cells[r]?.[c];
  const blocks = chunk(cols, PRINT_COLS);
  // The open cell as the matrix has it now; gone when a reload no longer has it.
  const openTest = openCell ? tests.find((t) => t.uuid === openCell.test) : undefined;
  const openAgent = openCell ? agents.find((a) => a.id === openCell.agent) : undefined;
  const openData = openCell ? cells[openCell.test]?.[openCell.agent] : undefined;
  const shown = openTest && openAgent && openData ? { test: openTest.name, host: openAgent.hostname, cell: openData } : null;
  const edrLine = matrix.edr.status === 'unavailable'
    ? 'EDR results unavailable: outcomes use test exit codes only'
    : matrix.edr.sources.length > 0 ? `EDR results from ${matrix.edr.sources.join(' and ')}` : null;
  const asOfLocal = new Date(matrix.as_of).toLocaleString();
  const basis = versionBasis(matrix);
  const anyConfirmed = Object.values(matrix.cells).some((row) => Object.values(row).some((c) => c.confirmed));
  const versionLine = (a: Axis) => a.version && (
    <span data-testid="test-version" className="block text-xs font-normal text-muted">{a.version.text}</span>
  );

  const table = (blockCols: Axis[], screen: boolean) => (
    <table className="w-full border-separate border-spacing-0 text-sm">
      <thead>
        <tr>
          <th className={`border-b border-border bg-surface px-3 py-2 text-left font-medium ${screen ? 'sticky left-0 top-0 z-30 print:static' : ''}`}>
            {hostsAsRows ? 'Host' : 'Test'}
          </th>
          {blockCols.map((c) => (
            <th
              key={c.key}
              title={axisTitle(c)}
              className={`min-w-[7rem] max-w-[14rem] border-b border-border bg-surface px-3 py-2 text-left align-bottom font-medium ${screen ? 'sticky top-0 z-20 print:static' : ''}`}
            >
              <span className="line-clamp-3 whitespace-normal">{c.label}</span>
              {c.sub && <span className="block text-xs font-normal text-muted">{c.sub}</span>}
              {versionLine(c)}
            </th>
          ))}
          <th className={`border-b border-l border-border bg-surface px-3 py-2 text-right font-medium ${screen ? 'sticky top-0 z-20 print:static' : ''}`}>
            Protected
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const rowCells = cols.map((c) => cellAt(r.key, c.key));
          return (
            <tr key={r.key}>
              <th
                scope="row"
                title={r.version ? axisTitle(r) : undefined}
                className={`border-b border-r border-border bg-background px-3 py-2 text-left font-normal ${screen ? 'sticky left-0 z-10 print:static' : ''}`}
              >
                {r.label}
                {r.sub && <span className="ml-2 text-xs text-muted">{r.sub}</span>}
                {versionLine(r)}
              </th>
              {blockCols.map((c) => {
                const cell = cellAt(r.key, c.key);
                if (!cell) return <td key={c.key} className="border-b border-border px-3 py-2" />;
                // A cell with a task opens its detail. The printed blocks stay plain text.
                const opens = screen && cell.task_id !== null;
                return (
                  <td
                    key={c.key}
                    data-state={cell.state}
                    title={cellTitle(cell)}
                    className={`whitespace-nowrap border-b border-border ${opens ? 'p-0' : 'px-3 py-2'} ${STATE_CLASS[cell.state]}`}
                  >
                    {opens ? (
                      <button
                        type="button"
                        aria-label={`${stateName(cell)}: ${hostsAsRows ? c.label : r.label} on ${hostsAsRows ? r.label : c.label}`}
                        data-matrix-mark
                        data-row={r.key}
                        data-col={c.key}
                        onClick={(e) => {
                          opener.current = e.currentTarget;
                          setOpenCell(hostsAsRows ? { test: c.key, agent: r.key } : { test: r.key, agent: c.key });
                        }}
                        className="block w-full cursor-pointer px-3 py-2 text-left hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
                      >
                        {stateText(cell)}
                      </button>
                    ) : stateText(cell)}
                  </td>
                );
              })}
              <td className="border-b border-l border-border px-3 py-2 text-right tabular-nums text-muted">
                {coverage(rowCells)}
              </td>
            </tr>
          );
        })}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row" className={`border-t border-border bg-surface px-3 py-2 text-left font-medium ${screen ? 'sticky bottom-0 left-0 z-30 print:static' : ''}`}>
            Protected
          </th>
          {blockCols.map((c) => (
            <td key={c.key} className={`border-t border-border bg-surface px-3 py-2 tabular-nums text-muted ${screen ? 'sticky bottom-0 z-20 print:static' : ''}`}>
              {coverage(rows.map((r) => cellAt(r.key, c.key)))}
            </td>
          ))}
          <td className={`border-l border-t border-border bg-surface px-3 py-2 text-right font-medium tabular-nums ${screen ? 'sticky bottom-0 z-20 print:static' : ''}`}>
            {totals.percent_protected === null ? '—' : `${totals.percent_protected}%`}
          </td>
        </tr>
      </tfoot>
    </table>
  );

  return (
    <PageContainer>
      <div className="campaign-run-print">
        <PageHeader
          title={run.campaign_name}
          description={run.framework_label ?? undefined}
          actions={(
            <div className="flex items-center gap-2 print:hidden">
              <Button variant="outline" onClick={() => window.print()}>
                <Printer className="w-4 h-4 mr-2" />Print
              </Button>
              <Button variant="outline" onClick={() => void downloadCsv()} disabled={exporting}>
                <Download className="w-4 h-4 mr-2" />Download CSV
              </Button>
            </div>
          )}
        />

        {error && <Alert variant="destructive" className="mb-4">{error}</Alert>}

        <dl className="mb-4 grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2">
          <div><dt className="inline text-muted">Started by </dt><dd className="inline">{run.started_by_name || run.started_by}</dd></div>
          <div><dt className="inline text-muted">Started </dt><dd className="inline">{new Date(run.started_at).toLocaleString()}</dd></div>
          <div className="sm:col-span-2">
            <dt className="sr-only">Pre-execution notice</dt>
            <dd data-testid="notice-record">{noticeRecordText(notice)}</dd>
          </div>
          <div className="sm:col-span-2">
            <dd className="inline font-medium">{`As of ${asOfLocal}`}</dd>
            {edrLine && (
              <dd data-testid="edr-line" className={`inline ${matrix.edr.status === 'unavailable' ? 'text-warning' : 'text-muted'}`}>
                {` · ${edrLine}`}
              </dd>
            )}
            {basis && (
              <dd data-testid="version-basis" className="inline text-muted">
                {basis === 'compared'
                  ? ` · Version states compare each test with the synced test library as of ${asOfLocal}.`
                  : ' · Version states could not be compared with the test library when this page was generated.'}
              </dd>
            )}
          </div>
        </dl>

        <div className="mb-4">
          <div className="mb-1 flex justify-between text-sm">
            <span className="text-muted">Progress</span>
            <span>{`${percent}%`}</span>
          </div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-2 overflow-hidden rounded bg-raised"
          >
            <div className="h-full bg-accent" style={{ width: `${percent}%` }} />
          </div>
        </div>

        <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
          <div>
            <span className="text-muted">Protected </span>
            <span data-testid="percent-protected" className="text-lg font-semibold">
              {totals.percent_protected === null ? '—' : `${totals.percent_protected}%`}
            </span>
          </div>
          {STATE_ORDER.map((s) => (
            <span key={s} className="text-muted">
              {`${STATE_LABEL[s]}: `}<span className="text-foreground">{totals[s]}</span>
            </span>
          ))}
          <span className="basis-full text-xs text-faint">
            Prevented and Detected count as protected, as in the Defense Score. Hover a cell for the reason and each stage&apos;s result; select one for its detail (arrow keys move between them).
          </span>
          {anyConfirmed && (
            <span data-testid="confirmed-legend" className="basis-full text-xs text-muted">
              {`${CONFIRMED_SIGN} ${CONFIRMED_MARK}, not by the rules alone.`}
            </span>
          )}
        </div>

        <div {...gridProps} className={`campaign-matrix-scroll max-h-[70vh] overflow-auto rounded-[10px] border border-border ${blocks.length > 1 ? 'print:hidden' : ''}`}>
          {table(cols, true)}
        </div>
        {blocks.length > 1 && (
          <div className="hidden print:block" data-testid="print-blocks">
            {blocks.map((b, i) => (
              <div key={i} className={i > 0 ? 'break-before-page' : ''}>
                {table(b, false)}
              </div>
            ))}
          </div>
        )}

        <p className="mt-4 text-sm print:hidden">
          <Link to="/tasks/campaigns" className="text-accent hover:underline">Back to campaigns</Link>
        </p>

        {shown && (
          <div ref={detail} role="dialog" aria-modal="true" aria-label={`${shown.test} on ${shown.host}`} onKeyDown={keepTabInDetail} className="print:hidden">
            <Dialog open onClose={() => setOpenCell(null)}>
              <DialogHeader onClose={() => setOpenCell(null)}>
                <DialogTitle>{shown.test}</DialogTitle>
                <DialogDescription>{shown.host}</DialogDescription>
              </DialogHeader>
              <DialogContent className="pt-0">
                <span data-testid="cell-detail-state" className={`rounded px-1.5 py-0.5 font-mono text-[11px] uppercase ${STATE_CLASS[shown.cell.state]}`}>
                  {STATE_LABEL[shown.cell.state]}
                </span>
                {shown.cell.confirmed && <span data-testid="cell-detail-confirmed" className="ml-2 text-[11px] text-muted">{CONFIRMED_MARK}</span>}
                {shown.cell.reason && <p className="mt-2 text-xs text-muted">{shown.cell.reason}</p>}
                {shown.cell.edr && <p className="mt-1 text-xs text-muted">{shown.cell.edr}</p>}
                {shown.cell.stages.length > 0 && (
                  <ul aria-label="Stages" className="mt-2 space-y-0.5 text-xs text-muted">
                    {shown.cell.stages.map((st, i) => (
                      <li key={i} className="flex justify-between gap-3">
                        <span className="min-w-0 break-words">{st.label}</span>
                        <span className="shrink-0 font-mono text-faint">{st.outcome === 'skipped' ? 'skipped' : st.exit_code ?? '—'}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <RunOverride taskId={shown.cell.task_id} listNote="The evidence matrix shows the new verdict when the page is read again." className="mt-3" />
                <RunReading taskId={shown.cell.task_id} className="mt-3" />
              </DialogContent>
            </Dialog>
          </div>
        )}
      </div>
    </PageContainer>
  );
}
