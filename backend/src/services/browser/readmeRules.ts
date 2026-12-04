// The README and info-card patterns the indexer reads and the contract check
// tests for. No imports, so an offline check can use them.

/** README `**Test Score**: **n/10**` line. */
export const README_SCORE = /\*\*Test Score\*\*:\s*\*\*(\d+(?:\.\d+)?)\/10\*\*/i;
/** README `## Overview` section. */
export const README_OVERVIEW = /##\s*Overview\s*\n([\s\S]*?)(?=\n##|$)/i;
/** Info card `## Test Score: n/10` heading. */
export const INFO_CARD_SCORE = /##\s*Test Score:\s*(\d+(?:\.\d+)?)\/10/i;
