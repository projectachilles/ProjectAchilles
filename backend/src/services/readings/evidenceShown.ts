/**
 * What the EDRs had reported on a run's result documents, as a short list per
 * document: each flag that is set, and each prevention action with its value.
 *
 * A reading keeps the list of the documents it was made on, and a confirmed
 * proposal that takes protection away covers that list and nothing else: it
 * is refused when the documents carry more by the time a person confirms, and
 * it stops being in effect when they carry more later.
 *
 * It is a list of the rules' own inputs, not of alerts: a second alert that
 * sets nothing the first did not is not seen.
 */

import { EDR_VENDOR_KEYS, edrFlagField } from '../outcomes/vendors.js';
import { getSourceField } from '../reports/stageOutcome.js';

/** A reading made before the list was kept, or without the EDR's side of the run. */
export const NO_EVIDENCE_LIST = 'This reading does not record what the EDRs had reported on the run when it was made, so it cannot take protection away. Only a later reading of the run can, and one is made only when the run\'s evidence changes while it is still being read.';
export const EVIDENCE_SINCE_READING = 'An EDR has reported evidence on this run that was not there when the reading was made, so this reading cannot take protection away. Only a later reading of the run can, and one is made only while the run is still being read.';

const FLAGS = ['detected', 'stage_detected', 'prevented', 'stage_prevented'] as const;

/** The fields `evidenceOn` reads, for a search that fetches them. */
export const EVIDENCE_FIELDS = EDR_VENDOR_KEYS.flatMap((v) => [...FLAGS, 'prevention_action' as const].map((kind) => edrFlagField(v, kind)));

export function evidenceOn(source: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of EDR_VENDOR_KEYS) {
    for (const kind of FLAGS) {
      if (getSourceField(source, edrFlagField(v, kind)) === true) out.push(`${v}_${kind}`);
    }
    const action = getSourceField(source, edrFlagField(v, 'prevention_action'));
    if (typeof action === 'string' && action !== '') out.push(`${v}_prevention_action=${action}`);
  }
  return out;
}

/** The list of every document a reading was made on, as stored with the reading. */
export function evidenceShown(docs: Record<string, Record<string, unknown>>): string {
  return JSON.stringify(Object.fromEntries(Object.keys(docs).sort().map((id) => [id, evidenceOn(docs[id])])));
}

/** A stored list read back; null when there is none or it is not one. */
export function parseEvidenceShown(text: string | null | undefined): Map<string, string[]> | null {
  if (typeof text !== 'string' || text === '') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = new Map<string, string[]>();
  for (const [id, list] of Object.entries(parsed)) {
    if (!Array.isArray(list) || !list.every((e) => typeof e === 'string')) return null;
    out.set(id, list as string[]);
  }
  return out;
}

/** What a document carries now that the list does not have. A document the list does not name was shown with nothing. */
export function notShown(shown: ReadonlyMap<string, string[]>, id: string, source: Record<string, unknown>): string[] {
  const list = shown.get(id) ?? [];
  return evidenceOn(source).filter((e) => !list.includes(e));
}
