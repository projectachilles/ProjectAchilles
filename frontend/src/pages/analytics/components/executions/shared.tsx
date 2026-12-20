import { ShieldAlert, ShieldCheck, ShieldQuestion, ShieldX, SkipForward } from 'lucide-react';
import { format, formatDistanceToNow, isValid } from 'date-fns';
import type {
  CategoryType,
  EnrichedTestExecution,
  ExecutionGroup,
} from '@/services/api/analytics';
import {
  CONFIRMED_MARK, CONFIRMED_SOURCE, EDR_VENDOR_KEYS, EVIDENCE_SOURCE_KEYS, PREVENTION_ACTION_PRECEDENCE, evidenceSetAside,
  type EdrGroupRollup, type EvidenceSourceKey,
} from '@/lib/edrVendors';
import {
  formatPreventionAction,
  isConfirmedPrevention,
} from '../../utils/prevention';
import { VERSION_STATE_LABEL, shortCommit } from './versionLabels';

// ── Timestamps ─────────────────────────────────────────────────────

/** Parse timestamp — handles both epoch-ms strings and ISO strings. */
export function parseTimestamp(timestamp: string): Date {
  if (/^\d+$/.test(timestamp)) {
    return new Date(parseInt(timestamp, 10));
  }
  return new Date(timestamp);
}

export function formatTimestamp(timestamp: string, relative = true): string {
  if (!timestamp) return 'Unknown';
  try {
    const date = parseTimestamp(timestamp);
    if (!isValid(date)) return 'Unknown';
    if (relative) {
      return formatDistanceToNow(date, { addSuffix: true });
    }
    return format(date, 'yyyy-MM-dd HH:mm:ss');
  } catch {
    return 'Unknown';
  }
}

// ── Alert time annotations (related-alert panels) ──────────────────

