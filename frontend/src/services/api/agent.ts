import { apiClient } from '@/hooks/useAuthenticatedApi';
import type { RunRecencyData } from '@/lib/testRunRecency';
import type {
  Agent,
  AgentSummary,
  AgentMetrics,
  AgentTask,
  AgentVersion,
  InstallReadiness,
  EnrollmentToken,
  CreateTokenRequest,
  CreateTasksRequest,
  CreateCommandTasksRequest,
  ListAgentsRequest,
  ListAgentsResult,
  ListTasksRequest,
  TaskGroup,
  TaskNoteEntry,
  Schedule,
  ScheduleStatus,
  CreateScheduleRequest,
  UpdateScheduleRequest,
  HeartbeatHistoryPoint,
  AgentEvent,
  AgentEventType,
  FleetHealthMetrics,
  TaskType,
  TaskActivityResponse,
  TaskVerdict,
} from '@/types/agent';

export const agentApi = {
  // --- Config (public) ---

  async getConfig(): Promise<{ server_url: string }> {
    const response = await apiClient.get('/agent/config');
    return response.data.data;
  },

  // --- Agents ---

  async listAgents(params?: ListAgentsRequest): Promise<ListAgentsResult> {
    const response = await apiClient.get('/agent/admin/agents', { params });
    const data = response.data.data;
    if (Array.isArray(data)) {
      return { agents: data, total: data.length };
    }
    return { agents: data.agents ?? [], total: data.total ?? (data.agents?.length ?? 0) };
  },

  async getAgent(agentId: string): Promise<Agent> {
    const response = await apiClient.get(`/agent/admin/agents/${agentId}`);
    return response.data.data;
  },

  async updateAgent(agentId: string, updates: Partial<Pick<Agent, 'status' | 'tags'>>): Promise<Agent> {
    const response = await apiClient.patch(`/agent/admin/agents/${agentId}`, updates);
    return response.data.data;
  },

  async deleteAgent(agentId: string): Promise<void> {
    await apiClient.delete(`/agent/admin/agents/${agentId}`);
  },

  async rotateAgentKey(agentId: string): Promise<{
    agent_id: string;
    agent_key: string;
    rotated_at: string;
    warning: string;
  }> {
    const response = await apiClient.post(`/agent/admin/agents/${agentId}/rotate-key`);
    return response.data.data;
  },

  async tagAgent(agentId: string, tag: string): Promise<Agent> {
    const response = await apiClient.post(`/agent/admin/agents/${agentId}/tags`, { tag });
    return response.data.data;
  },

  async untagAgent(agentId: string, tag: string): Promise<Agent> {
    const response = await apiClient.delete(`/agent/admin/agents/${agentId}/tags/${encodeURIComponent(tag)}`);
    return response.data.data;
  },

  async getMetrics(): Promise<AgentMetrics> {
    const response = await apiClient.get('/agent/admin/metrics');
    return response.data.data;
  },

  // --- Enrollment Tokens ---

  async createToken(data: CreateTokenRequest): Promise<EnrollmentToken> {
    const response = await apiClient.post('/agent/admin/tokens', data);
    return response.data.data;
  },

  async listTokens(orgId?: string): Promise<EnrollmentToken[]> {
    // Without org_id the server lists the caller's own organization.
    const response = await apiClient.get('/agent/admin/tokens', { params: orgId ? { org_id: orgId } : {} });
    return response.data.data;
  },

  async revokeToken(tokenId: string): Promise<void> {
    await apiClient.delete(`/agent/admin/tokens/${tokenId}`);
  },

  // --- Tasks ---

  async createTasks(data: CreateTasksRequest): Promise<string[]> {
    const response = await apiClient.post('/agent/admin/tasks', data);
    return response.data.data.task_ids;
  },

  /**
   * Run several tests at once under one pre-execution notice (one email).
   * All-or-nothing. Returns each request's task ids, in request order.
   */
  async createTasksBatch(data: { org_id: string; requests: Omit<CreateTasksRequest, 'org_id'>[] }): Promise<string[][]> {
    const response = await apiClient.post('/agent/admin/tasks/batch', data);
    return response.data.data.task_ids;
  },

  async createCommandTasks(data: CreateCommandTasksRequest): Promise<string[]> {
    const response = await apiClient.post('/agent/admin/tasks/command', data);
    return response.data.data.task_ids;
  },

  async triggerUpdate(data: { org_id?: string; agent_ids: string[] }): Promise<string[]> {
    const response = await apiClient.post('/agent/admin/tasks/update', data);
    return response.data.data.task_ids;
  },

  async createUninstallTasks(data: { org_id?: string; agent_ids: string[]; cleanup?: boolean }): Promise<string[]> {
    const response = await apiClient.post('/agent/admin/tasks/uninstall', data);
    return response.data.data.task_ids;
  },

  async listTasks(params?: ListTasksRequest): Promise<{ tasks: AgentTask[]; total: number }> {
    const response = await apiClient.get('/agent/admin/tasks', { params });
    const data = response.data.data;
    if (Array.isArray(data)) return { tasks: data, total: data.length };
    return { tasks: data.tasks ?? [], total: data.total ?? 0 };
  },

  /**
   * Run history for the target picker: when each agent last ran any test, and
   * (for the given tests) each of those tests. backend/ only.
   */
  async getTestRecency(testUuids: string[] = []): Promise<RunRecencyData> {
    const response = await apiClient.get('/agent/admin/tasks/test-recency', {
      params: testUuids.length > 0 ? { test_uuids: testUuids.join(',') } : undefined,
    });
    const data = response.data.data;
    return { testUuids, runs: data.runs ?? [], agents: data.agents ?? [] };
  },

  /** Every tag in use with its agent count (caller's org), not limited to one page of agents. */
  async listTags(): Promise<Array<{ tag: string; count: number }>> {
    const response = await apiClient.get('/agent/admin/tags');
    return response.data.data.tags ?? [];
  },

  /** Add and/or remove tags on many agents in one request; returns how many were updated. */
  async bulkTags(body: { agent_ids: string[]; add?: string[]; remove?: string[] }): Promise<number> {
    const response = await apiClient.post('/agent/admin/tags/bulk', body);
    return response.data.data.updated ?? 0;
  },

  async listTasksGrouped(
    params?: ListTasksRequest,
  ): Promise<{ groups: TaskGroup[]; total: number; typeCounts?: Partial<Record<TaskType, number>> }> {
    const { types, ...rest } = params ?? {};
    // Light tasks: a list draws no output and no per-control detail, and a page
    // of whole tasks ran to megabytes. The detail panel fetches the one task it
    // shows (useTaskOutput). A backend that does not know the parameter sends
    // whole tasks.
    const query = { ...(types?.length ? { ...rest, type: types.join(',') } : rest), detail: 'summary' };
    const response = await apiClient.get('/agent/admin/tasks/grouped', { params: query });
    const data = response.data.data;
    // type_counts: per-type task counts for the type pills (backend/ only).
    return { groups: data.groups ?? [], total: data.total ?? 0, typeCounts: data.type_counts };
  },

  /** Tasks per local day over the last 30 days, for the Tasks activity strip (backend/ only). */
  async getTaskActivity(params: { types?: TaskType[]; search?: string }, tz: string): Promise<TaskActivityResponse> {
    const response = await apiClient.get('/agent/admin/tasks/activity', {
      params: {
        tz,
        ...(params.types?.length ? { type: params.types.join(',') } : {}),
        ...(params.search ? { search: params.search } : {}),
      },
    });
    return response.data.data;
  },

  async getTask(taskId: string): Promise<AgentTask> {
    const response = await apiClient.get(`/agent/admin/tasks/${taskId}`);
    return response.data.data;
  },

  /** The verdict of a finished test task by the rule Analytics shares; null when it has none. */
  async getTaskVerdict(taskId: string): Promise<TaskVerdict | null> {
    const response = await apiClient.get(`/agent/admin/tasks/${taskId}/verdict`);
    return response.data.data;
  },

  async cancelTask(taskId: string): Promise<AgentTask> {
    const response = await apiClient.post(`/agent/admin/tasks/${taskId}/cancel`);
    return response.data.data;
  },

  /** Re-dispatch a terminal execute_test task; returns the new pending task. */
  async retryTask(taskId: string): Promise<AgentTask> {
    const response = await apiClient.post(`/agent/admin/tasks/${taskId}/retry`);
    return response.data.data;
  },

  async deleteTask(taskId: string): Promise<void> {
    await apiClient.delete(`/agent/admin/tasks/${taskId}`);
  },

  async updateTaskNotes(taskId: string, content: string): Promise<AgentTask> {
    const response = await apiClient.patch(`/agent/admin/tasks/${taskId}/notes`, { content });
    return response.data.data;
  },

  // --- Agent Versions ---

  async listVersions(): Promise<AgentVersion[]> {
    const response = await apiClient.get('/agent/admin/versions');
    return response.data.data;
  },

  /** Per platform, whether an install command's download would succeed now. */
  async getInstallReadiness(): Promise<InstallReadiness> {
    const response = await apiClient.get('/agent/admin/versions/readiness');
    return response.data.data;
  },

  async uploadVersion(formData: FormData): Promise<AgentVersion> {
    const response = await apiClient.post('/agent/admin/versions/upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    return response.data.data;
  },

  async deleteVersion(version: string, os: string, arch: string): Promise<void> {
    await apiClient.delete(`/agent/admin/versions/${encodeURIComponent(version)}/${os}/${arch}`);
  },

  async buildVersion(version: string, os: string, arch: string): Promise<AgentVersion> {
    const response = await apiClient.post('/agent/admin/versions/build', { version, os, arch });
    return response.data.data;
  },

  // --- Schedules ---

  async createSchedule(data: CreateScheduleRequest): Promise<Schedule> {
    const response = await apiClient.post('/agent/admin/schedules', data);
    return response.data.data;
  },

  async listSchedules(params?: { status?: ScheduleStatus }): Promise<Schedule[]> {
    const response = await apiClient.get('/agent/admin/schedules', { params });
    return response.data.data;
  },

  async updateSchedule(id: string, updates: UpdateScheduleRequest): Promise<Schedule> {
    const response = await apiClient.patch(`/agent/admin/schedules/${id}`, updates);
    return response.data.data;
  },

  async deleteSchedule(id: string): Promise<void> {
    await apiClient.delete(`/agent/admin/schedules/${id}`);
  },

  // --- Heartbeat History & Events & Fleet Health ---

  async getHeartbeatHistory(agentId: string, days: number = 7): Promise<HeartbeatHistoryPoint[]> {
    const response = await apiClient.get(`/agent/admin/agents/${agentId}/heartbeats`, { params: { days } });
    return response.data.data;
  },

  /** Hourly heartbeat counts per agent for the whole fleet; last index = current hour. */
  async getBulkHeartbeatBuckets(hours: number = 24): Promise<Record<string, number[]>> {
    const response = await apiClient.get('/agent/admin/agents/heartbeats', { params: { hours } });
    return response.data.data;
  },

  async getAgentEvents(agentId: string, params?: { limit?: number; offset?: number; event_type?: AgentEventType }): Promise<{ events: AgentEvent[]; total: number }> {
    const response = await apiClient.get(`/agent/admin/agents/${agentId}/events`, { params });
    return response.data.data;
  },

  async getFleetHealthMetrics(): Promise<FleetHealthMetrics> {
    const response = await apiClient.get('/agent/admin/metrics/fleet-health');
    return response.data.data;
  },

  // --- Auto-Rotation Settings ---

  async getAutoRotationSettings(): Promise<{ enabled: boolean; intervalDays: number }> {
    const response = await apiClient.get('/agent/admin/settings/auto-rotation');
    return response.data.data;
  },

  async saveAutoRotationSettings(settings: { enabled: boolean; intervalDays: number }): Promise<void> {
    await apiClient.put('/agent/admin/settings/auto-rotation', settings);
  },
};

// Re-export types for convenience
export type {
  Agent,
  AgentSummary,
  AgentMetrics,
  AgentTask,
  AgentVersion,
  EnrollmentToken,
  CreateTokenRequest,
  CreateTasksRequest,
  CreateCommandTasksRequest,
  ListAgentsRequest,
  ListAgentsResult,
  ListTasksRequest,
  TaskGroup,
  TaskNoteEntry,
  Schedule,
  ScheduleStatus,
  CreateScheduleRequest,
  UpdateScheduleRequest,
  HeartbeatHistoryPoint,
  AgentEvent,
  AgentEventType,
  FleetHealthMetrics,
};
