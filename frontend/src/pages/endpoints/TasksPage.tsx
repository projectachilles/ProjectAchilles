import { useEffect, useState, useCallback, useRef } from 'react';
import { usePolling } from '@/hooks/usePolling';
import { useViewportFill } from '@/hooks/useViewportFill';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, RefreshCw, Search, X, Trash2, ChevronsLeft, ChevronLeft, ChevronRight, ChevronsRight } from 'lucide-react';
import { agentApi } from '@/services/api/agent';
import type { AgentMetrics, AgentTask, TaskBreakdownRow, TaskGroup, TaskStatus, TaskType, Schedule } from '@/types/agent';
import { PageContainer, PageHeader } from '@/components/endpoints/Layout';
import TaskStream from '@/components/endpoints/tasks/TaskStream';
import { findRun } from '@/components/endpoints/tasks/runMarks';
import { TaskStatLine } from '@/components/endpoints/tasks/TaskStatLine';
import ScheduleList from '@/components/endpoints/tasks/ScheduleList';
import { TASKS_SECTION_PATHS, TasksSectionTabs, tasksSectionFromPath } from '@/components/endpoints/tasks/TasksSectionTabs';
import TaskCreatorDialog from '@/components/endpoints/tasks/TaskCreatorDialog';
import TaskNotesDialog from '@/components/endpoints/tasks/TaskNotesDialog';
import { Button } from '@/components/shared/ui/Button';
import { Input } from '@/components/shared/ui/Input';
import { Loading } from '@/components/shared/ui/Spinner';
import { Toast } from '@/components/shared/ui/Alert';
import { useHasPermission } from '@/hooks/useAppRole';
import { fieldControlClass } from '@/components/shared/ui/formStyles';
import { cn } from '@/lib/utils';
import { taskTiles, BREAKDOWN_TILE_LABEL } from './utils/taskTiles';
import type { BreakdownTile } from './utils/taskTiles';
import { DEFAULT_TASK_KIND, TASK_KINDS, kindCount, typesForKind, type TaskKind } from './utils/taskKinds';
import { pillClass } from '@/components/shared/ui/pillStyles';
import { useCapabilities } from '@/hooks/useCapabilities';
import { TaskActivity } from '@/components/endpoints/tasks/TaskActivity';
import type { BucketRef } from '@/components/shared/activity/activityModel';

/** Task statuses DELETE /tasks/:id accepts; an active task is cancelled instead. */
const DELETABLE_TASK_STATUSES = new Set(['completed', 'failed', 'expired']);

const TOAST_DURATION_MS = 4000;
const PAGE_SIZE_OPTIONS = [25, 50, 100];
const SEARCH_DEBOUNCE_MS = 300;

interface BreakdownFilter {
  key: string;
  label: string;
}

