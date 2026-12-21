// Run readings: the settings an install can change, their defaults and bounds.
// No imports: the settings service, the routes and the pass all read this.

export type RunReadingsProvider = 'anthropic';

export const RUN_READINGS_PROVIDER: RunReadingsProvider = 'anthropic';
/** The model the gates were measured on (scripts/readings/score.ts). */
export const RUN_READINGS_DEFAULT_MODEL = 'claude-opus-5-5';
/** The depth the gates were measured at. Not a setting: another depth is another judge. */
export const RUN_READINGS_EFFORT = 'medium' as const;
export const RUN_READINGS_DEFAULT_DAILY_LIMIT = 300;
export const RUN_READINGS_MAX_DAILY_LIMIT = 5_000;
/** A model id, never free text: it goes into a request and into the reading's record. */
export const RUN_READINGS_MODEL_PATTERN = /^claude-[a-z0-9][a-z0-9.-]{1,60}$/;

/** A run is first read this long after it finished, so the EDR's alerts have arrived. */
export const FIRST_READING_DELAY_MS = 15 * 60_000;
/** A run's evidence is looked at again until this long after it finished. */
export const READING_WINDOW_MS = 72 * 60 * 60_000;
/** How long readings are kept. */
export const READING_RETENTION_DAYS = 90;

export interface RunReadingsSettings {
  enabled: boolean;
  provider: RunReadingsProvider;
  model: string;
  /** Stored as `enc:` + AES-256-GCM, like the EDR secrets. */
  api_key: string;
  configured: boolean;
  /** Send through the provider's batch interface: half the price, an answer within the hour as a rule. */
  batch: boolean;
  /** The most readings asked for in any 24 hours. */
  daily_limit: number;
  /** When readings were last switched on: runs that finished before are not read. */
  enabled_at?: string;
  /**
   * Show what readings propose to reviewers (the Proposals tab), who record
   * whether each is right. Off by default. A judgment changes no verdict.
   */
  review?: boolean;
}

export interface RunReadingsSettingsMasked {
  configured: boolean;
  env_configured: boolean;
  enabled: boolean;
  provider: RunReadingsProvider;
  model: string;
  api_key_set: boolean;
  batch: boolean;
  daily_limit: number;
  enabled_at: string | null;
  /** A key saved on the card is on file. With `env_configured` it is not in use, and would be again once the variables are removed. */
  saved_section: boolean;
  /** Proposals are shown to reviewers. Needs `configured`; does not need `enabled` (stored readings stay reviewable). */
  review: boolean;
}

/**
 * Whether a person can confirm a reading's proposal on this install. Off unless
 * the deployment sets `RUN_READINGS_CONFIRM=true`: a proposal is then read and
 * judged, and nothing more. Confirming one is to change what the run reads as,
 * so it is the deployment's decision, made in its environment: no card, no
 * saved setting and no organization's administrator can turn it on. It gates
 * the proposals routes only; what reads an override is `overridesHonoured()`.
 */
export const CONFIRM_ENV = 'RUN_READINGS_CONFIRM';
export function confirmationAvailable(): boolean {
  return process.env[CONFIRM_ENV] === 'true';
}

/**
 * Whether a person can change a run's verdict by hand, with a written reason,
 * from the run's detail (no reading needed). The same rule as confirming: only
 * `MANUAL_VERDICT_OVERRIDES=true` in the deployment's environment turns it on,
 * independent of every `RUN_READINGS_*` variable.
 */
export const MANUAL_ENV = 'MANUAL_VERDICT_OVERRIDES';
export function manualOverridesAvailable(): boolean {
  return process.env[MANUAL_ENV] === 'true';
}

/**
 * Whether the rules count an override on this install: a confirmed proposal or
 * a manual change, either switch. Every reader of an override (the evidence
 * sources, the set-aside fields, the mapping, the projection and the sweep, the
 * counts) asks this, never the variables. With both off it is false, and every
 * query, mapping and background pass is what it was before overrides existed.
 * Some clauses are built from it once, when their module loads (after `env.ts`,
 * the server's first import), so a change takes effect at the next restart.
 */
export function overridesHonoured(): boolean {
  return confirmationAvailable() || manualOverridesAvailable();
}

/** Readings and refusals one run can have. Evidence that keeps changing is then no longer followed. */
export const MAX_READINGS_PER_RUN = 5;

export function validDailyLimit(n: unknown): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isInteger(v) || v < 1) return RUN_READINGS_DEFAULT_DAILY_LIMIT;
  return Math.min(v, RUN_READINGS_MAX_DAILY_LIMIT);
}
