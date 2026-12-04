// Category folders of a categorical test library, and the test-folder name rule.
// One place, so the indexer, the build service, the agent catalog and the
// contract check never disagree.

export const KNOWN_CATEGORIES = ['cyber-hygiene', 'intel-driven', 'mitre-top10', 'phase-aligned'] as const;

export type KnownCategory = (typeof KNOWN_CATEGORIES)[number];

/** A test folder name: a UUID. */
export const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
