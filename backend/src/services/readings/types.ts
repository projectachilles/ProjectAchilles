// Run readings: a model's reading of one test run, beside the rule verdict.
//
// Nothing here is wired into the console. These types serve the offline pack
// builder, the proposal check and the scoring script (scripts/readings/).

import type { TaskResult } from '../../types/agent.js';
import type { EdrStatus } from '../outcomes/edr.js';

/** What the rules say about a run today. `none` covers every run without a verdict. */
export type RuleState = 'protected' | 'prevented' | 'detected' | 'unprotected' | 'none';

/** What a stage's own exit code says, never an EDR flag. */
export type StageReport = 'ran' | 'blocked' | 'did_not_complete' | 'skipped';

/** One EDR alert on the run's host, in the vendor-neutral shape the alert indices share. */
export interface AlertInput {
  id: string;
  vendor: string;
  title: string;
  description?: string | null;
  severity?: string | null;
  category?: string | null;
  /** Where the vendor says the detection came from (a custom indicator, the AV engine, ...). */
  source?: string | null;
  created_at: string | null;
  first_activity_at?: string | null;
  last_activity_at?: string | null;
  techniques?: string[];
  prevention_action?: string | null;
  hostnames?: string[];
  files?: string[];
  paths?: string[];
  /** Per-item evidence, when the vendor's sync stores it (Defender `evidence_items`). */
  items?: AlertEvidenceItem[] | null;
  /** True when the prevention was Achilles' own automatic mitigation. */
  achilles_mitigated?: boolean;
}

export interface AlertEvidenceItem {
  file?: string | null;
  path?: string | null;
  parent?: string | null;
  parent_path?: string | null;
  kind?: string | null;
  verdict?: string | null;
  action?: string | null;
  started_at?: string | null;
  added_at?: string | null;
}

/** Everything a pack is built from. Collected by the caller; the builder does no I/O. */
export interface ReadingInput {
  task: {
    id: string;
    status: string;
    test_uuid: string;
    test_name: string;
    category: string | null;
    techniques: string[];
    tactics: string[];
    hostname: string;
    /** `tasks.assigned_at` and `tasks.completed_at`: the server's own times. */
    assigned_at: string | null;
    completed_at: string | null;
    /** `tasks.execution_timeout` in seconds: bounds how long the run can have been. */
    execution_timeout?: number | null;
    /** `tasks.error_message`: the watchdog's or the agent's reason for a failed task. */
    error: string | null;
  };
  result: TaskResult | null;
  /** The run's result documents by `_id` (`<task>` or `<task>::<control>`), as `fetchEdrDocs` returns them. */
  edrDocs: Record<string, Record<string, unknown>>;
  edrStatus: EdrStatus;
  /** Alerts on the host around the run, whether or not the rules linked them. */
  alerts: AlertInput[];
  /** Names to replace that no pattern finds: tenant ids, signed-in users the caller knows. */
  tenantIds?: string[];
  users?: string[];
}

export type ItemKind = 'test' | 'stage' | 'stdout' | 'stderr' | 'rule_verdict' | 'alert';

export interface PackItem {
  /** `E1`, `E2`, …: what a reading cites. */
  id: string;
  kind: ItemKind;
  title: string;
  text: string;
  /** Stage number for a `stage` item. */
  stage?: number;
  /** For an `alert` item: decided in code from the alert's times, never by the model. */
  in_run_window?: boolean;
  /** For an `alert` item: the action on it was Achilles' own mitigation, so it shows no control stopping anything. */
  own_mitigation?: boolean;
}

export interface PackStage {
  number: number;
  control_id: string;
  exit_code: number;
  report: StageReport;
}

export interface EvidencePack {
  format: 1;
  run: {
    test: string;
    category: string | null;
    host: string;
    os: string | null;
    status: string;
    /** ISO bounds of the run; null when the task has no usable times. */
    started_at: string | null;
    ended_at: string | null;
  };
  rule: { state: RuleState; reason: string };
  /** The test's stages; empty for a single-binary test or a run with no result. */
  stages: PackStage[];
  /** The exit code of a single-binary test, or of the run as a whole; null with no result. */
  exit_code: number | null;
  items: PackItem[];
  /** Alerts left out because the pack holds at most `MAX_ALERTS`. */
  alerts_omitted: number;
}
