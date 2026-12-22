/**
 * The EDR vendor registry: the one place an EDR integration is listed.
 *
 * Every vendor here has an enrichment pass that writes `f0rtika.<key>_*`
 * flags on result docs (`_detected`, `_stage_detected`, `_prevented`,
 * `_prevention_action`, `_stage_prevented`). Stage verdicts, Analytics queries, reports,
 * campaigns and notices all read their vendor lists from this registry, so a
 * new vendor is one entry here (plus its mirror in
 * `frontend/src/lib/edrVendors.ts`, which a parity test keeps in step).
 * Keyed `Record<EdrVendorKey, …>` maps elsewhere turn a forgotten vendor into
 * a compile error.
 *
 * Display names are copied verbatim from where each was used before the
 * registry existed; don't "harmonize" them, they appear in emails and
 * regulator exports:
 * - `name`: verdict copy ("Detected by CrowdStrike").
 * - `label`: execution report, notices.
 * - `productName`: SB export `preventedBy`/`detectedBy`, report Method.
 * - `abbrev`: compact stage badges.
 * - `reportName`: report diagrams.
 */

import type { QueryDslQueryContainer } from '@elastic/elasticsearch/lib/api/types.js';
import { overridesHonoured } from '../readings/config.js';
export interface EdrVendor {
  key: string;
  name: string;
  label: string;
  productName: string;
  abbrev: string;
  reportName: string;
}

export const EDR_VENDORS = [
  {
    key: 'defender',
    name: 'Defender',
    label: 'Microsoft Defender',
    productName: 'Microsoft Defender for Endpoint',
    abbrev: 'MDE',
    reportName: 'Defender',
  },
  {
    key: 'crowdstrike',
    name: 'CrowdStrike',
    label: 'CrowdStrike Falcon',
    productName: 'CrowdStrike Falcon',
    abbrev: 'CS',
    reportName: 'Falcon',
  },
  {
    key: 'sentinelone',
    name: 'SentinelOne',
    label: 'SentinelOne Singularity',
    productName: 'SentinelOne Singularity',
    abbrev: 'S1',
    reportName: 'SentinelOne',
  },
  {
    key: 'sophos',
    name: 'Sophos',
    label: 'Sophos Intercept X',
    productName: 'Sophos Intercept X',
    abbrev: 'SX',
    reportName: 'Sophos',
  },
  {
    key: 'cortex',
    name: 'Cortex XDR',
    label: 'Palo Alto Cortex XDR',
    productName: 'Palo Alto Networks Cortex XDR',
    abbrev: 'CX',
    reportName: 'Cortex XDR',
  },
] as const satisfies readonly EdrVendor[];

export type EdrVendorKey = (typeof EDR_VENDORS)[number]['key'];

export const EDR_VENDOR_KEYS: readonly EdrVendorKey[] = EDR_VENDORS.map((v) => v.key);

/**
 * Whose prevention action names a stage when several vendors report one
 * (Executions panel copy). Not registry order: CrowdStrike's disposition is
 * the most specific, Defender's remediation status the least.
 */
export const PREVENTION_ACTION_PRECEDENCE: readonly EdrVendorKey[] = ['crowdstrike', 'sentinelone', 'sophos', 'cortex', 'defender'];

export function edrVendor(key: EdrVendorKey): EdrVendor {
  const vendor = EDR_VENDORS.find((v) => v.key === key);
  if (!vendor) throw new Error(`Unknown EDR vendor: ${key}`);
  return vendor;
}

export type EdrFlagKind = 'detected' | 'stage_detected' | 'prevented' | 'prevention_action' | 'stage_prevented';

/**
 * A person's confirmation of what a run reading proposed (run readings,
 * `services/readings/overrides.ts`). It is not a vendor and is never in
 * `EDR_VENDORS`: it has no settings, no alerts and no name of a product. It
 * is one more source of the evidence the outcome rules weigh, written on the
 * run's result documents as fields of its own, `f0rtika.confirmed_detected`,
 * `_stage_detected`, `_prevented` and `_stage_prevented`, with the meaning the
 * vendor flags of those names have. It carries no `_prevention_action`:
 * `_stage_prevented` says it outright.
 */
export const CONFIRMED_SOURCE = 'confirmed';
export type EvidenceSourceKey = EdrVendorKey | typeof CONFIRMED_SOURCE;

/**
 * Whose evidence the outcome rules count: every EDR and, only while the
 * release lets a person confirm a proposal, the confirmation. With confirming
 * off this is the vendor list itself, so every clause built from it is byte
 * for byte what it was. Every rule that asks "did anything see or stop this"
 * reads this list; lists that are about the vendors themselves (settings,
 * the regulator export, vendor statistics) keep `EDR_VENDOR_KEYS`.
 */
export function evidenceSourceKeys(): readonly EvidenceSourceKey[] {
  return overridesHonoured() ? [...EDR_VENDOR_KEYS, CONFIRMED_SOURCE] : EDR_VENDOR_KEYS;
}

