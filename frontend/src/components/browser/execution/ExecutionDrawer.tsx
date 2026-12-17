import { useState, useEffect, useCallback, useMemo } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/shared/ui/Button';
import { Alert } from '@/components/shared/ui/Alert';
import { agentApi } from '@/services/api/agent';
import { browserApi } from '@/services/api/browser';
import { analyticsApi, type IndexInfo } from '@/services/api/analytics';
import { integrationsApi } from '@/services/api/integrations';
import type { AgentSummary } from '@/types/agent';
import type { TestMetadata, BuildInfo } from '@/types/test';
import type { RunRecencyData } from '@/lib/testRunRecency';
import AgentSelector from './AgentSelector';
import ExecutionConfig, { type ExecutionConfigState, getDefaultConfigState } from './ExecutionConfig';
import DrawerBuildSection from './DrawerBuildSection';
import { dispatchRuns, dispatchMessage, isScheduleValid, type DispatchRun } from './dispatchRuns';
import { useCapabilities } from '@/hooks/useCapabilities';

interface ExecutionDrawerProps {
  open: boolean;
  onClose: () => void;
  tests: TestMetadata[];
  onTasksCreated?: () => void;
}

export default function ExecutionDrawer({ open, onClose, tests, onTasksCreated }: ExecutionDrawerProps) {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [targetAgentIds, setTargetAgentIds] = useState<string[]>([]);

  // The batch route (one notice per multi-test run) exists only where pre-execution
  // notices do; Vercel/serverless has no /tasks/batch, so fall back to per-test POSTs.
  const { preExecutionNotices, randomizedOnce, testRunRecency } = useCapabilities();

  // Run history per agent (the selected tests, and any test); null hides the picker's
  // "Not run" filter (backend without the route, or the request failed).
  const [recency, setRecency] = useState<RunRecencyData | null>(null);

  const [builds, setBuilds] = useState<Map<string, BuildInfo | null>>(new Map());
  const [buildsLoading, setBuildsLoading] = useState(false);

  const [availableIndices, setAvailableIndices] = useState<IndexInfo[]>([]);
  const [indicesLoading, setIndicesLoading] = useState(false);
  const [azureConfigured, setAzureConfigured] = useState<boolean | null>(null);

  const [config, setConfig] = useState<ExecutionConfigState>(getDefaultConfigState);
  const [creating, setCreating] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  // Fetch data when drawer opens
  useEffect(() => {
    if (!open || tests.length === 0) return;

    setAgentsLoading(true);
    // Target picker needs the whole active fleet, not a single page — override the
    // backend's default limit of 50 (listAgents pagination) so all agents are selectable.
    agentApi.listAgents({ status: 'active', limit: 1000 })
      .then((result) => setAgents(result.agents))
      .catch(() => {})
      .finally(() => setAgentsLoading(false));

    setRecency(null);
    if (testRunRecency) {
      agentApi.getTestRecency(tests.map((t) => t.uuid))
        .then(setRecency)
        .catch(() => setRecency(null));
    }

    setBuildsLoading(true);
    Promise.all(
      tests.map(async (test) => {
        try {
          const info = await browserApi.getBuildInfo(test.uuid);
          return [test.uuid, info] as const;
        } catch {
          return [test.uuid, null] as const;
        }
      })
    ).then((entries) => {
      setBuilds(new Map(entries));
    }).finally(() => setBuildsLoading(false));

    setIndicesLoading(true);
    analyticsApi.listIndices()
      .then((indices) => {
        setAvailableIndices(indices);
      })
      .catch(() => setAvailableIndices([]))
      .finally(() => setIndicesLoading(false));

    integrationsApi.getAzureSettings()
      .then((s) => setAzureConfigured(s.configured))
      .catch(() => setAzureConfigured(false));
  }, [open, tests, testRunRecency]);

  const handleClose = useCallback(() => {
    setTargetAgentIds([]);
    setConfig(getDefaultConfigState());
    setResult(null);
    setBuilds(new Map());
    onClose();
  }, [onClose]);

  // Escape key
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') handleClose();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, handleClose]);

  function handleBuildComplete(uuid: string, info: BuildInfo) {
    setBuilds((prev) => new Map(prev).set(uuid, info));
  }

  function handleConfigChange(updates: Partial<ExecutionConfigState>) {
    setConfig((prev) => ({ ...prev, ...updates }));
  }

  const testUuids = useMemo(() => tests.map((t) => t.uuid), [tests]);

  // All tests must have builds to proceed
  const allBuilt = tests.every((t) => builds.get(t.uuid)?.exists);

  // Check for tests needing Azure credentials
  const hasAzureIntegrationTest = tests.some(
    (t) => t.integrations?.includes('azure') || t.subcategory === 'identity-tenant'
  );
  const needsAzureWarning = hasAzureIntegrationTest && azureConfigured === false;

  const isFormValid = targetAgentIds.length > 0 && allBuilt && !needsAzureWarning && isScheduleValid(config);

  async function handleExecute() {
    if (!isFormValid) return;

    setCreating(true);
    try {
      const selectedAgent = agents.find((a) => targetAgentIds.includes(a.id));
      const orgId = selectedAgent?.org_id ?? 'default';

      // One run per built test in the selection, each to the selected agents
      const built: DispatchRun[] = tests.flatMap((test) => {
        const buildInfo = builds.get(test.uuid);
        return buildInfo?.exists
          ? [{ test, binaryName: buildInfo.filename ?? '', agentIds: targetAgentIds }]
          : [];
      });

      const result = await dispatchRuns(built, config, orgId, { preExecutionNotices });
      setResult(dispatchMessage(result, targetAgentIds.length, built.length - result.sent.length));
      if (result.created > 0) onTasksCreated?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create';
      setResult(`Error: ${message}`);
    } finally {
      setCreating(false);
    }
  }

  if (!open) return null;

  const isBatch = tests.length > 1;
  const anyNeedsBuild = !allBuilt && !buildsLoading;

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/30 z-40"
        onClick={handleClose}
      />

      {/* Drawer panel */}
      <div className="fixed inset-y-0 right-0 w-[420px] bg-card border-l border-border shadow-xl z-50 flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-border shrink-0">
          <div className="min-w-0">
            {isBatch ? (
              <h2 className="text-lg font-semibold">{tests.length} tests selected</h2>
            ) : (
              <>
                <h2 className="text-lg font-semibold truncate">{tests[0]?.name}</h2>
                <div className="flex items-center gap-2 mt-1 text-xs text-muted-foreground">
                  {tests[0]?.techniques.slice(0, 2).map((t) => (
                    <span key={t} className="bg-raised rounded px-1.5 py-0.5 font-mono">{t}</span>
                  ))}
                  {(tests[0]?.techniques.length ?? 0) > 2 && (
                    <span>+{tests[0].techniques.length - 2}</span>
                  )}
                </div>
              </>
            )}
          </div>
          <Button variant="ghost" size="icon" onClick={handleClose} className="shrink-0">
            <X className="w-4 h-4" />
          </Button>
        </div>

        {/* Scrollable content */}
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {result ? (
            <div className="text-center py-8">
              <p className="text-lg font-medium mb-4">{result}</p>
              <Button onClick={handleClose}>Close</Button>
            </div>
          ) : (
            <>
              {/* Build Status */}
              {(anyNeedsBuild || buildsLoading) && (
                <DrawerBuildSection
                  builds={builds}
                  onBuildComplete={handleBuildComplete}
                  loading={buildsLoading}
                />
              )}

              {/* Azure warning */}
              {needsAzureWarning && (
                <Alert variant="destructive">
                  <div>
                    <p className="font-medium">Azure credentials not configured</p>
                    <p className="text-sm mt-1">
                      This test requires Azure / Entra ID service principal credentials.
                      Configure them in <strong>Settings &rarr; Integrations &rarr; Azure / Entra ID</strong> before executing.
                    </p>
                  </div>
                </Alert>
              )}

              {/* Agent Selector */}
              <AgentSelector
                agents={agents}
                targetAgentIds={targetAgentIds}
                onSelectionChange={setTargetAgentIds}
                loading={agentsLoading}
                testUuids={testUuids}
                recency={recency}
              />

              {/* Execution Config */}
              <ExecutionConfig
                allowRandomizedOnce={randomizedOnce}
                config={config}
                onChange={handleConfigChange}
                availableIndices={availableIndices}
                indicesLoading={indicesLoading}
              />
            </>
          )}
        </div>

        {/* Footer */}
        {!result && (
          <div className="flex items-center justify-end gap-2 p-4 border-t border-border shrink-0">
            <Button variant="outline" onClick={handleClose}>Cancel</Button>
            <Button onClick={handleExecute} disabled={creating || !isFormValid}>
              {creating
                ? 'Creating...'
                : config.activeTab === 'schedule'
                  ? `Schedule (${targetAgentIds.length})`
                  : `Execute (${targetAgentIds.length})`
              }
            </Button>
          </div>
        )}
      </div>
    </>
  );
}
