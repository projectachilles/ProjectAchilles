// Stage outcome rules for the execution report (spec §5.1).
//
// Mirrors the console's ExecResultLabel
// (frontend/src/pages/analytics/components/executions/shared.tsx) so report
// numbers cross-check with the executions detail panel. Deliberately NOT SB
// Export's mapOutcome(), which follows the regulator bulletin's rules.
//
// One rule, two representations:
//   classifyStage()  — for fetched docs (the runs list)
//   OUTCOME_FILTERS  — for ES `filters` aggregations over the whole scope
// __tests__/stageOutcome.test.ts evaluates BOTH against one golden table.
// Its twin is frontend/src/pages/analytics/components/executions/__tests__/classifyExecution.test.ts.

import type { OutcomeCounts, StageOutcome } from '../../types/reports.js';
import { CONFIRMED_SOURCE, EDR_VENDOR_KEYS, edrFlagField, edrOwnDetectedClause, evidenceSourceKeys, setAside, unlessSetAside } from '../outcomes/vendors.js';
import type { EdrGroupRollup, EvidenceSourceKey } from '../outcomes/vendors.js';

export const STAGE_OUTCOMES: readonly StageOutcome[] = [
  'protected', 'prevented', 'detected', 'unprotected', 'inconclusive', 'skipped',
];

const PROTECTED_EXIT_CODES: readonly number[] = [105, 126, 127];
const UNPROTECTED_EXIT_CODE = 101;
const CONCLUSIVE_EXIT_CODES: readonly number[] = [101, 105, 126, 127];

/** Same vocabulary as frontend utils/prevention.ts; 'kill_failed' is detection, not prevention. */
export const CONFIRMED_PREVENTION_ACTIONS: readonly string[] = ['quarantined', 'process_killed', 'blocked'];

/** Tactics whose undefended success causes direct damage (kebab names and TA ids). */
export const HIGH_IMPACT_TACTICS: readonly string[] = ['exfiltration', 'impact', 'TA0010', 'TA0040'];