/**
 * Evidence a person set aside (run readings: a confirmed proposal that takes
 * protection away). The EDRs' own flags stay on the run's result documents as
 * the EDRs wrote them; these two fields, on every document of the run, tell
 * the rules not to count them:
 *
 *   confirmed_not_prevented   no source's prevention counts: an EDR's recorded
 *                             action did not stop the test
 *   confirmed_not_detected    no source's evidence counts at all, detection or
 *                             prevention: the alerts are not about the run
 *
 * They never change what the test itself reported: a result's exit code, and
 * so a run the test saw blocked, is out of their reach. Read only while the
 * release lets a person confirm a proposal.
 */
export const NOT_PREVENTED_FIELD = 'f0rtika.confirmed_not_prevented';
export const NOT_DETECTED_FIELD = 'f0rtika.confirmed_not_detected';

export type SetAside = 'detection' | 'prevention';

/** The set-aside fields a reader fetches beside the flags it reads; none while confirming is off. */
export function setAsideFields(what: SetAside = 'prevention'): string[] {
  if (!overridesHonoured()) return [];
  return what === 'detection' ? [NOT_DETECTED_FIELD] : [NOT_PREVENTED_FIELD, NOT_DETECTED_FIELD];
}

/** Whether a person set this kind of evidence aside on a document, over fields read with `flag`. */
export function setAside(flag: (field: string) => boolean, what: SetAside): boolean {
  return setAsideFields(what).some(flag);
}

/**
 * A clause that asks for evidence, held to documents where a person did not
 * set that evidence aside. With confirming off it is the clause itself.
 */
export function unlessSetAside<T extends QueryDslQueryContainer>(clause: T, what: SetAside): T | QueryDslQueryContainer {
  const fields = setAsideFields(what);
  if (fields.length === 0) return clause;
  return { bool: { filter: [clause], must_not: fields.map((f) => ({ term: { [f]: true } })) } };
}

/** The result-doc field an enrichment pass writes, e.g. `f0rtika.crowdstrike_prevented`. */
export function edrFlagField<K extends EvidenceSourceKey>(key: K, kind: EdrFlagKind): `f0rtika.${K}_${EdrFlagKind}` {
  return `f0rtika.${key}_${kind}`;
}

const ALL_FLAG_KINDS: readonly EdrFlagKind[] = ['detected', 'stage_detected', 'prevented', 'prevention_action', 'stage_prevented'];

/** A source's flag kinds: a confirmation has no prevention action. */
const kindsOf = (source: EvidenceSourceKey, kinds: readonly EdrFlagKind[]): readonly EdrFlagKind[] =>
  (source === CONFIRMED_SOURCE ? kinds.filter((k) => k !== 'prevention_action') : kinds);

/** `_source` includes for the evidence flags, source by source (every kind by default). */
export function edrFlagSourceFields(kinds: readonly EdrFlagKind[] = ALL_FLAG_KINDS): string[] {
  return evidenceSourceKeys().flatMap((v) => kindsOf(v, kinds).map((k) => edrFlagField(v, k)));
}

/**
 * One `<key>_detected: true` clause per source: the "an EDR saw it" half of
 * the combined score. Each is held to documents whose evidence no person set
 * aside (`unlessSetAside`), so a caller can put them in a `should` or a
 * `must_not` list as before.
 */
export function edrDetectedTerms(): QueryDslQueryContainer[] {
  return evidenceSourceKeys().map((v) => unlessSetAside({ term: { [edrFlagField(v, 'detected')]: true } }, 'detection'));
}

/**
 * "An EDR saw THIS result" — the per-document rule for views that score each
 * stage on its own (technique views, per-doc counts). On a bundle control the
 * wide `<key>_detected` only means some alert named the bundle (another stage
 * or the orchestrator), so a stage needs its own `<key>_stage_detected`; a
 * standalone doc's wide flag is its own detection. A vendor prevention on a
 * conclusive stage always comes with `_stage_detected` (the enrichment passes
 * only take a prevention from a stage match there), so `_prevented` needs no
 * term of its own, and a prevention without a detection stays silent, as in
 * the score. Chain-level verdicts keep `edrDetectedTerms()`.
 */
export function edrOwnDetectedClause(): QueryDslQueryContainer {
  return unlessSetAside({
    bool: {
      should: evidenceSourceKeys().flatMap((v) => [
        { term: { [edrFlagField(v, 'stage_detected')]: true } },
        {
          bool: {
            filter: [{ term: { [edrFlagField(v, 'detected')]: true } }],
            must_not: [{ term: { 'f0rtika.is_bundle_control': true } }],
          },
        },
      ]),
      minimum_should_match: 1,
    },
  }, 'detection');
}

/** The `_source` / top_metrics fields `hasOwnEdrDetection` reads. */
export function edrOwnDetectionFields(): string[] {
  return ['f0rtika.is_bundle_control', ...edrFlagSourceFields(['detected', 'stage_detected']), ...setAsideFields('detection')];
}

