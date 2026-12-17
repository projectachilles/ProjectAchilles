import { useState, useEffect, useCallback, useId, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { Button } from '@/components/shared/ui/Button';
import { Alert } from '@/components/shared/ui/Alert';
import { browserApi } from '@/services/api/browser';
import { analyticsApi, type IndexInfo, type RetestPlan } from '@/services/api/analytics';
import { integrationsApi } from '@/services/api/integrations';
import type { AgentSummary } from '@/types/agent';
import type { TestMetadata, BuildInfo } from '@/types/test';
import { resolveRetest, initialSelection, runKey } from '@/lib/retestPlan';
import ExecutionConfig, { type ExecutionConfigState, getDefaultConfigState } from './ExecutionConfig';
import RetestGroupCard, { LeftOutList } from './RetestGroupCard';
import { loadActiveAgents, loadQueued, loadBuilds } from './retestLoad';
import { dispatchRuns, dispatchMessage, isScheduleValid, type DispatchRun } from './dispatchRuns';
import { useCapabilities } from '@/hooks/useCapabilities';

export interface RetestDrawerProps {
  open: boolean;
  onClose: () => void;
  /** The list's label, e.g. "Not re-tested". */
  title: string;
  plan: RetestPlan | null;
  onTasksCreated?: () => void;
}

const LOAD_ERROR = "Couldn't load the agents and tests for this re-test, try again later";

/** More groups or hosts than this and the groups start collapsed. */
const EXPAND_MAX_GROUPS = 3;
const EXPAND_MAX_HOSTS = 200;

function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

interface Loaded {
  agents: AgentSummary[];
  library: Map<string, TestMetadata>;
  queued: Set<string>;
  /** The queued-runs request failed: no host is marked as queued. */
  queuedUnknown: boolean;
}

/** The last dispatch's message; `done` when every request succeeded. */
interface Outcome {
  message: string;
  done: boolean;
}

export default function RetestDrawer({ open, onClose, title, plan, onTasksCreated }: RetestDrawerProps) {
  const { preExecutionNotices, randomizedOnce, testRunRecency } = useCapabilities();

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [builds, setBuilds] = useState<Map<string, BuildInfo | null>>(new Map());
  const [buildsLoading, setBuildsLoading] = useState(false);
  const [availableIndices, setAvailableIndices] = useState<IndexInfo[]>([]);
  const [indicesLoading, setIndicesLoading] = useState(false);
  const [azureConfigured, setAzureConfigured] = useState<boolean | null>(null);

  /** Test uuids taken out of the pane: removed by the operator, or sent. */
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  /** runKeys of the ticked hosts. */
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [config, setConfig] = useState<ExecutionConfigState>(getDefaultConfigState);
  const [creating, setCreating] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  // Bumped on every reset, so a dispatch that ends after the pane was reset
  // (it cannot be closed while sending, but a new plan reloads it) writes
  // nothing into it.
  const sessionRef = useRef(0);
  const creatingRef = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  const resetState = useCallback(() => {
    sessionRef.current++;
    setLoaded(null);
    setLoadFailed(false);
    setBuilds(new Map());
    setAzureConfigured(null);
    setRemoved(new Set());
    setSelection(new Set());
    setExpanded(new Set());
    setConfig(getDefaultConfigState());
    setCreating(false);
    setOutcome(null);
  }, []);

  useEffect(() => {
    if (!open || !plan) return;
    let cancelled = false;
    resetState();

    setIndicesLoading(true);
    analyticsApi.listIndices()
      .then((indices) => { if (!cancelled) setAvailableIndices(indices); })
      .catch(() => { if (!cancelled) setAvailableIndices([]); })
      .finally(() => { if (!cancelled) setIndicesLoading(false); });

    integrationsApi.getAzureSettings()
      .then((s) => { if (!cancelled) setAzureConfigured(s.configured); })
      .catch(() => { if (!cancelled) setAzureConfigured(false); });

    setBuildsLoading(true);
    Promise.all([loadActiveAgents(), browserApi.getAllTests()])
      .then(async ([agents, tests]) => {
        if (cancelled) return;
        // A library with no test at all is a failed read, not a list of left-out tests.
        if (tests.length === 0) throw new Error('empty test library');
        const library = new Map(tests.map((t) => [t.uuid, t]));
        const uuids = [...new Set(plan.tests.map((t) => t.testUuid))].filter((u) => library.has(u));
        // Builds only for the tests that have a host to run on.
        const grouped = resolveRetest(plan, agents, library, new Set()).groups.map((g) => g.test.uuid);
        void loadBuilds(grouped).then((map) => {
          if (cancelled) return;
          setBuilds(map);
          setBuildsLoading(false);
        });
        const { queued, failed } = testRunRecency
          ? await loadQueued(uuids)
          : { queued: new Set<string>(), failed: false };
        if (cancelled) return;
        const { groups } = resolveRetest(plan, agents, library, queued);
        const hostCount = groups.reduce((n, g) => n + g.hosts.length, 0);
        const collapse = groups.length > EXPAND_MAX_GROUPS || hostCount > EXPAND_MAX_HOSTS;
        setSelection(initialSelection(groups));
        setExpanded(new Set(collapse ? [] : groups.map((g) => g.test.uuid)));
        setLoaded({ agents, library, queued, queuedUnknown: failed });
      })
      .catch(() => {
        if (cancelled) return;
        setLoadFailed(true);
        setBuildsLoading(false);
      });

    return () => { cancelled = true; };
  }, [open, plan, testRunRecency, resetState]);

  // The pane cannot be closed while a dispatch is in flight: its outcome must be shown.
  const handleClose = useCallback(() => {
    if (creatingRef.current) return;
    resetState();
    onClose();
  }, [onClose, resetState]);

  // Focus moves into the pane when it opens and goes back to what had it on close.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => opener?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') handleClose();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, handleClose]);

  const resolved = useMemo(
    () => (loaded && plan ? resolveRetest(plan, loaded.agents, loaded.library, loaded.queued) : null),
    [plan, loaded],
  );

  // Per remaining test, the hosts ticked for it.
  const groups = useMemo(
    () => (resolved?.groups ?? [])
      .filter((g) => !removed.has(g.test.uuid))
      .map((g) => ({ ...g, ticked: g.hosts.filter((h) => selection.has(runKey(g.test.uuid, h.agent.id))) })),
    [resolved, removed, selection],
  );
  const sending = groups.filter((g) => g.ticked.length > 0);
  const tickedRuns = sending.reduce((n, g) => n + g.ticked.length, 0);
  const allBuilt = sending.every((g) => builds.get(g.test.uuid)?.exists);
  // Like the build check: a test with no ticked host is not sent, so it never blocks.
  const needsAzureWarning = azureConfigured === false && sending.some(
    (g) => g.test.integrations?.includes('azure') || g.test.subcategory === 'identity-tenant',
  );
  const canExecute = tickedRuns > 0 && allBuilt && !needsAzureWarning && isScheduleValid(config) && !creating;

  function toggleIn(setter: typeof setSelection, key: string) {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function handleBuildComplete(uuid: string, info: BuildInfo) {
    setBuilds((prev) => new Map(prev).set(uuid, info));
  }

  async function handleExecute() {
    if (!canExecute || creatingRef.current) return;
    creatingRef.current = true;
    const session = sessionRef.current;
    setCreating(true);
    setOutcome(null);
    try {
      const runs: DispatchRun[] = sending.map((g) => ({
        test: { uuid: g.test.uuid, name: g.test.name },
        binaryName: builds.get(g.test.uuid)?.filename ?? '',
        agentIds: g.ticked.map((h) => h.agent.id),
      }));
      const orgId = sending[0]?.ticked[0]?.agent.org_id ?? 'default';
      const result = await dispatchRuns(runs, config, orgId, { preExecutionNotices });
      if (session === sessionRef.current) {
        const agentCount = new Set(runs.flatMap((r) => r.agentIds)).size;
        setOutcome({
          message: dispatchMessage(result, agentCount, runs.length - result.sent.length),
          done: !result.failure,
        });
        setRemoved((prev) => new Set([...prev, ...result.sent]));
      }
      if (result.created > 0) {
        // Last, and on its own: a failing callback must not hide what was created.
        try {
          onTasksCreated?.();
        } catch {
          // The dispatch result above stands.
        }
      }
    } catch (err) {
      if (session === sessionRef.current) {
        setOutcome({ message: `Error: ${err instanceof Error ? err.message : 'Failed to create'}`, done: false });
      }
    } finally {
      creatingRef.current = false;
      if (session === sessionRef.current) setCreating(false);
    }
  }

  if (!open) return null;

  const done = outcome?.done === true;
  // Runs the plan holds (it can be cut at the server's limit).
  const heldRuns = plan ? plan.tests.reduce((n, t) => n + t.hostnames.length, 0) : 0;

  return (
    <>
      {/* Backdrop */}
      <div data-testid="retest-backdrop" className="fixed inset-0 bg-black/30 z-40" onClick={handleClose} />

      {/* Drawer panel */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="fixed inset-y-0 right-0 w-[420px] bg-card border-l border-border shadow-xl z-50 flex flex-col outline-none"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-border shrink-0">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold truncate">{`Re-test · ${title}`}</h2>
            {loaded && !done && (
              <p className="mt-1 text-xs text-muted-foreground">{`${sending.length} test(s) · ${tickedRuns} run(s)`}</p>
            )}
            {plan?.truncated && (
              <p className="mt-1 text-xs text-warning">
                {`Showing the first ${formatNumber(heldRuns)} of ${formatNumber(plan.runs)} runs.`}
              </p>
            )}
          </div>
          <Button variant="ghost" size="icon" onClick={handleClose} disabled={creating} className="shrink-0" aria-label="Close">
            <X className="w-4 h-4" />
          </Button>
        </div>

        {/* Scrollable content */}
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {done ? (
            <div className="text-center py-8 space-y-3">
              <p className="text-lg font-medium">{outcome.message}</p>
              <p className="text-sm text-muted-foreground">The list updates when the results arrive.</p>
              <div className="flex items-center justify-center gap-2 pt-2">
                <Link to="/tasks" className="text-sm text-primary hover:underline">View in Tasks</Link>
                <Button onClick={handleClose}>Close</Button>
              </div>
            </div>
          ) : loadFailed ? (
            <Alert variant="destructive">
              <p>{LOAD_ERROR}</p>
            </Alert>
          ) : !plan ? (
            <p className="text-sm text-muted-foreground">Nothing in this list can be re-tested from here.</p>
          ) : !resolved ? (
            <p className="text-sm text-muted-foreground py-3 text-center">Loading agents and tests...</p>
          ) : (
            <>
              {outcome && (
                <Alert variant="destructive">
                  <p>{outcome.message}</p>
                </Alert>
              )}

              {needsAzureWarning && (
                <Alert variant="destructive">
                  <div>
                    <p className="font-medium">Azure credentials not configured</p>
                    <p className="text-sm mt-1">
                      A test in this re-test requires Azure / Entra ID service principal credentials.
                      Configure them in <strong>Settings &rarr; Integrations &rarr; Azure / Entra ID</strong>, or remove the test.
                    </p>
                  </div>
                </Alert>
              )}

              {groups.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nothing in this list can be re-tested from here.</p>
              ) : (
                <div className="space-y-2">
                  {tickedRuns === 0 && (
                    <p className="text-sm text-muted-foreground">Nothing is selected. Tick a host to re-test it.</p>
                  )}
                  {buildsLoading && <p className="text-xs text-muted-foreground">Checking builds...</p>}
                  {loaded?.queuedUnknown && (
                    <p className="text-xs text-muted-foreground">Couldn&apos;t check for queued runs.</p>
                  )}
                  {groups.map((g) => (
                    <RetestGroupCard
                      key={g.test.uuid}
                      group={g}
                      ticked={g.ticked}
                      selection={selection}
                      expanded={expanded.has(g.test.uuid)}
                      build={!buildsLoading && !builds.get(g.test.uuid)?.exists
                        ? { info: builds.get(g.test.uuid) ?? null, onBuildComplete: handleBuildComplete }
                        : undefined}
                      onToggleExpanded={() => toggleIn(setExpanded, g.test.uuid)}
                      onToggleHost={(key) => toggleIn(setSelection, key)}
                      onRemove={() => setRemoved((prev) => new Set(prev).add(g.test.uuid))}
                    />
                  ))}
                </div>
              )}

              <LeftOutList entries={resolved.leftOut} />

              <ExecutionConfig
                allowRandomizedOnce={randomizedOnce}
                config={config}
                onChange={(updates) => setConfig((prev) => ({ ...prev, ...updates }))}
                availableIndices={availableIndices}
                indicesLoading={indicesLoading}
              />
            </>
          )}
        </div>

        {/* Footer */}
        {!done && (
          <div className="flex items-center justify-end gap-2 p-4 border-t border-border shrink-0">
            <Button variant="outline" onClick={handleClose} disabled={creating}>Cancel</Button>
            {resolved && (
              <Button onClick={handleExecute} disabled={!canExecute}>
                {creating
                  ? 'Creating...'
                  : config.activeTab === 'schedule'
                    ? `Schedule (${tickedRuns})`
                    : `Execute (${tickedRuns})`}
              </Button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
