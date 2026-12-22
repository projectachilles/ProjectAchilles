/**
 * EDR vendor registry, mirrored from backend/src/services/outcomes/vendors.ts
 * (a parity test reads the backend file, so change both together). Every
 * vendor here has an enrichment pass writing `<key>_detected`,
 * `<key>_stage_detected`, `<key>_prevented`, `<key>_prevention_action` and
 * `<key>_stage_prevented` on result rows; verdict copy, stage badges and the report iterate this list.
 *
 * Display names are verbatim from before the registry existed:
 * `name` verdict copy, `label` reports and emails, `productName` report
 * Method, `abbrev` compact stage badges, `reportName` report diagrams.
 */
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
 * Whose prevention action names a stage when several vendors report one. Not
 * registry order: CrowdStrike's disposition is the most specific, Defender's
 * remediation status the least.
 */
export const PREVENTION_ACTION_PRECEDENCE: readonly EdrVendorKey[] = ['crowdstrike', 'sentinelone', 'sophos', 'cortex', 'defender'];

export function edrVendor(key: EdrVendorKey): EdrVendor {
  const vendor = EDR_VENDORS.find((v) => v.key === key);
  if (!vendor) throw new Error(`Unknown EDR vendor: ${key}`);
  return vendor;
}

/**
 * Lookup for vendor ids that come from the API. A newer backend can send a
 * vendor this build doesn't know (frontend and backend deploy separately), so
 * display paths fall back to the raw id instead of throwing.
 */
export function findEdrVendor(key: string): EdrVendor | undefined {
  return EDR_VENDORS.find((v) => v.key === key);
}

/** Display name for a vendor id from the API, falling back to the raw id for an unknown one. */
export function edrVendorName(key: string): string {
  return findEdrVendor(key)?.name ?? key;
}

/**
 * A person's confirmation of what a run's reading proposed, as the outcome
 * rules read it: one more source of evidence beside the EDRs, with the same
 * flags (`confirmed_detected`, `confirmed_stage_detected`, `confirmed_prevented`,
 * `confirmed_stage_prevented`). Mirrors `CONFIRMED_SOURCE` in the backend's
 * outcomes/vendors.ts. It is never a vendor: it has no display name and no
 * prevention action, and nothing that lists the EDRs themselves lists it.
 * A server sends the flags only where a result has one, and only while its
 * release lets a person confirm a proposal.
 */
export const CONFIRMED_SOURCE = 'confirmed';

export type EvidenceSourceKey = EdrVendorKey | typeof CONFIRMED_SOURCE;

/** Everything the outcome rules count as "something saw or stopped this": the EDRs, then a person's confirmation. */
export const EVIDENCE_SOURCE_KEYS: readonly EvidenceSourceKey[] = [...EDR_VENDOR_KEYS, CONFIRMED_SOURCE];

/** How a label says that an outcome rests on a person's confirmation and not on the rules alone. */
export const CONFIRMED_MARK = 'confirmed by a person';

/**
 * How many confirmed overrides are in effect on the results of a period, as
 * the server counts them (one per run, however many stages it has), and how
 * many of those set an EDR's evidence aside. Absent from an answer when none is.
 */
export interface ConfirmedCount {
  overrides: number;
  setAside: number;
}

/**
 * The count in words, for the places that show a number a confirmation can be
 * in. It says "in this period", never "in this score": a run with a later
 * result of the same test on the same endpoint is in the period and not in a
 * latest-result score.
 */
/** The count as a figure beside its label: "2 runs", "2 runs · 1 lowered". */
export function confirmedCountShort(count: ConfirmedCount): string {
  const n = count.overrides;
  const runs = `${n.toLocaleString('en-US')} ${n === 1 ? 'run' : 'runs'}`;
  return count.setAside > 0 ? `${runs} · ${Math.min(count.setAside, n).toLocaleString('en-US')} lowered` : runs;
}

export function confirmedCountText(count: ConfirmedCount): string {
  const n = count.overrides;
  const runs = `${n.toLocaleString('en-US')} ${n === 1 ? 'run' : 'runs'} in this period ${n === 1 ? 'reads' : 'read'} as ${n === 1 ? 'it does' : 'they do'} because a person confirmed ${n === 1 ? 'it' : 'them'}`;
  if (count.setAside <= 0) return runs;
  return `${runs} (${count.setAside >= n ? (n === 1 ? 'it lowered the result' : 'all lowered the result') : `${count.setAside.toLocaleString('en-US')} lowered the result`})`;
}

/**
 * The per-source flags on a result row. `<key>_stage_prevented` is absent
 * (not false) on rows enriched before it existed. Only a vendor has a
 * prevention action.
 */
export type EdrResultFlags =
  { [K in EvidenceSourceKey as `${K}_detected` | `${K}_stage_detected` | `${K}_prevented` | `${K}_stage_prevented`]?: boolean }
  & { [K in EdrVendorKey as `${K}_prevention_action`]?: string }
  & EvidenceSetAside;

/**
 * Evidence a person set aside on a result (a confirmed proposal that takes
 * protection away). The EDRs' own flags stay on the row as the EDRs wrote
 * them, and the outcome rules leave them out: `confirmed_not_prevented` every
 * source's prevention, `confirmed_not_detected` every source's evidence,
 * detection and prevention. Mirrors `NOT_PREVENTED_FIELD` /
 * `NOT_DETECTED_FIELD` in the backend's outcomes/vendors.ts. A server sends
 * them only where true, and only while its release lets a person confirm.
 */
export interface EvidenceSetAside {
  confirmed_not_prevented?: boolean;
  confirmed_not_detected?: boolean;
}

/** What a lowering sets aside on a row: nothing, the prevention, or all of the evidence. */
export function evidenceSetAside(row: EvidenceSetAside): 'not_detected' | 'not_prevented' | null {
  return row.confirmed_not_detected === true ? 'not_detected' : row.confirmed_not_prevented === true ? 'not_prevented' : null;
}

/**
 * Bundle-group rollups of the flags (e.g. `crowdstrikePrevented`,
 * `confirmedPrevented`), as the server's rules count them: a source's rollup
 * is false where a person set its evidence aside, and `confirmedNotPrevented`
 * / `confirmedNotDetected` then say so.
 */
export type EdrGroupRollup = { [K in EvidenceSourceKey as `${K}Detected` | `${K}Prevented`]?: boolean }
  & { confirmedNotPrevented?: boolean; confirmedNotDetected?: boolean };
