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
  /** Proposals are shown to reviewers (Analytics → Proposals). */
  review: boolean;
}

export interface SaveRunReadingsRequest {
  enabled?: boolean;
  model?: string;
  api_key?: string;
  batch?: boolean;
  daily_limit?: number;
  review?: boolean;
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
  api_key_set: false, batch: true, daily_limit: 300, enabled_at: null, saved_section: false, review: false,
};

// ---------------------------------------------------------------------------
// Proposals: what a reading proposes, for the people who judge whether it is right.
// ---------------------------------------------------------------------------

export type RuleState = 'protected' | 'prevented' | 'detected' | 'unprotected' | 'none';
export type ProposalKind = 'stopped_by_control' | 'alert_detected' | 'weaker';
export type ProposalJudgment = 'right' | 'wrong';

/** What the console's own check made of a proposal. */
export type ProposalCheck =
  | { status: 'accepted'; from: RuleState; to: RuleState }
  | { status: 'dropped'; reason: string }
  | { status: 'unknown' };

export interface ProposalSummary {
  reading_id: number;
  task_id: string;
  test: string;
  host: string;
  read_at: string;
  model: string;
  rule_state: RuleState;
  kind: ProposalKind | string;
  /** The stage the proposal is about; 0 for the run as a whole. */
  stage: number;
  weaker_to: string;
  check: ProposalCheck;
  toward_more_protection: boolean;
  review: { judgment: ProposalJudgment; by: string; at: string } | null;
}

export interface ProposalEvidenceItem {
  id: string;
  kind: RunReadingCitedItem['kind'];
  title: string;
  text: string;
  cited: boolean;
  in_run?: boolean;
  own_mitigation?: true;
}

export interface ProposalDetail extends Omit<ProposalSummary, 'review'> {
  /** False when the run has a later reading: this one cannot be judged. */
  latest: boolean;
  run: { status: string; started_at: string | null; ended_at: string | null };
  rule_reason: string;
  stages: Array<{ number: number; exit_code: number; report: string }>;
  proposal: { kind: string; stage: number; weaker_to: string; reason: string; evidence: string[] };
  explanation: string;
  cause_established: boolean;
  evidence: ProposalEvidenceItem[];
  review: { judgment: ProposalJudgment; note: string | null; by: string; at: string } | null;
  /** Present only on a server whose release lets a person confirm a proposal. */
  confirm?: ConfirmHint;
}

/**
 * Whether the server would take a confirmation of this proposal, from what its
 * database says. A hint for the page: the confirm request itself decides, on
 * the run as it is at that moment.
 */
export type ConfirmHint = { ok: true; from: RuleState; to: RuleState } | { ok: false; why: string };

/** Where a confirmed override stands on the run's results. */
export type OverrideEffect = 'in_effect' | 'pending' | 'stale' | 'removing' | 'removed' | 'none';

/** `reading`: a reading's proposal a person confirmed. `manual`: a person changed the verdict by hand. */
export type OverrideSource = 'reading' | 'manual';

export interface OverrideSummary {
  id: number;
  source: OverrideSource;
  task_id: string;
  test: string;
  host: string;
  kind: ProposalKind | string;
  /** The stage the override is about; 0 for the run as a whole. */
  stage: number;
  from: RuleState;
  to: RuleState;
  reason: string;
  confirmed: { by: string; at: string };
  revoked: { by: string; at: string; reason: string } | null;
  effect: OverrideEffect;
}

/** What the person who confirmed was shown, kept with the override. */
export interface OverrideSnapshot {
  read_at: string;
  model: string;
  rule_reason: string;
  stages: Array<{ number: number; exit_code: number; report: string }>;
  proposal: { kind: string; stage: number; weaker_to: string; reason: string };
  explanation: string;
  evidence: Array<Omit<ProposalEvidenceItem, 'cited'>>;
}

/** What a person who changed a verdict by hand was shown: the run as it was then. */
export interface ManualSnapshot {
  source: 'manual';
  /** The rules' reason for the verdict before the change. */
  rule_reason: string;
  stages: ManualStage[];
  /** What the EDRs reported on each result document, by document id. */
  evidence: Record<string, string[]>;
}

export interface OverrideDetail extends OverrideSummary {
  /** A reading's proposal, or the run as a person changing it by hand saw it. Null when the stored copy cannot be read back. */
  snapshot: OverrideSnapshot | ManualSnapshot | null;
}

export interface ManualStage {
  number: number;
  control_id: string;
  exit_code: number;
  report: 'ran' | 'blocked' | 'did_not_complete' | 'skipped';
}

/** One change of a run's verdict the rules allow now; `stage` is the stage marked stopped (0 for the run, and for every other kind). */
export interface ManualTarget {
  to: RuleState;
  kind: 'stopped_by_control' | 'alert_detected' | 'weaker';
  stage: number;
}

