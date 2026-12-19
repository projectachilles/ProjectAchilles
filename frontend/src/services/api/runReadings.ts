import { apiClient } from '@/hooks/useAuthenticatedApi';

/** Run readings settings as the console sees them: the key is never returned, only whether one is set. */
export interface RunReadingsSettings {
  configured: boolean;
  env_configured: boolean;
  enabled: boolean;
  provider: 'anthropic';
  model: string;
  api_key_set: boolean;
  batch: boolean;
  daily_limit: number;
  enabled_at: string | null;
  /** A key saved on the card is on file; with env_configured it is not in use. */
  saved_section: boolean;
}

export interface SaveRunReadingsRequest {
  enabled?: boolean;
  model?: string;
  api_key?: string;
  batch?: boolean;
  daily_limit?: number;
}

export type RunReadingsTestResult = { success: true; model: string } | { success: false; error: string };

export interface RunReadingsStatus {
  enabled: boolean;
  daily_limit: number;
  last_pass_at: string | null;
  last_error: string | null;
  last_24h: {
    read: number;
    refused: number;
    failed: number;
    watched: number;
    in_batches: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  };
}

export type RunReadingsPreview =
  | {
      available: true;
      judge: string;
      model: string;
      run: { task_id: string; test_name: string; completed_at: string | null };
      instructions: string;
      evidence: string;
      names_replaced: number;
    }
  | { available: false; reason: 'no_run' | 'not_readable' | 'evidence_unavailable' };

/** An evidence item a reading cites: `E3` and what it is. */
export interface RunReadingCitedItem {
  id: string;
  kind: 'test' | 'stage' | 'stdout' | 'stderr' | 'rule_verdict' | 'alert';
  title: string;
  /** An alert only: whether it is inside the run, as the console decided from its times. */
  in_run?: boolean;
  /** An alert only: the action on it was Achilles' own mitigation. */
  own_mitigation?: true;
}

/** What the console is given of a reading: the explanation only. */
export type RunReading =
  | {
      state: 'read';
      text: string;
      cause_established: boolean;
      /** The reading concludes something the console's own check of the evidence did not support. */
      unsupported: boolean;
      cited: RunReadingCitedItem[];
      model: string;
      read_at: string;
    }
  | { state: 'refused'; model: string; read_at: string }
  | { state: 'waiting' };

export const RUN_READINGS_DEFAULT_MODEL = 'claude-opus-5-5';

const NOT_CONFIGURED: RunReadingsSettings = {
  configured: false, env_configured: false, enabled: false, provider: 'anthropic', model: RUN_READINGS_DEFAULT_MODEL,
  api_key_set: false, batch: true, daily_limit: 300, enabled_at: null, saved_section: false,
};

export const runReadingsApi = {
  /**
   * The reading of one run (null when it has none and none is on its way), and
   * whether readings are on, so a caller knows if one can still come. Throws
   * when it cannot be read.
   */
  async getReading(taskId: string): Promise<{ reading: RunReading | null; enabled: boolean }> {
    const response = await apiClient.get(`/agent/admin/tasks/${encodeURIComponent(taskId)}/reading`);
    return { reading: response.data.data ?? null, enabled: response.data.enabled === true };
  },

  async getSettings(): Promise<RunReadingsSettings> {
    try {
      const response = await apiClient.get('/integrations/run-readings');
      return response.data;
    } catch {
      return NOT_CONFIGURED;
    }
  },

  async saveSettings(settings: SaveRunReadingsRequest): Promise<{ success: boolean; settings: RunReadingsSettings }> {
    const response = await apiClient.post('/integrations/run-readings', settings);
    return response.data;
  },

  async testKey(request: { api_key?: string; model?: string }): Promise<RunReadingsTestResult> {
    const response = await apiClient.post('/integrations/run-readings/test', request);
    return response.data;
  },

  async deleteSettings(): Promise<void> {
    await apiClient.delete('/integrations/run-readings');
  },

  async getStatus(): Promise<RunReadingsStatus> {
    const response = await apiClient.get('/integrations/run-readings/status');
    return response.data;
  },

  async getPreview(): Promise<RunReadingsPreview> {
    const response = await apiClient.get('/integrations/run-readings/preview');
    return response.data;
  },
};