export default function TasksPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  // Runs and Schedules are two routes of this page (/tasks, /tasks/schedules);
  // the section tabs beside the title switch between them.
  const view: 'tasks' | 'schedules' = tasksSectionFromPath(pathname) === 'schedules' ? 'schedules' : 'tasks';
  const initialSearch = searchParams.get('search') || '';

  // Clear ?search= from URL after consuming it (keeps address bar clean)
  useEffect(() => {
    if (initialSearch) {
      setSearchParams({}, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const mq = window.matchMedia?.('(min-width: 1024px)');
    if (!mq) return;
    const onChange = () => setWide(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const [groups, setGroups] = useState<TaskGroup[]>([]);
  // The filters and page the rows on screen were fetched with. A reload of the
  // same query (after Retry, Cancel, Delete, a saved note, Refresh) keeps the
  // list on screen; a new page or filter replaces it, so rows of another
  // query are never shown as this one.
  const [listQuery, setListQuery] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<AgentMetrics | null>(null);
  const [totalGroups, setTotalGroups] = useState(0);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [notesTask, setNotesTask] = useState<AgentTask | null>(null);
  const [statusFilter, setStatusFilter] = useState<TaskStatus | ''>('');
  const [taskKind, setTaskKind] = useState<TaskKind>(DEFAULT_TASK_KIND);
  const [typeCounts, setTypeCounts] = useState<Partial<Record<TaskType, number>> | undefined>(undefined);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [toastVariant, setToastVariant] = useState<'success' | 'destructive'>('success');
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [breakdownFilter, setBreakdownFilter] = useState<BreakdownFilter | null>(null);
  // Which breakdown key the rows on screen were fetched with, so a failed
  // fetch never leaves unfiltered rows under the chip.
  const listBreakdown = useRef<string | null>(null);
  const [wide, setWide] = useState(() => window.matchMedia?.('(min-width: 1024px)').matches ?? false);
  const { ref: fillRef, height: fillHeight } = useViewportFill<HTMLDivElement>(wide);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [searchTerm, setSearchTerm] = useState(initialSearch);
  const [debouncedSearch, setDebouncedSearch] = useState(initialSearch);
  const [selectedTasks, setSelectedTasks] = useState<string[]>([]);
  // The day selected on the activity strip (a filter of this page, like the others), and a token
  // that reads the strip again after the page's own actions.
  const capabilities = useCapabilities();
  const [activityDay, setActivityDay] = useState<BucketRef | null>(null);
  const [activityToken, setActivityToken] = useState(0);
  const refreshActivity = () => setActivityToken((n) => n + 1);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const canCreateTask = useHasPermission('endpoints:tasks:create');
  const canCancelTask = useHasPermission('endpoints:tasks:cancel');
  const canDeleteTask = useHasPermission('endpoints:tasks:delete');
  const canDeleteSchedule = useHasPermission('endpoints:schedules:delete');
  const canWriteSchedule = useHasPermission('endpoints:schedules:write');
  const canSelectTasks = canCancelTask || canDeleteTask;

  const totalPages = Math.max(1, Math.ceil(totalGroups / pageSize));

  // The total can shrink under the current page (bulk delete, a poll): fall back to the last page.
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  function buildFilters() {
    return {
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(typesForKind(taskKind).length ? { types: typesForKind(taskKind) } : {}),
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      ...(breakdownFilter ? { breakdown: breakdownFilter.key } : {}),
      ...(activityDay ? { from: activityDay.from, to: activityDay.to } : {}),
      limit: pageSize,
      offset: (page - 1) * pageSize,
    };
  }

  const fetchTasks = useCallback(async () => {
    setLoading(true);
    setSelectedTasks([]);
    try {
      const filters = buildFilters();
      const result = await agentApi.listTasksGrouped(filters);
      setGroups(result.groups);
      setTotalGroups(result.total);
      setTypeCounts(result.typeCounts);
      setListQuery(JSON.stringify(filters));
      listBreakdown.current = filters.breakdown ?? null;
    } catch (err) {
      console.error('Failed to fetch tasks:', err);
      if (breakdownFilter) {
        const status = (err as { response?: { status?: number } } | null)?.response?.status;
        if (status === 400) {
          // The backend rejected the key itself: the filter can never work.
          setBreakdownFilter(null);
          setPage(1);
          showToast("Couldn't filter the task list.", 'destructive');
        } else {
          // Transient (network, 5xx): keep the filter, the poll retries. Rows
          // fetched without this key must not sit under its chip.
          if (listBreakdown.current !== breakdownFilter.key) {
            setGroups([]);
            setTotalGroups(0);
          }
          showToast("Couldn't load the task list. It will retry.", 'destructive');
        }
      }
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, taskKind, breakdownFilter, activityDay, debouncedSearch, page, pageSize]);

  const fetchSchedules = useCallback(async () => {
    try {
      const result = await agentApi.listSchedules();
      setSchedules(result);
    } catch {
      // Silent
    }
  }, []);

  useEffect(() => {
    fetchTasks();
    fetchSchedules();
  }, [fetchTasks, fetchSchedules]);

  // Silent poll — refresh task list and schedules without loading spinner
  // Does NOT clear selectedTasks to preserve in-progress selection
  const poll = useCallback(async () => {
    try {
      const filters = buildFilters();
      const [taskResult, scheduleResult, metricsResult] = await Promise.all([
        agentApi.listTasksGrouped(filters),
        agentApi.listSchedules(),
        agentApi.getMetrics().catch(() => null),
      ]);
      setGroups(taskResult.groups);
      setTotalGroups(taskResult.total);
      setTypeCounts(taskResult.typeCounts);
      setListQuery(JSON.stringify(filters));
      listBreakdown.current = filters.breakdown ?? null;
      setSchedules(scheduleResult);
      if (metricsResult) setMetrics(metricsResult);
    } catch {
      // Silent — don't surface transient poll failures
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, taskKind, breakdownFilter, activityDay, debouncedSearch, page, pageSize]);

  usePolling(poll, 10_000);

  // Initial 24h KPI load (poll keeps it fresh afterwards)
  useEffect(() => {
    agentApi.getMetrics().then(setMetrics).catch(() => {});
  }, []);

  // --- Search ---

  function handleSearchChange(value: string): void {
    setSearchTerm(value);
    clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(() => {
      setDebouncedSearch(value);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
  }

  // --- Filters ---

  function handleActivityDayChange(next: BucketRef | null): void {
    setActivityDay(next);
    setPage(1);
  }

  function handleStatusFilterChange(value: TaskStatus | ''): void {
    setStatusFilter(value);
    setPage(1);
  }

  function handleTaskKindChange(kind: TaskKind): void {
    setTaskKind(kind);
    if (kind !== 'tests') setBreakdownFilter(null);
    setPage(1);
  }

  function handleSelectBreakdown(row: TaskBreakdownRow, tile: BreakdownTile): void {
    if (view !== 'tasks') navigate(TASKS_SECTION_PATHS.runs);
    setTaskKind('tests');
    setBreakdownFilter({
      key: row.key,
      // Exit-101 rows are already named "Ran unblocked…", hygiene rows by their tile's own words; don't repeat the tile.
      label: `${row.name.startsWith(BREAKDOWN_TILE_LABEL[tile]) ? row.name : `${BREAKDOWN_TILE_LABEL[tile]} › ${row.name}`} · last 7 days`,
    });
    setPage(1);
  }

  function clearBreakdownFilter(): void {
    setBreakdownFilter(null);
    setPage(1);
  }

  function handlePageSizeChange(newSize: number): void {
    setPageSize(newSize);
    setPage(1);
  }

  // --- Selection ---

  function handleToggleSelect(taskId: string): void {
    setSelectedTasks((prev) =>
      prev.includes(taskId)
        ? prev.filter((id) => id !== taskId)
        : [...prev, taskId]
    );
  }

  function handleToggleSelectAll(): void {
    const allTaskIds = groups.flatMap((g) => g.tasks.map((t) => t.id));
    const allSelected = allTaskIds.length > 0 && allTaskIds.every((id) => selectedTasks.includes(id));
    if (allSelected) {
      setSelectedTasks([]);
    } else {
      setSelectedTasks(allTaskIds);
    }
  }

  function handleToggleGroupSelect(runId: string): void {
    const group = findRun(groups, runId);
    if (!group) return;
    const groupTaskIds = group.tasks.map((t) => t.id);
    const allGroupSelected = groupTaskIds.every((id) => selectedTasks.includes(id));
    if (allGroupSelected) {
      setSelectedTasks((prev) => prev.filter((id) => !groupTaskIds.includes(id)));
    } else {
      setSelectedTasks((prev) => [...new Set([...prev, ...groupTaskIds])]);
    }
  }

  // --- Toasts ---

  function showToast(message: string, variant: 'success' | 'destructive' = 'success'): void {
    setToastVariant(variant);
    setSuccessMessage(message);
    globalThis.setTimeout(() => setSuccessMessage(null), TOAST_DURATION_MS);
  }

  // --- Single actions ---

  async function handleCancel(taskId: string): Promise<void> {
    try {
      await agentApi.cancelTask(taskId);
      showToast('Task cancelled');
      fetchTasks();
      refreshActivity();
    } catch (err) {
      console.error('Failed to cancel task:', err);
    }
  }

  async function handleRetry(taskId: string): Promise<void> {
    try {
      await agentApi.retryTask(taskId);
      showToast('Retry dispatched');
      fetchTasks();
      refreshActivity();
    } catch (err) {
      console.error('Failed to retry task:', err);
    }
  }

  async function handleDelete(taskId: string): Promise<void> {
    try {
      await agentApi.deleteTask(taskId);
      showToast('Task deleted');
      fetchTasks();
      refreshActivity();
    } catch (err) {
      console.error('Failed to delete task:', err);
    }
  }

  // --- Bulk actions ---

  async function handleBulkCancel(): Promise<void> {
    let count = 0;
    for (const taskId of selectedTasks) {
      try {
        await agentApi.cancelTask(taskId);
        count++;
      } catch {
        // continue with remaining tasks
      }
    }
    showToast(`${count} task(s) cancelled`);
    setSelectedTasks([]);
    fetchTasks();
    refreshActivity();
  }

  async function handleBulkDelete(): Promise<void> {
    let count = 0;
    for (const taskId of deletableSelected.map((t) => t.id)) {
      try {
        await agentApi.deleteTask(taskId);
        count++;
      } catch {
        // continue with remaining tasks
      }
    }
    showToast(`${count} task(s) deleted`);
    setSelectedTasks([]);
    fetchTasks();
    refreshActivity();
  }

  // --- Bulk action enablement ---

  const allTasks = groups.flatMap((g) => g.tasks);
  const selectedTaskObjects = allTasks.filter((t) => selectedTasks.includes(t.id));
  const canBulkCancel = selectedTaskObjects.length > 0 && selectedTaskObjects.every(
    (t) => t.status === 'pending' || t.status === 'assigned'
  );
  // Only finished tasks can be deleted (the backend archives them; 409 otherwise).
  const deletableSelected = selectedTaskObjects.filter((t) => DELETABLE_TASK_STATUSES.has(t.status));
  const canBulkDelete = deletableSelected.length > 0;

  // --- Schedules ---

  async function handleTogglePause(id: string, newStatus: 'active' | 'paused'): Promise<void> {
    try {
      await agentApi.updateSchedule(id, { status: newStatus });
      showToast(`Schedule ${newStatus === 'paused' ? 'paused' : 'resumed'}`);
      fetchSchedules();
    } catch (err) {
      console.error('Failed to update schedule:', err);
    }
  }

  async function handleDeleteSchedule(id: string): Promise<void> {
    try {
      await agentApi.deleteSchedule(id);
      showToast('Schedule deleted');
      fetchSchedules();
    } catch (err) {
      console.error('Failed to delete schedule:', err);
    }
  }

  function handleCreated(): void {
    fetchTasks();
    fetchSchedules();
    refreshActivity();
  }

  const rangeStart = totalGroups === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, totalGroups);

  const tiles = metrics ? taskTiles(metrics) : null;

  const replacingList = loading && (groups.length === 0 || listQuery !== JSON.stringify(buildFilters()));

  const pagination = view === 'tasks' && !replacingList && totalGroups > 0 ? (
    <div className="flex flex-wrap gap-y-2 items-center justify-between text-sm text-muted-foreground">
      <div className="flex items-center gap-3">
        <span>Showing {rangeStart}&ndash;{rangeEnd} of {totalGroups}</span>
        <select
          className={cn(fieldControlClass, 'h-8 w-auto px-2')}
          value={pageSize}
          onChange={(e) => handlePageSizeChange(Number(e.target.value))}
        >
          {PAGE_SIZE_OPTIONS.map((size) => (
            <option key={size} value={size}>{size} / page</option>
          ))}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(1)}>
          <ChevronsLeft className="w-4 h-4 mr-1" />
          Newest
        </Button>
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
          <ChevronLeft className="w-4 h-4 mr-1" />
          Newer
        </Button>
        <span className="px-3 font-mono text-xs text-faint">
          {page} / {totalPages}
        </span>
        <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>
          Older
          <ChevronRight className="w-4 h-4 ml-1" />
        </Button>
        <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage(totalPages)}>
          Oldest
          <ChevronsRight className="w-4 h-4 ml-1" />
        </Button>
      </div>
    </div>
  ) : null;

  return (
    <>
      <PageContainer>
        <PageHeader
          title="Tasks"
          titleAside={<TasksSectionTabs />}
          description={tiles
            ? <TaskStatLine tiles={tiles} outcomes={metrics?.task_outcomes_7d} onSelectBreakdown={handleSelectBreakdown} />
            : 'Task activity across the fleet — last 7 days'}
          actions={canCreateTask ? (
            <Button onClick={() => setDialogOpen(true)}>
              <Plus className="w-4 h-4 mr-2" />
              Create Task
            </Button>
          ) : undefined}
        />

        {/* Filter bar (Runs only) */}
        {view === 'tasks' && (
        <div className="border border-border rounded-lg bg-card p-4 mb-4">
          <div className="flex flex-wrap items-center gap-4">
            {/* Type pills: Security tests by default, so agent upkeep doesn't bury test runs */}
            <div role="tablist" aria-label="Task type" className="flex flex-wrap gap-2">
              {TASK_KINDS.map((k) => {
                const count = kindCount(k.id, typeCounts);
                return (
                  <button
                    key={k.id}
                    type="button"
                    role="tab"
                    aria-selected={taskKind === k.id}
                    onClick={() => handleTaskKindChange(k.id)}
                    className={pillClass(taskKind === k.id)}
                  >
                    {k.label}
                    {count !== null && (
                      <span className={cn('font-mono text-[11px]', taskKind === k.id ? 'text-accent' : 'text-faint')}>{count}</span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="min-w-40 max-lg:min-w-0 max-lg:flex-1 max-lg:basis-40">
              <select
                className={fieldControlClass}
                value={statusFilter}
                onChange={(e) => handleStatusFilterChange(e.target.value as TaskStatus | '')}
              >
                <option value="">All Status</option>
                <option value="pending">Pending</option>
                <option value="assigned">Assigned</option>
                <option value="downloading">Downloading</option>
                <option value="executing">Executing</option>
                <option value="completed">Completed</option>
                <option value="failed">Failed</option>
                <option value="expired">Expired</option>
              </select>
            </div>
            <div className="min-w-32 max-w-sm flex-1 basis-32 max-lg:min-w-0 max-lg:basis-48">
              <Input
                placeholder="Search tasks..."
                value={searchTerm}
                onChange={(e) => handleSearchChange(e.target.value)}
                leftIcon={<Search className="w-4 h-4" />}
              />
            </div>
            {breakdownFilter && (
              <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-accent/25 bg-accent-dim px-3 py-1 text-xs text-accent">
                {breakdownFilter.label}
                <button type="button" aria-label="Clear breakdown filter" onClick={clearBreakdownFilter} className="rounded-sm hover:text-foreground">
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
            <div className="flex-grow" />
            <Button variant="outline" className="shrink-0" onClick={() => { fetchTasks(); fetchSchedules(); refreshActivity(); }}>
              <RefreshCw className="w-4 h-4 mr-2" />
              Refresh
            </Button>
          </div>
        </div>
        )}

        {/* Tasks per day over 30 days; a click narrows the list to that day (backend/ only) */}
        {view === 'tasks' && capabilities.activityStrip && (
          <div className="mb-4">
            <TaskActivity
              types={typesForKind(taskKind)}
              search={debouncedSearch}
              reloadToken={activityToken}
              selected={activityDay}
              onSelect={handleActivityDayChange}
              listOnlyNote={
                statusFilter && breakdownFilter ? 'The status and outcome filters narrow the list, not the bars.'
                  : statusFilter ? 'The status filter narrows the list, not the bars.'
                    : breakdownFilter ? 'The outcome filter narrows the list, not the bars.'
                      : null
              }
            />
          </div>
        )}

        {/* Bulk actions bar */}
        {view === 'tasks' && canSelectTasks && selectedTasks.length > 0 && (
          <div className="mb-4 flex items-center justify-between rounded-md border border-accent/25 bg-accent-dim px-4 py-3">
            <span className="text-sm font-medium">
              <span className="text-accent">{selectedTasks.length} selected</span>
            </span>
            <div className="flex items-center gap-2">
              {canCancelTask && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canBulkCancel}
                  onClick={handleBulkCancel}
                >
                  <X className="w-4 h-4 mr-1" />
                  Cancel Selected
                </Button>
              )}
              {canDeleteTask && (
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={!canBulkDelete}
                  onClick={handleBulkDelete}
                >
                  <Trash2 className="w-4 h-4 mr-1" />
                  Delete Selected
                </Button>
              )}
            </div>
          </div>
        )}

        {view === 'schedules' ? (
          <ScheduleList
            schedules={schedules}
            onTogglePause={canWriteSchedule ? handleTogglePause : undefined}
            onDelete={canDeleteSchedule ? handleDeleteSchedule : undefined}
          />
        ) : replacingList ? (
          // A reload of the same query keeps the list mounted, so the selected
          // task and an open host list survive it.
          <Loading message="Loading tasks..." />
        ) : (
          <div ref={fillRef} style={fillHeight ? { height: fillHeight } : undefined}>
            <TaskStream
              fill={wide}
              footer={pagination}
              groups={groups}
              loading={loading}
              selectedTasks={canSelectTasks ? selectedTasks : []}
              onToggleSelect={canSelectTasks ? handleToggleSelect : undefined}
              onToggleSelectAll={canSelectTasks ? handleToggleSelectAll : undefined}
              onToggleGroupSelect={canSelectTasks ? handleToggleGroupSelect : undefined}
              onCancel={canCancelTask ? handleCancel : undefined}
              onRetry={canCreateTask ? handleRetry : undefined}
              onDelete={canDeleteTask ? handleDelete : undefined}
              onOpenNotes={setNotesTask}
            />
          </div>
        )}

        {canCreateTask && (
          <TaskCreatorDialog
            open={dialogOpen}
            onClose={() => setDialogOpen(false)}
            onCreated={handleCreated}
          />
        )}

        <TaskNotesDialog
          open={notesTask !== null}
          onClose={() => setNotesTask(null)}
          task={notesTask}
          onSaved={fetchTasks}
        />

        {successMessage && (
          <div className="fixed bottom-4 right-4 z-50">
            <Toast variant={toastVariant} message={successMessage} onClose={() => setSuccessMessage(null)} />
          </div>
        )}
      </PageContainer>
    </>
  );
}