/** What a person may change a run's verdict to by hand, now. */
export interface ManualOptions {
  from: RuleState;
  reason: string;
  stages: ManualStage[];
  targets: ManualTarget[];
  /** Why nothing can be changed, when `targets` is empty. */
  why?: string;
  /** What the EDRs report on each result document: sent back with the change, which is refused if it changed. */
  evidence: Record<string, string[]>;
}

export interface OverrideListQuery {
  state: 'active' | 'revoked' | 'all';
  limit: number;
  offset: number;
}

export interface ProposalCounts {
  waiting: { accepted: number; dropped: number };
  reviewed: { right: number; wrong: number };
  /** Of the judged, the proposals that passed the check toward more protection. */
  toward_more: { right: number; wrong: number };
}

export interface ProposalsSummary {
  /** The install shows proposals to reviewers. */
  review: boolean;
  counts: ProposalCounts | null;
  /** The server's release lets a person confirm a proposal. */
  confirming: boolean;
  /** The rules count an override on this install: confirming, or changing a verdict by hand, is switched on. */
  counted: boolean;
  /** Confirmed overrides on record for the organization, revoked ones included. */
  overrides: number;
}

export interface ProposalListQuery {
  state: 'waiting' | 'reviewed' | 'all';
  check: 'accepted' | 'dropped' | 'all';
  limit: number;
  offset: number;
}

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

  /** Whether the install shows proposals, and how many wait. Throws when it cannot be read. */
  async getProposalsSummary(): Promise<ProposalsSummary> {
    const response = await apiClient.get('/integrations/run-readings/proposals/summary');
    return {
      review: response.data.review === true,
      counts: response.data.counts ?? null,
      confirming: response.data.confirming === true,
      counted: response.data.counted === true,
      overrides: typeof response.data.overrides === 'number' ? response.data.overrides : 0,
    };
  },

  async listProposals(query: ProposalListQuery): Promise<{ proposals: ProposalSummary[]; total: number }> {
    const response = await apiClient.get('/integrations/run-readings/proposals', { params: query });
    return { proposals: response.data.data ?? [], total: response.data.total ?? 0 };
  },

  async getProposal(readingId: number): Promise<ProposalDetail> {
    const response = await apiClient.get(`/integrations/run-readings/proposals/${readingId}`);
    const hint = response.data.confirm;
    return hint ? { ...response.data.data, confirm: hint } : response.data.data;
  },

  /** Record whether the proposal is right. It changes no verdict. */
  async reviewProposal(readingId: number, judgment: ProposalJudgment, note?: string): Promise<ProposalDetail> {
    const response = await apiClient.post(`/integrations/run-readings/proposals/${readingId}/review`, { judgment, note: note || undefined });
    return response.data.data;
  },

  /**
   * Confirm what the reading proposes, with a written reason. Unlike a
   * judgment, this changes what the run reads as, and the score counts it.
   */
  async confirmProposal(readingId: number, reason: string): Promise<OverrideDetail> {
    const response = await apiClient.post(`/integrations/run-readings/proposals/${readingId}/confirm`, { reason });
    return response.data.data;
  },

  async listOverrides(query: OverrideListQuery): Promise<{ overrides: OverrideSummary[]; total: number }> {
    const response = await apiClient.get('/integrations/run-readings/overrides', { params: query });
    return { overrides: response.data.data ?? [], total: response.data.total ?? 0 };
  },

  async getOverride(id: number): Promise<OverrideDetail> {
    const response = await apiClient.get(`/integrations/run-readings/overrides/${id}`);
    return response.data.data;
  },

  /**
   * The override in effect on a run, from a reading or by hand (null when it
   * has none), and whether this install's rules count an override at all.
   * Throws when it cannot be read.
   */
  async getRunOverride(taskId: string): Promise<{ override: OverrideSummary | null; counted: boolean }> {
    const response = await apiClient.get(`/agent/admin/tasks/${encodeURIComponent(taskId)}/override`);
    return { override: response.data.data ?? null, counted: response.data.counted === true };
  },

  /** What a person may change the run's verdict to by hand, now. */
  async getOverrideOptions(taskId: string): Promise<ManualOptions> {
    const response = await apiClient.get(`/agent/admin/tasks/${encodeURIComponent(taskId)}/override-options`);
    return response.data.data;
  },

  /**
   * Change the run's verdict by hand, with what the person was shown (the
   * verdict and the EDR evidence) and a written reason. Refused when the run
   * reads otherwise, or carries other evidence, than it was shown.
   */
  async changeVerdict(taskId: string, change: { from: RuleState; to: RuleState; stage: number; evidence: Record<string, string[]>; reason: string }): Promise<OverrideDetail> {
    const response = await apiClient.post(`/agent/admin/tasks/${encodeURIComponent(taskId)}/override`, change);
    return response.data.data;
  },

  /** Take a confirmed override out of effect, with a written reason. The record stays. */
  async revokeOverride(id: number, reason: string): Promise<OverrideDetail> {
    const response = await apiClient.post(`/integrations/run-readings/overrides/${id}/revoke`, { reason });
    return response.data.data;
  },
};
