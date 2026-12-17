import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { Button } from '@/components/shared/ui/Button';
import { Alert } from '@/components/shared/ui/Alert';
import { agentApi } from '@/services/api/agent';
import { browserApi } from '@/services/api/browser';
import { analyticsApi, type IndexInfo, type RetestPlan } from '@/services/api/analytics';
import { integrationsApi } from '@/services/api/integrations';
import type { AgentSummary } from '@/types/agent';
import type { TestMetadata, BuildInfo } from '@/types/test';
import { resolveRetest, initialSelection, queuedRunKeys, runKey, LEFT_OUT_TEXT } from '@/lib/retestPlan';
import { formatCount } from '@/pages/dashboard/scoreMovementView';
import ExecutionConfig, { type ExecutionConfigState, getDefaultConfigState } from './ExecutionConfig';
import DrawerBuildSection from './DrawerBuildSection';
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

const AGENT_PAGE = 1000;
const RECENCY_CHUNK = 100;
const LOAD_ERROR = "Couldn't load the agents and tests for this re-test, try again later";

interface Loaded {
  agents: AgentSummary[];
  library: Map<string, TestMetadata>;
  queued: Set<string>;
}

/** The last dispatch's message; `done` when every request succeeded. */
interface Outcome {
  message: string;
  done: boolean;
}

/** Every active agent: a host missing from the first page would be wrongly left out. */
async function loadActiveAgents(): Promise<AgentSummary[]> {
  const agents: AgentSummary[] = [];
  for (;;) {
    const page = await agentApi.listAgents({ status: 'active', limit: AGENT_PAGE, offset: agents.length });
    agents.push(...page.agents);
    if (page.agents.length === 0 || agents.length >= page.total) return agents;
  }
}

/** Runs already waiting or running; a failed request only means no "already queued" labels. */
async function loadQueued(uuids: string[]): Promise<Set<string>> {
  const chunks: string[][] = [];
  for (let i = 0; i < uuids.length; i += RECENCY_CHUNK) chunks.push(uuids.slice(i, i + RECENCY_CHUNK));
  try {
    const answers = await Promise.all(chunks.map((chunk) => agentApi.getTestRecency(chunk)));
    return queuedRunKeys({ testUuids: uuids, runs: answers.flatMap((a) => a.runs), agents: [] });
  } catch {
    return new Set();
  }
}

async function loadBuilds(uuids: string[]): Promise<Map<string, BuildInfo | null>> {
  const entries = await Promise.all(
    uuids.map(async (uuid) => {
      try {
        return [uuid, await browserApi.getBuildInfo(uuid)] as const;
      } catch {
        return [uuid, null] as const;
      }
    }),
  );
  return new Map(entries);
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

  // Bumped on every reset, so a dispatch that ends after the pane was closed
  // or reopened writes nothing into it.
  const sessionRef = useRef(0);
  const creatingRef = useRef(false);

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
        const library = new Map(tests.map((t) => [t.uuid, t]));
        const uuids = [...new Set(plan.tests.map((t) => t.testUuid))].filter((u) => library.has(u));
        void loadBuilds(uuids).then((map) => {
          if (cancelled) return;
          setBuilds(map);
          setBuildsLoading(false);
        });
        const queued = testRunRecency ? await loadQueued(uuids) : new Set<string>();
        if (cancelled) return;
        const { groups } = resolveRetest(plan, agents, library, queued);
        setSelection(initialSelection(groups));
        setExpanded(new Set(groups.length > 3 ? [] : groups.map((g) => g.test.uuid)));
        setLoaded({ agents, library, queued });
      })
      .catch(() => {
        if (cancelled) return;
        setLoadFailed(true);
        setBuildsLoading(false);
      });

    return () => { cancelled = true; };
  }, [open, plan, testRunRecency, resetState]);

  const handleClose = useCallback(() => {
    resetState();
    onClose();
  }, [onClose, resetState]);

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
  const needsAzureWarning = azureConfigured === false && groups.some(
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
      if (result.created > 0) onTasksCreated?.();
      if (session !== sessionRef.current) return;
      const agentCount = new Set(runs.flatMap((r) => r.agentIds)).size;
      setOutcome({
        message: dispatchMessage(result, agentCount, runs.length - result.sent.length),
        done: !result.failure,
      });
      setRemoved((prev) => new Set([...prev, ...result.sent]));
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

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 bg-black/30 z-40" onClick={handleClose} />

      {/* Drawer panel */}
      <div className="fixed inset-y-0 right-0 w-[420px] bg-card border-l border-border shadow-xl z-50 flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-border shrink-0">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold truncate">{`Re-test · ${title}`}</h2>
            {loaded && (
              <p className="mt-1 text-xs text-muted-foreground">{`${sending.length} test(s) · ${tickedRuns} run(s)`}</p>
            )}
            {plan?.truncated && (
              <p className="mt-1 text-xs text-warning">{`Showing the first 5,000 of ${formatCount(plan.runs)} runs.`}</p>
            )}
          </div>
          <Button variant="ghost" size="icon" onClick={handleClose} className="shrink-0" aria-label="Close">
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
                  {groups.map((g) => {
                    const uuid = g.test.uuid;
                    const isOpen = expanded.has(uuid);
                    const needsBuild = !buildsLoading && g.ticked.length > 0 && !builds.get(uuid)?.exists;
                    return (
                      <div key={uuid} role="group" aria-label={g.test.name} className="border border-border rounded-lg p-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => toggleIn(setExpanded, uuid)}
                            className="flex items-center gap-1 min-w-0 flex-1 text-left text-sm font-medium"
                          >
                            {isOpen ? <ChevronDown className="w-4 h-4 shrink-0" /> : <ChevronRight className="w-4 h-4 shrink-0" />}
                            <span className="truncate">{g.test.name}</span>
                          </button>
                          <span className="text-xs text-muted-foreground shrink-0">
                            {`${g.ticked.length} of ${g.hosts.length} host(s)`}
                          </span>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Remove ${g.test.name}`}
                            onClick={() => setRemoved((prev) => new Set(prev).add(uuid))}
                          >
                            Remove
                          </Button>
                        </div>
                        {needsBuild && (
                          <div className="mt-2">
                            <DrawerBuildSection
                              builds={new Map([[uuid, builds.get(uuid) ?? null]])}
                              onBuildComplete={handleBuildComplete}
                            />
                          </div>
                        )}
                        {isOpen && (
                          <div className="mt-1 pl-5">
                            {g.hosts.map((h) => {
                              const key = runKey(uuid, h.agent.id);
                              return (
                                <label key={key} className="flex items-center gap-2 py-1 text-sm cursor-pointer">
                                  <input
                                    type="checkbox"
                                    className="h-4 w-4 appearance-auto accent-primary"
                                    checked={selection.has(key)}
                                    onChange={() => toggleIn(setSelection, key)}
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
                  })}
                </div>
              )}

              {resolved.leftOut.length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold uppercase text-muted-foreground mb-2">
                    {`Left out (${resolved.leftOut.length})`}
                  </h3>
                  <ul className="space-y-1">
                    {resolved.leftOut.map((entry, i) => (
                      <li key={`${entry.testUuid}|${entry.hostname ?? ''}|${i}`} className="flex items-center gap-2 text-sm">
                        <span className="truncate">
                          {entry.hostname ? `${entry.hostname} · ${entry.testName}` : entry.testName}
                        </span>
                        <span className="ml-auto text-xs text-muted-foreground shrink-0">{LEFT_OUT_TEXT[entry.reason]}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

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
            <Button variant="outline" onClick={handleClose}>Cancel</Button>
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