/** `edrOwnDetectedClause` evaluated in code, over fields read with `flag` (e.g. top_metrics values). */
export function hasOwnEdrDetection(flag: (field: string) => boolean): boolean {
  if (setAside(flag, 'detection')) return false;
  const bundleControl = flag('f0rtika.is_bundle_control');
  return evidenceSourceKeys().some((v) =>
    flag(edrFlagField(v, 'stage_detected'))
    || (!bundleControl && flag(edrFlagField(v, 'detected'))));
}

/** One `<key>_prevented: true` clause per source: an EDR stopped it itself (see classifyPairOutcome). Held as `edrDetectedTerms` is. */
export function edrPreventedTerms(): QueryDslQueryContainer[] {
  return evidenceSourceKeys().map((v) => unlessSetAside({ term: { [edrFlagField(v, 'prevented')]: true } }, 'prevention'));
}

/** The `_source` / top_metrics fields `hasEdrPrevention` reads. */
export function edrPreventionFields(): string[] {
  return [...edrFlagSourceFields(['prevented']), ...setAsideFields('prevention')];
}

/** `edrPreventedTerms` evaluated in code, over fields read with `flag`: some source's run-wide prevention counts. */
export function hasEdrPrevention(flag: (field: string) => boolean): boolean {
  if (setAside(flag, 'prevention')) return false;
  return evidenceSourceKeys().some((v) => flag(edrFlagField(v, 'prevented')));
}

// ── What the EDRs alone report ──
// The same questions with no confirmation counted and nothing set aside. Only
// for saying that a person's confirmation is why a result reads as it does
// (a mark on it), never for an outcome: every rule above reads
// `evidenceSourceKeys()` and honours a set-aside.

/** `edrDetectedTerms` over the vendors alone. */
export function vendorDetectedTerms(): QueryDslQueryContainer[] {
  return EDR_VENDOR_KEYS.map((v) => ({ term: { [edrFlagField(v, 'detected')]: true } }));
}

/** `edrPreventedTerms` over the vendors alone. */
export function vendorPreventedTerms(): QueryDslQueryContainer[] {
  return EDR_VENDOR_KEYS.map((v) => ({ term: { [edrFlagField(v, 'prevented')]: true } }));
}

/**
 * A document on which a person set evidence aside and an EDR reported some.
 * For a chain's run: the stage a lowering changed can have left the scored
 * results altogether (an error-coded stage is scored only while its prevention
 * counts), so its siblings cannot show what was taken away, only that a
 * set-aside is in effect on a run the EDRs reported on.
 */
export function setAsideOnVendorEvidenceClause(): QueryDslQueryContainer {
  return {
    bool: {
      filter: [
        { term: { [NOT_PREVENTED_FIELD]: true } },
        {
          bool: {
            should: EDR_VENDOR_KEYS.flatMap((v) => (['detected', 'stage_detected', 'prevented'] as const)
              .map((k) => ({ term: { [edrFlagField(v, k)]: true } }))),
            minimum_should_match: 1,
          },
        },
      ],
    },
  };
}

/** `hasOwnEdrDetection` over the vendors alone. */
export function hasOwnVendorDetection(flag: (field: string) => boolean): boolean {
  const bundleControl = flag('f0rtika.is_bundle_control');
  return EDR_VENDOR_KEYS.some((v) =>
    flag(edrFlagField(v, 'stage_detected'))
    || (!bundleControl && flag(edrFlagField(v, 'detected'))));
}

/** `hasEdrPrevention` over the vendors alone. */
export function hasVendorPrevention(flag: (field: string) => boolean): boolean {
  return EDR_VENDOR_KEYS.some((v) => flag(edrFlagField(v, 'prevented')));
}

/**
 * The per-vendor enrichment flags on a result row (API field names).
 * `<key>_stage_prevented` stays absent (not false) on docs enriched before it
 * existed, so readers can fall back to the older rule.
 */
export type EdrResultFlags =
  { [K in EvidenceSourceKey as `${K}_detected` | `${K}_stage_detected` | `${K}_prevented` | `${K}_stage_prevented`]?: boolean }
  & { [K in EdrVendorKey as `${K}_prevention_action`]?: string }
  // Evidence a person set aside: sent only where true, and only while the release counts a confirmation.
  & { confirmed_not_prevented?: true; confirmed_not_detected?: true };

/**
 * Bundle-group rollups of the evidence flags (API field names, e.g.
 * `crowdstrikePrevented`), as the rules count them: a source's rollup is false
 * where a person set its evidence aside, and `confirmedNotPrevented` /
 * `confirmedNotDetected` then say so.
 */
export type EdrGroupRollup = { [K in EvidenceSourceKey as `${K}Detected` | `${K}Prevented`]?: boolean }
  & { confirmedNotPrevented?: true; confirmedNotDetected?: true };

/** Compile-time type equality, for lists that can't import the registry (see vendor-assertions.ts). */
export type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
export type Assert<T extends true> = T;