/** Read a field from ES _source in flattened (dot-key) or nested form. */
export function getSourceField(source: Record<string, unknown>, path: string): unknown {
  if (source[path] !== undefined) return source[path];
  let value: unknown = source;
  for (const part of path.split('.')) {
    if (value === null || value === undefined || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function exitCodeOf(source: Record<string, unknown>): number | undefined {
  const raw = getSourceField(source, 'event.ERROR');
  if (raw === null || raw === undefined || raw === '') return undefined;
  const code = Number(raw);
  return Number.isFinite(code) ? code : undefined;
}

function flag(source: Record<string, unknown>, field: string): boolean {
  return getSourceField(source, `f0rtika.${field}`) === true;
}

function confirmedAction(source: Record<string, unknown>, field: string): boolean {
  return CONFIRMED_PREVENTION_ACTIONS.includes(String(getSourceField(source, `f0rtika.${field}`) ?? ''));
}

/**
 * A person set this kind of evidence aside on the document (run readings, a
 * confirmed proposal that takes protection away): the rules then count no
 * source's evidence of that kind on it. Never true while confirming is off.
 */
export function evidenceSetAside(source: Record<string, unknown>, what: 'detection' | 'prevention'): boolean {
  return setAside((field) => getSourceField(source, field) === true, what);
}

/**
 * Whose evidence a classification counts, and whether evidence a person set
 * aside is left out. `classifyStage` reads every source and honours a
 * set-aside; the two other readings exist only so `confirmedChange` can say
 * that a person's confirmation is why a result reads as it does.
 */
interface Weighing { sources: readonly EvidenceSourceKey[]; setAside: boolean }

const asideOn = (source: Record<string, unknown>, w: Weighing, what: 'detection' | 'prevention'): boolean =>
  w.setAside && evidenceSetAside(source, what);

/** This stage's own EDR detection flag is set (stage-level, never bundle-level `*_detected`). */
function stageDetected(source: Record<string, unknown>, w: Weighing): boolean {
  if (asideOn(source, w, 'detection')) return false;
  return w.sources.some((v) => flag(source, `${v}_stage_detected`));
}

/**
 * The doc's own EDR detection (the rule of `hasOwnEdrDetection`): its stage
 * flag, or on a standalone test the test-level flag, which names that test
 * alone. The Defense Score and campaign verdicts read a standalone test's
 * alert the same way.
 */
function ownDetected(source: Record<string, unknown>, w: Weighing): boolean {
  if (asideOn(source, w, 'detection')) return false;
  const bundleControl = getSourceField(source, 'f0rtika.is_bundle_control') === true;
  return w.sources.some((v) => flag(source, `${v}_stage_detected`) || (!bundleControl && flag(source, `${v}_detected`)));
}

/**
 * This vendor's own alert on THIS stage carried a confirmed prevention action.
 * `<v>_stage_prevented` (written by the enrichment pass) decides when present;
 * docs enriched before it existed fall back to stage detection + a confirmed
 * action, which can't tell a stage alert's action from a bundle-wide one.
 */
function vendorStagePrevented(source: Record<string, unknown>, v: EvidenceSourceKey, setAside = true): boolean {
  if (setAside && evidenceSetAside(source, 'prevention')) return false;
  if (v === CONFIRMED_SOURCE) return flag(source, `${v}_stage_prevented`);
  const own = getSourceField(source, `f0rtika.${v}_stage_prevented`);
  if (own !== undefined && own !== null) return own === true;
  return flag(source, `${v}_stage_detected`) && confirmedAction(source, `${v}_prevention_action`);
}

function stagePrevented(source: Record<string, unknown>, w: Weighing): boolean {
  if (asideOn(source, w, 'prevention')) return false;
  return w.sources.some((v) => vendorStagePrevented(source, v, false));
}

/**
 * True when `vendor` prevented this stage: the exit code is set and is not
 * 0, 101, 105, 126 or 127 (a stage that ran to completion or was protected is
 * never Prevented), and that vendor's own stage alert carried a confirmed action.
 */
export function stagePreventedBy(source: Record<string, unknown>, vendor: EvidenceSourceKey, setAside = true): boolean {
  const code = exitCodeOf(source);
  if (code === undefined || code === 0 || CONCLUSIVE_EXIT_CODES.includes(code)) return false;
  return vendorStagePrevented(source, vendor, setAside);
}

/**
 * A run's (bundle group's) per-vendor flags from its member docs. Detected when
 * any member carries that vendor's test-level `<v>_detected`; Prevented only
 * when a member stage is itself Prevented on that vendor's own evidence
 * (stagePreventedBy), never from a test-level `<v>_prevented` that a skipped or
 * completed stage, or an errored sibling without its own action, can carry.
 * A person's confirmation is rolled up the same way (`confirmedDetected`,
 * `confirmedPrevented`), while the release counts one.
 * `stagePreventedBy(…, false)` reads the flags as the sources wrote them, which
 * only this rollup does, to say that a set-aside changed it.
 */
export function rollupEdrFlags(memberSources: Array<Record<string, unknown>>): EdrGroupRollup {
  const rollup: EdrGroupRollup = {};
  for (const v of evidenceSourceKeys()) {
    rollup[`${v}Detected`] = memberSources.some((src) => !evidenceSetAside(src, 'detection') && flag(src, `${v}_detected`));
    rollup[`${v}Prevented`] = memberSources.some((src) => stagePreventedBy(src, v));
  }
  // Whether the flags as the sources wrote them say more than the rules now count: a set-aside that took something away.
  const sources = evidenceSourceKeys();
  const lessDetected = memberSources.some((src) => evidenceSetAside(src, 'detection')
    && sources.some((v) => flag(src, `${v}_detected`) || flag(src, `${v}_stage_detected`)));
  const lessPrevented = memberSources.some((src) => evidenceSetAside(src, 'prevention') && sources.some((v) => stagePreventedBy(src, v, false)));
  // Evidence a person set aside, so the run's label can say whose judgment its outcome is. Only where setting it
  // aside changed a rollup: fields left on a run whose EDR flags have since gone change nothing, and say nothing.
  if (lessDetected) rollup.confirmedNotDetected = true;
  if (lessPrevented) rollup.confirmedNotPrevented = true;
  return rollup;
}

/** Classify one stage or standalone-test result exactly like the console's ExecResultLabel. */
export function classifyStage(source: Record<string, unknown>): StageOutcome {
  return classifyWith(source, { sources: evidenceSourceKeys(), setAside: true });
}

/**
 * What a person's confirmation changed on one result, or null: the outcome
 * the EDRs' own evidence alone gives is another one. `prevented` / `detected`:
 * the person confirmed evidence the rules did not have. `not_prevented` /
 * `not_detected`: the person set an EDR's prevention, or all of the EDRs'
 * evidence, aside, and the outcome is lower than the flags as they are would
 * give. The twin of the console's `confirmedOutcome` (shared.tsx): every
 * place that words such a result says it was confirmed by a person. Always
 * null while confirming is off (no confirmed source, nothing set aside).
 */
export type ConfirmedChange = 'prevented' | 'detected' | 'not_prevented' | 'not_detected';

export function confirmedChange(source: Record<string, unknown>): ConfirmedChange | null {
  const sources = evidenceSourceKeys();
  const outcome = classifyWith(source, { sources, setAside: true });
  const aside: ConfirmedChange | null = evidenceSetAside(source, 'detection') ? 'not_detected'
    : evidenceSetAside(source, 'prevention') ? 'not_prevented' : null;
  if (aside && classifyWith(source, { sources, setAside: false }) !== outcome) return aside;
  if (outcome !== 'prevented' && outcome !== 'detected') return null;
  return classifyWith(source, { sources: EDR_VENDOR_KEYS, setAside: true }) === outcome ? null : outcome;
}

/** A scored result under one weighing: a conclusive exit code, or an error-coded stage a stage alert stopped (EDR_PREVENTED_ERROR_STAGE in code). */
function scoredWith(source: Record<string, unknown>, w: Weighing): boolean {
  const code = exitCodeOf(source);
  if (code === undefined) return false;
  if (CONCLUSIVE_EXIT_CODES.includes(code)) return true;
  return code !== 0 && stagePrevented(source, w);
}

/**
 * Whether a result is a scored one: by the rules as they count today, and on
 * the EDRs' own evidence alone (no confirmation counted, nothing set aside).
 * The two differ only through a person's confirmation: a stage confirmed as
 * stopped is scored by the rules alone, and it brings the EDRs' run-wide flags
 * into the scored results with it, so a comparison of flags finds no
 * difference; an EDR-stopped stage whose prevention was set aside is scored by
 * the EDRs alone. For a mark, never for an outcome; equal while confirming is off.
 */
export function scoredBy(source: Record<string, unknown>): { rules: boolean; edrsAlone: boolean } {
  return {
    rules: scoredWith(source, { sources: evidenceSourceKeys(), setAside: true }),
    edrsAlone: scoredWith(source, { sources: EDR_VENDOR_KEYS, setAside: false }),
  };
}

/** The fields `scoredBy` reads beside the exit code, the stage detection flags and the set-aside. */
export function scoringEvidenceFields(): string[] {
  return [
    ...evidenceSourceKeys().map((v) => edrFlagField(v, 'stage_prevented')),
    ...EDR_VENDOR_KEYS.map((v) => edrFlagField(v, 'prevention_action')),
  ];
}

function classifyWith(source: Record<string, unknown>, w: Weighing): StageOutcome {
  const code = exitCodeOf(source);
  const isBundle = getSourceField(source, 'f0rtika.is_bundle_control') === true;
  if (isBundle && code === 0 && (getSourceField(source, 'f0rtika.skipped') === true || getSourceField(source, 'f0rtika.category') !== 'cyber-hygiene')) return 'skipped';
  if (code !== undefined && PROTECTED_EXIT_CODES.includes(code)) return 'protected';
  if (code !== UNPROTECTED_EXIT_CODE) {
    // Error / non-conclusive code (e.g. 999, or a Falcon kill code coerced to
    // 999): an EDR may have blocked THIS stage. Credit it ONLY on this stage's
    // own detection flag + confirmed action — never the bundle-level
    // `*_prevented`/`*_detected` flags, which a sibling stage can set. A
    // missing code or exit 0 (ran to completion) is never an EDR block, so it
    // never upgrades. No evidence ⇒ inconclusive, unchanged.
    if (code !== undefined && code !== 0) {
      if (stagePrevented(source, w)) return 'prevented';
      if (stageDetected(source, w)) return 'detected';
    }
    return 'inconclusive';
  }

  // Exit 101: the stage ran to completion. An EDR action recorded on it (a
  // block flag, a quarantine) landed after the fact, so it is never Prevented:
  // Detected when this doc's own detection flag is set, else Unprotected.
  if (ownDetected(source, w)) return 'detected';
  return 'unprotected';
}

/** Unprotected on an exfiltration or impact stage: the report's "high impact" marker. */
export function isHighImpact(outcome: StageOutcome, tactics: readonly string[]): boolean {
  return outcome === 'unprotected' && tactics.some((t) => HIGH_IMPACT_TACTICS.includes(t));
}

// ── ES representation ────────────────────────────────────────────

export type Clause = Record<string, unknown>;

const term = (field: string, value: unknown): Clause => ({ term: { [field]: value } });

export const SKIPPED: Clause = {
  bool: {
    filter: [term('f0rtika.is_bundle_control', true), term('event.ERROR', 0)],
    should: [
      term('f0rtika.skipped', true),
      { bool: { must_not: [term('f0rtika.category', 'cyber-hygiene')] } },
    ],
    minimum_should_match: 1,
  },
};

/** stagePrevented() for one vendor: `_stage_prevented`, else (older docs) stage detection + a confirmed action. */
export const stagePreventionClause = (v: EvidenceSourceKey): Clause => (v === CONFIRMED_SOURCE
  // A person's confirmation has no action to fall back on: its stage flag says it outright.
  ? term(edrFlagField(v, 'stage_prevented'), true)
  : {
  bool: {
    should: [
      term(edrFlagField(v, 'stage_prevented'), true),
      {
        bool: {
          filter: [
            term(edrFlagField(v, 'stage_detected'), true),
            { terms: { [edrFlagField(v, 'prevention_action')]: CONFIRMED_PREVENTION_ACTIONS } },
          ],
          must_not: [{ exists: { field: edrFlagField(v, 'stage_prevented') } }],
        },
      },
    ],
    minimum_should_match: 1,
  },
});


const STAGE_DETECTED: Clause = unlessSetAside({
  bool: {
    should: evidenceSourceKeys().map((v) => term(edrFlagField(v, 'stage_detected'), true)),
    minimum_should_match: 1,
  },
}, 'detection') as Clause;

/** Stage-level prevention only (never the bundle-level `*_prevented` flags). */
const STAGE_PREVENTION_SIGNAL: Clause = unlessSetAside({
  bool: {
    should: evidenceSourceKeys().map(stagePreventionClause),
    minimum_should_match: 1,
  },
}, 'prevention') as Clause;

/** An error / non-conclusive exit code that is present and not 0 (so a stage that
 * ran, exited 0, or has no code never upgrades) — mirrors classifyStage's gate. */
const ERROR_CODED: Clause = {
  bool: {
    filter: [{ exists: { field: 'event.ERROR' } }],
    must_not: [{ terms: { 'event.ERROR': CONCLUSIVE_EXIT_CODES } }, term('event.ERROR', 0)],
  },
};

/**
 * An error-coded stage (e.g. 999, or Falcon's 0xE0000027) that the EDR's own
 * alert on that stage says it killed, quarantined or blocked: classifyStage's
 * Prevented for an error code. The Defense Score, outcome breakdown, chain
 * depth and error rate count it as a scored (conclusive) result.
 */
export const EDR_PREVENTED_ERROR_STAGE: Clause = {
  bool: { filter: [ERROR_CODED, STAGE_PREVENTION_SIGNAL] },
};

/**
 * The results the EDRs' own evidence alone would score: a conclusive code, or
 * an error-coded stage an EDR's stage alert stopped, with no confirmation
 * counted and nothing set aside. `scoredWith` over the vendors, in ES. Only
 * for a mark (what the EDRs alone report is asked over these results), never
 * for an outcome.
 */
export function scoredByVendorsAloneClause(): Clause {
  return {
    bool: {
      should: [
        { terms: { 'event.ERROR': CONCLUSIVE_EXIT_CODES } },
        { bool: { filter: [ERROR_CODED, { bool: { should: EDR_VENDOR_KEYS.map(stagePreventionClause), minimum_should_match: 1 } }] } },
      ],
      minimum_should_match: 1,
    },
  };
}

/** ownDetected() in ES: the stage flag, or a standalone test's test-level flag. */
const OWN_DETECTED: Clause = edrOwnDetectedClause() as Clause;

const UNPROTECTED: Clause = {
  bool: { filter: [term('event.ERROR', UNPROTECTED_EXIT_CODE)], must_not: [OWN_DETECTED] },
};

/** Named filters for an ES `filters` aggregation. Every doc matches exactly one. */
export const OUTCOME_FILTERS: Record<StageOutcome, Clause> = {
  skipped: SKIPPED,
  protected: { terms: { 'event.ERROR': PROTECTED_EXIT_CODES } },
  prevented: EDR_PREVENTED_ERROR_STAGE,
  detected: {
    bool: {
      should: [
        { bool: { filter: [term('event.ERROR', UNPROTECTED_EXIT_CODE), OWN_DETECTED] } },
        { bool: { filter: [ERROR_CODED, STAGE_DETECTED], must_not: [STAGE_PREVENTION_SIGNAL] } },
      ],
      minimum_should_match: 1,
    },
  },
  unprotected: UNPROTECTED,
  inconclusive: {
    bool: { must_not: [{ terms: { 'event.ERROR': CONCLUSIVE_EXIT_CODES } }, SKIPPED, { bool: { filter: [ERROR_CODED, STAGE_DETECTED] } }] },
  },
};

/** Unprotected stages on exfiltration/impact tactics. */
export const HIGH_IMPACT_FILTER: Clause = {
  bool: { filter: [UNPROTECTED, { terms: { 'f0rtika.tactics': HIGH_IMPACT_TACTICS } }] },
};

// ── Counts ───────────────────────────────────────────────────────

export function emptyCounts(): OutcomeCounts {
  return { protected: 0, prevented: 0, detected: 0, unprotected: 0, inconclusive: 0, skipped: 0 };
}

export function addCounts(a: OutcomeCounts, b: OutcomeCounts): OutcomeCounts {
  const out = emptyCounts();
  for (const k of STAGE_OUTCOMES) out[k] = a[k] + b[k];
  return out;
}

/** Results that reached a verdict: everything except inconclusive and skipped. */
export function conclusiveCount(c: OutcomeCounts): number {
  return c.protected + c.prevented + c.detected + c.unprotected;
}

/** Stage protection rate (spec §5.1). null when nothing is conclusive. */
export function protectionRate(c: OutcomeCounts): number | null {
  const n = conclusiveCount(c);
  return n === 0 ? null : (c.protected + c.prevented + c.detected) / n;
}

/** Read a `filters` aggregation built from OUTCOME_FILTERS. */
export function countsFromFiltersAgg(agg: unknown): OutcomeCounts {
  const out = emptyCounts();
  const buckets = (agg as { buckets?: Record<string, { doc_count?: number }> } | undefined)?.buckets ?? {};
  for (const k of STAGE_OUTCOMES) out[k] = buckets[k]?.doc_count ?? 0;
  return out;
}
