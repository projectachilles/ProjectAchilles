// Which alerts Achilles may act on in an EDR (auto-resolve of every EDR, and
// SentinelOne's automatic mitigation): only those whose own evidence names their
// test. The enrichment pass also matches an alert by the first word of the
// bundle's name in a path (evidence-correlation.ts), and that word can be the
// name of a real product: a bundle "Tailscale Remote Access" is matched to any
// alert about `C:\Program Files\Tailscale\`. That will do for a verdict, but such
// an alert may be a real one, so it is left to a person.
//
// The main program and every stage program of a test have its UUID in their
// names. Every vendor's sync puts all the files it matches by, parent and
// originating processes included, into the two fields below, in lower case.

import type { QueryDslQueryContainer } from '@elastic/elasticsearch/lib/api/types.js';

export const AUTO_RESOLVE_EVIDENCE_FIELDS = ['evidence_filenames', 'evidence_filepaths'] as const;

/** Any UUID in a stored file name or path. */
const HOLDS_UUID = '.*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}.*';

/**
 * Search filter: some UUID in the evidence. Which one it is, is checked by
 * `alertNamesTest`. Both the field and its `.keyword`, because older indices
 * map the field itself as a keyword; as text it holds only the parts between
 * the hyphens and matches nothing.
 */
export const EVIDENCE_HOLDS_UUID: QueryDslQueryContainer = {
  bool: {
    should: AUTO_RESOLVE_EVIDENCE_FIELDS.flatMap((f) => [
      { regexp: { [f]: { value: HOLDS_UUID } } },
      { regexp: { [`${f}.keyword`]: { value: HOLDS_UUID } } },
    ]),
    minimum_should_match: 1,
  },
};

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const CANDIDATES_READ = 500;

/**
 * How many alerts to read for a pass that takes `maxPerPass`. More, because
 * alerts with another UUID, such as that of an installer, also come back, and
 * would otherwise fill the oldest-first queue for good.
 */
export const candidatesToRead = (maxPerPass: number): number => Math.max(maxPerPass, CANDIDATES_READ);

/**
 * Whether a file name or path of the alert holds the UUID of its test. A test id
 * that is no UUID proves nothing: a short word could be part of any path.
 */
export function alertNamesTest(
  source: { evidence_filenames?: unknown; evidence_filepaths?: unknown } | undefined,
  testUuid: string,
): boolean {
  if (!UUID_RE.test(testUuid)) return false;
  const wanted = testUuid.toLowerCase();
  return AUTO_RESOLVE_EVIDENCE_FIELDS.flatMap((f) => source?.[f])
    .some((v) => typeof v === 'string' && v.toLowerCase().includes(wanted));
}