/** Fields both vendors' alert items carry for the run-relative annotation. */
export interface AlertTimingFields {
  status: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

const TERMINAL_ALERT_STATUSES = new Set(['resolved', 'closed']);

/**
 * Re-fire watermark (mirrors the backend window rule in
 * docs/edr-alert-refire-watermark.md): a terminal alert whose updated_at is
 * more than 60s after its resolved_at re-fired — the bump is vendor evidence
 * activity, not the resolution itself (resolution-adjacent bumps like comment
 * POSTs land within the 60s epsilon).
 */
const REFIRE_WATERMARK_MS = 60_000;

function toEpochMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = parseTimestamp(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function relativeToRun(runMs: number, alertMs: number): string {
  const deltaMin = Math.round(Math.abs(alertMs - runMs) / 60000);
  const direction = alertMs > runMs ? 'after' : 'before';
  return deltaMin < 60 ? `${deltaMin}m ${direction}` : `${Math.round(deltaMin / 60)}h ${direction}`;
}

/**
 * Run-relative annotation for a correlated alert row. Default: created_at vs
 * the run time ("13m after" / "49h before"). Re-fired terminal alerts (status
 * resolved/closed with updated_at > resolved_at + 60s) are annotated from the
 * re-fire time instead, with the original first-seen date — "re-fired 3m
 * after · first seen Oct 10" — so an old aggregated alert re-surfaced by the
 * watermark rule doesn't read as a 49-hour-old echo. Missing or unparseable
 * fields fall back to the created-relative annotation.
 */
export function alertRunTimeAnnotation(runTimestamp: string, alert: AlertTimingFields): string {
  const runMs = parseTimestamp(runTimestamp).getTime();
  const isTerminal = TERMINAL_ALERT_STATUSES.has(alert.status?.toLowerCase());
  const resolvedMs = toEpochMs(alert.resolved_at);
  const updatedMs = toEpochMs(alert.updated_at);

  if (isTerminal && resolvedMs !== null && updatedMs !== null && updatedMs > resolvedMs + REFIRE_WATERMARK_MS) {
    const createdMs = toEpochMs(alert.created_at);
    const firstSeen = createdMs !== null ? format(parseTimestamp(alert.created_at), 'MMM d') : 'unknown';
    return `re-fired ${relativeToRun(runMs, updatedMs)} · first seen ${firstSeen}`;
  }

  const createdMs = new Date(alert.created_at).getTime();
  return relativeToRun(runMs, createdMs);
}

// ── Error-code semantics ────────────────────────────────

export const ALERT_SEVERITY_CLASSES: Record<string, string> = {
  critical: 'bg-danger-dim text-danger border-danger/30',
  high: 'bg-danger-dim text-danger border-danger/30',
  medium: 'bg-warning-dim text-warning border-warning/30',
  low: 'bg-accent-dim text-accent border-accent/30',
  informational: 'bg-info-dim text-info border-info/30',
};

/** Error code → category mapping (mirrors backend ERROR_CODE_MAP). */
export const ERROR_CODE_CATEGORIES: Record<number, string> = {
  0: 'inconclusive',
  1: 'contextual',
  101: 'failed',
  105: 'protected',
  126: 'protected',
  127: 'protected',
  200: 'inconclusive',
  259: 'inconclusive',
  260: 'inconclusive',
  999: 'error',
};

export const ERROR_CATEGORY_COLORS: Record<string, string> = {
  protected: 'text-accent',
  failed: 'text-danger',
  inconclusive: 'text-warning',
  contextual: 'text-warning',
  error: 'text-warning',
};

const PROTECTED_CODES = new Set([105, 126, 127]);
const UNPROTECTED_CODES = new Set([101]);

export function getResultFromErrorCode(
  errorCode: number | undefined,
): 'protected' | 'unprotected' | 'inconclusive' {
  if (errorCode === undefined || errorCode === null) return 'inconclusive';
  if (UNPROTECTED_CODES.has(errorCode)) return 'unprotected';
  if (PROTECTED_CODES.has(errorCode)) return 'protected';
  return 'inconclusive';
}

/** Explicitly skipped controls, plus legacy non-cyber-hygiene stages with exit code 0. */
export function isSkippedStage(exec: EnrichedTestExecution): boolean {
  return Boolean(exec.is_bundle_control && exec.error_code === 0 && (exec.skipped === true || exec.category !== 'cyber-hygiene'));
}

// ── Display rows (bundle grouping) ─────────────────────────────────

export interface BundleGroup extends EdrGroupRollup {
  type: 'bundle';
  key: string;
  bundle_id: string;
  bundle_name: string;
  hostname: string;
  timestamp: string;
  controls: EnrichedTestExecution[];
  protectedCount: number;
  unprotectedCount: number;
  totalCount: number;
  category?: CategoryType;
  /** The group's representative result, which carries the run's test version. */
  versionExec?: EnrichedTestExecution;
}

export interface StandaloneRow {
  type: 'standalone';
  key: string;
  execution: EnrichedTestExecution;
}

export type DisplayRow = BundleGroup | StandaloneRow;

/** Map server-provided ExecutionGroups to DisplayRows for rendering. */
export function mapGroupsToDisplayRows(groups: ExecutionGroup[]): DisplayRow[] {
  return groups.map((group) => {
    if (group.type === 'bundle') {
      const rep = group.representative;
      return {
        type: 'bundle' as const,
        key: group.groupKey,
        bundle_id: rep.bundle_id || '',
        bundle_name: rep.bundle_name || 'Bundle',
        hostname: rep.hostname,
        timestamp: rep.timestamp,
        controls: group.members,
        protectedCount: group.protectedCount,
        unprotectedCount: group.unprotectedCount,
        totalCount: group.totalCount,
        category: rep.category,
        versionExec: rep,
        ...groupRollup(group),
      };
    }
    return {
      type: 'standalone' as const,
      key: group.groupKey,
      execution: group.representative,
    };
  });
}

// ── Result labels ──────────────────────────────────────────────────

export type ExecutionOutcome = 'skipped' | 'protected' | 'prevented' | 'detected' | 'unprotected' | 'inconclusive';

/**
 * The console's stage outcome rule, as a pure function. The execution
 * report's backend implements the same rule
 * (backend/src/services/reports/stageOutcome.ts); both are pinned by the same
 * golden table.
 */
/** This stage's own detection flag (stage-level only, never the bundle-level `*_detected` fallback). */
function stageOnlyDetected(exec: EnrichedTestExecution, sources: readonly EvidenceSourceKey[]): boolean {
  return sources.some((k) => Boolean(exec[`${k}_stage_detected`]));
}

/**
 * Source `k`'s own evidence on THIS stage says it was stopped. For a vendor,
 * its own alert on the stage carried a confirmed prevention action:
 * `<k>_stage_prevented` decides when present; rows enriched before it existed
 * fall back to stage detection + a confirmed action (which can't tell a stage
 * alert's action from a bundle-wide one). A person's confirmation has no
 * action: `confirmed_stage_prevented` says it outright, and nothing else does.
 */
export function stageOwnPrevented(exec: EnrichedTestExecution, k: EvidenceSourceKey): boolean {
  if (k === CONFIRMED_SOURCE) return exec.confirmed_stage_prevented === true;
  const own = exec[`${k}_stage_prevented`];
  if (own !== undefined && own !== null) return own === true;
  return Boolean(exec[`${k}_stage_detected`]) && isConfirmedPrevention(exec[`${k}_prevention_action`]);
}

/** Some source's own evidence on this stage says it was stopped. */
function stageOnlyPrevented(exec: EnrichedTestExecution, sources: readonly EvidenceSourceKey[]): boolean {
  return sources.some((k) => stageOwnPrevented(exec, k));
}

/** Display text per outcome, as ExecResultLabel shows it (without the prevention action). */
export const EXECUTION_OUTCOME_LABEL: Record<ExecutionOutcome, string> = {
  skipped: 'Skipped',
  protected: 'Protected',
  prevented: 'Prevented',
  detected: 'Detected',
  unprotected: 'Unprotected',
  inconclusive: 'Inconclusive',
};

export function classifyExecution(exec: EnrichedTestExecution): ExecutionOutcome {
  return classifyBy(exec, EVIDENCE_SOURCE_KEYS);
}

/**
 * Set when the outcome rests on a person's confirmation: the EDRs' own
 * evidence alone would give another outcome. Every label of such a result
 * says so (`CONFIRMED_MARK`), as the backend's verdict text does.
 * `prevented` / `detected`: the person confirmed evidence the rules did not
 * have. `not_prevented` / `not_detected`: the person set an EDR's prevention,
 * or all of the EDRs' evidence, aside, and the outcome is lower than the
 * EDRs' flags as they are would give.
 */
export type ConfirmedOutcome = 'prevented' | 'detected' | 'not_prevented' | 'not_detected';

export function confirmedOutcome(exec: EnrichedTestExecution): ConfirmedOutcome | null {
  const outcome = classifyExecution(exec);
  const aside = evidenceSetAside(exec);
  if (aside && classifyBy(exec, EVIDENCE_SOURCE_KEYS, false) !== outcome) return aside;
  if (outcome !== 'prevented' && outcome !== 'detected') return null;
  return classifyBy(exec, EDR_VENDOR_KEYS) === outcome ? null : outcome;
}

/** ` (confirmed by a person)` after an outcome that rests on a confirmation, for a label that is plain text; else empty. */
export function confirmedSuffix(exec: EnrichedTestExecution): string {
  return confirmedOutcome(exec) === null ? '' : ` (${CONFIRMED_MARK})`;
}

/**
 * The stage outcome rule over the evidence sources given. Evidence a person
 * set aside is left out of it (`setAside: false` reads the sources' flags as
 * they are, which only `confirmedOutcome` does, to say that a lowering
 * changed the outcome). What the test itself reported is never set aside: a
 * skipped stage and a blocked one are decided before any evidence is read.
 */
function classifyBy(exec: EnrichedTestExecution, sources: readonly EvidenceSourceKey[], setAside = true): ExecutionOutcome {
  if (isSkippedStage(exec)) return 'skipped';
  const result = getResultFromErrorCode(exec.error_code);
  if (result === 'protected') return 'protected';
  const aside = setAside ? evidenceSetAside(exec) : null;
  const noDetection = aside === 'not_detected';
  const noPrevention = aside !== null;
  if (result !== 'unprotected') {
    // Error / non-conclusive code (e.g. 999, or a Falcon kill coerced to 999):
    // an EDR may have blocked THIS stage. Credit it ONLY on this stage's own
    // flag + confirmed action — never the bundle-level `*_detected`/`*_prevented`
    // fallback, which a sibling stage can set. A missing code or exit 0 (ran to
    // completion) never upgrades. No evidence ⇒ inconclusive, unchanged.
    const code = exec.error_code;
    if (code !== undefined && code !== null && code !== 0) {
      if (!noPrevention && stageOnlyPrevented(exec, sources)) return 'prevented';
      if (!noDetection && stageOnlyDetected(exec, sources)) return 'detected';
    }
    return 'inconclusive';
  }
  // Per-stage flag, falling back to the bundle-level flag for older documents.
  // On a standalone test the test-level flag names that test alone, so it is
  // its own alert either way (hasOwnEdrDetection, as the Defense Score reads it).
  // A confirmation has no older documents: its flags are on a row only where
  // they are true, so a missing stage flag is "not this stage", never a reason
  // to read the run-wide one (which would mark every stage of a run whose
  // alert a person confirmed).
  const detected = (k: EvidenceSourceKey) =>
    Boolean(k === CONFIRMED_SOURCE ? exec.confirmed_stage_detected : exec[`${k}_stage_detected`] ?? exec[`${k}_detected`])
    || (!exec.is_bundle_control && Boolean(exec[`${k}_detected`]));
  // Exit 101 means the stage ran to completion: nothing stopped it, so it is never Prevented.
  if (!noDetection && sources.some(detected)) return 'detected';
  return 'unprotected';
}

/**
 * Result label for a single execution (classifyExecution). The exit code
 * decides first: a protected code (105 / 126 / 127) is Protected. A result
 * that exited 101 ran to completion, so it is never Prevented: it is Detected
 * when an EDR alert names it (stage-specific flag, falling back to the
 * bundle-level flag for docs predating stage-specific enrichment; over-detects,
 * but strictly safer than silently showing Unprotected), else Unprotected.
 * Prevented is reached only by an error-coded stage (999 and the like) whose
 * own flag carries a vendor-confirmed action (quarantine / process killed /
 * blocked); 'kill_failed' never counts as Prevented.
 */
/** Beside an outcome that rests on a person's confirmation, in every size of label: the rules alone do not say it. */
export function ConfirmedMark() {
  return <span data-testid="confirmed-mark" className="text-[10px] font-normal text-faint">{CONFIRMED_MARK}</span>;
}

export function ExecResultLabel({ exec, compact }: { exec: EnrichedTestExecution; compact?: boolean }) {
  const iconClass = compact ? 'w-3.5 h-3.5' : 'w-4 h-4';
  const textClass = compact ? 'text-xs font-medium' : 'text-sm font-medium';
  const byPerson = confirmedOutcome(exec) !== null;

  switch (classifyExecution(exec)) {
    case 'skipped':
      return (
        <span className="inline-flex items-center gap-1.5 text-faint">
          <SkipForward className={iconClass} />
          <span className={textClass}>{exec.category === 'cyber-hygiene' && exec.skipped === true ? 'Not assessed' : 'Skipped'}</span>
        </span>
      );
    case 'protected':
      return (
        <span className="inline-flex items-center gap-1.5 text-accent">
          <ShieldCheck className={iconClass} />
          <span className={textClass}>Protected</span>
        </span>
      );
    case 'prevented': {
      // The stage's own action first (stageOwnPrevented), then any vendor's.
      const own = PREVENTION_ACTION_PRECEDENCE.find((k) => stageOwnPrevented(exec, k));
      const action = formatPreventionAction(
        (own ? exec[`${own}_prevention_action`] : undefined)
          ?? PREVENTION_ACTION_PRECEDENCE.map((k) => exec[`${k}_prevention_action`]).find((a) => a !== undefined && a !== null),
      );
      return (
        <span className="inline-flex items-center gap-1.5 text-accent">
          <ShieldCheck className={iconClass} />
          <span className={textClass}>
            {compact || !action || byPerson ? 'Prevented' : `Prevented (${action})`}
          </span>
          {byPerson && <ConfirmedMark />}
        </span>
      );
    }
    case 'detected':
      return (
        <span className="inline-flex items-center gap-1.5 text-warning">
          <ShieldAlert className={iconClass} />
          <span className={textClass}>Detected</span>
          {byPerson && <ConfirmedMark />}
        </span>
      );
    case 'unprotected':
      return (
        <span className="inline-flex items-center gap-1.5 text-danger">
          <ShieldX className={iconClass} />
          <span className={textClass}>Unprotected</span>
          {byPerson && <ConfirmedMark />}
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-warning">
          <ShieldQuestion className={iconClass} />
          <span className={textClass}>Inconclusive</span>
          {byPerson && <ConfirmedMark />}
        </span>
      );
  }
}

/**
 * Bundle rollup label. Any-stage rollup with four-tier priority:
 * Protected > Prevented > Detected > Unprotected — kill-chain semantic:
 * breaking one link breaks the chain. A run with none of those and no stage
 * that ran unprotected (every stage errored or was skipped) is Inconclusive,
 * as the Tasks page, campaigns and the Outcome breakdown read it. Cyber-hygiene
 * bundles score only assessed controls, report not-assessed coverage separately,
 * and use color for confirmed exposure or incomplete assessment rather than a
 * fixed ratio threshold.
 */
export function BundleResultLabel({ group, compact }: { group: BundleGroup; compact?: boolean }) {
  const iconClass = compact ? 'w-3.5 h-3.5' : 'w-4 h-4';
  const textClass = compact ? 'text-xs font-medium' : 'text-sm font-medium';
  const isProtected = group.protectedCount > 0;
  const isPrevented = !isProtected && EVIDENCE_SOURCE_KEYS.some((k) => group[`${k}Prevented`]);
  const isDetected = !isProtected && !isPrevented && EVIDENCE_SOURCE_KEYS.some((k) => group[`${k}Detected`]);
  // The run's label rests on a person's confirmation when no EDR's own evidence gives it the same.
  // Or when a person set evidence aside: the server's rollups above already leave it out. A run the test
  // itself saw blocked is out of a set-aside's reach.
  const byPerson = (isPrevented && !EDR_VENDOR_KEYS.some((k) => group[`${k}Prevented`]))
    || (isDetected && !EDR_VENDOR_KEYS.some((k) => group[`${k}Detected`]))
    || (!isProtected && !isPrevented && (group.confirmedNotDetected === true || group.confirmedNotPrevented === true));

  if (group.category === 'cyber-hygiene') {
    const assessed = group.controls.filter((control) => !isSkippedStage(control));
    const assessedCount = assessed.length;
    const notAssessedCount = group.controls.length - assessedCount;

    if (assessedCount === 0) {
      return (
        <span className="inline-flex items-center gap-1.5 text-faint">
          <SkipForward className={iconClass} />
          <span className={textClass}>Not assessed</span>
        </span>
      );
    }

    const outcomes = assessed.map(classifyExecution);
    const exposedCount = outcomes.filter((outcome) => outcome === 'unprotected').length;
    const detectedCount = outcomes.filter((outcome) => outcome === 'detected').length;
    const inconclusiveCount = outcomes.filter((outcome) => outcome === 'inconclusive').length;
    const label = exposedCount === 0 && isPrevented ? 'Prevented' : exposedCount === 0 && isDetected ? 'Detected' : 'Protected';
    const color = exposedCount > 0
      ? 'text-danger'
      : detectedCount > 0 || inconclusiveCount > 0
        ? 'text-warning'
        : 'text-accent';
    const Icon = exposedCount > 0
      ? ShieldX
      : detectedCount > 0
        ? ShieldAlert
        : inconclusiveCount > 0
          ? ShieldQuestion
          : ShieldCheck;
    const notes = [
      exposedCount > 0 ? `${exposedCount} exposed` : '',
      detectedCount > 0 && label !== 'Detected' ? `${detectedCount} detected` : '',
      inconclusiveCount > 0 ? `${inconclusiveCount} inconclusive` : '',
      notAssessedCount > 0 ? `${notAssessedCount} not assessed` : '',
    ].filter(Boolean).join(' · ');

    return (
      <span className="inline-flex flex-col items-end">
        <span className={`inline-flex items-center gap-1.5 ${color}`}>
          <Icon className={iconClass} />
          <span className={textClass}>
            {group.protectedCount}/{assessedCount} {label}
          </span>
        </span>
        {notes && <span className="mt-0.5 text-[10px] font-normal text-faint">{notes}</span>}
      </span>
    );
  }

  if (!isProtected && !isPrevented && !isDetected && group.unprotectedCount === 0) {
    return (
      <span className="inline-flex items-center gap-1.5 text-warning">
        <ShieldQuestion className={iconClass} />
        <span className={textClass}>Inconclusive</span>
        {byPerson && <ConfirmedMark />}
      </span>
    );
  }

  const label = isProtected ? 'Protected' : isPrevented ? 'Prevented' : isDetected ? 'Detected' : 'Unprotected';
  const cls = isProtected || isPrevented ? 'text-accent' : isDetected ? 'text-warning' : 'text-danger';
  const Icon = isProtected || isPrevented ? ShieldCheck : isDetected ? ShieldAlert : ShieldX;
  return (
    <span className={`inline-flex items-center gap-1.5 ${cls}`}>
      <Icon className={iconClass} />
      <span className={textClass}>{label}</span>
      {byPerson && <ConfirmedMark />}
    </span>
  );
}

// ── Export column definitions (CSV headers) ────────────────────────

export const EXPORT_COLUMNS: Array<{ key: string; label: string }> = [
  { key: 'test_name', label: 'Test Name' },
  { key: 'bundle_name', label: 'Bundle' },
  { key: 'hostname', label: 'Hostname' },
  { key: 'result', label: 'Result' },
  { key: 'category', label: 'Category' },
  { key: 'subcategory', label: 'Subcategory' },
  { key: 'threat_actor', label: 'Threat Actor' },
  { key: 'techniques', label: 'Techniques' },
  { key: 'tactics', label: 'Tactics' },
  { key: 'tags', label: 'Tags' },
  { key: 'complexity', label: 'Complexity' },
  { key: 'target', label: 'Target' },
  { key: 'score', label: 'Score' },
  { key: 'error', label: 'Result Code' },
  { key: 'org', label: 'Organization' },
  { key: 'timestamp', label: 'Time' },
  // Appended last so existing column positions never move; dropped when versions are off.
  { key: 'version', label: 'version' },
  { key: 'version_state', label: 'version_state' },
];

/** Export columns for the table: the two version columns only when versions are tracked. */
export function exportColumns(showVersions: boolean) {
  return showVersions ? EXPORT_COLUMNS : EXPORT_COLUMNS.filter((c) => c.key !== 'version' && c.key !== 'version_state');
}

export function getCellValue(exec: EnrichedTestExecution, key: string): string | number | undefined {
  switch (key) {
    case 'test_name': return exec.test_name;
    case 'bundle_name': return exec.is_bundle_control ? exec.bundle_name : '';
    case 'hostname': return exec.hostname;
    // The table's own label (ExecResultLabel), not just the exit code.
    // A file leaves the console: an outcome that rests on a person's confirmation says so in the cell itself.
    case 'result': return exec.category === 'cyber-hygiene' && exec.skipped === true && isSkippedStage(exec)
      ? 'Not assessed'
      : `${EXECUTION_OUTCOME_LABEL[classifyExecution(exec)]}${confirmedSuffix(exec)}`;
    case 'category': return exec.category;
    case 'subcategory': return exec.subcategory;
    case 'threat_actor': return exec.threat_actor;
    case 'techniques': return exec.techniques?.join(', ');
    case 'tactics': return exec.tactics?.join(', ');
    case 'tags': return exec.tags?.join(', ');
    case 'complexity': return exec.complexity;
    case 'target': return exec.target;
    case 'score': return exec.score;
    case 'error': {
      if (!exec.error_name && !exec.error_code) return '';
      if (exec.error_name && exec.error_code) return `${exec.error_name} (${exec.error_code})`;
      return exec.error_name || String(exec.error_code ?? '');
    }
    case 'org': return exec.org;
    case 'timestamp': return formatTimestamp(exec.timestamp);
    case 'version': return shortCommit(exec);
    case 'version_state': return exec.version_state ? VERSION_STATE_LABEL[exec.version_state] : '';
    default: return '';
  }
}

/** Sortable fields for the master-detail toolbar (replaces column-header sort). */
export const SORT_FIELDS: Array<{ field: string; label: string }> = [
  { field: 'routing.event_time', label: 'Time' },
  { field: 'f0rtika.test_name', label: 'Test name' },
  { field: 'routing.hostname', label: 'Hostname' },
  { field: 'f0rtika.is_protected', label: 'Result' },
  { field: 'f0rtika.category', label: 'Category' },
  { field: 'f0rtika.score', label: 'Score' },
];

/** A server group's per-vendor `<key>Detected` / `<key>Prevented` rollups. */
function groupRollup(group: ExecutionGroup): EdrGroupRollup {
  const out: EdrGroupRollup = {};
  for (const k of EVIDENCE_SOURCE_KEYS) {
    out[`${k}Detected`] = group[`${k}Detected`];
    out[`${k}Prevented`] = group[`${k}Prevented`];
  }
  if (group.confirmedNotPrevented === true) out.confirmedNotPrevented = true;
  if (group.confirmedNotDetected === true) out.confirmedNotDetected = true;
  return out;
}
