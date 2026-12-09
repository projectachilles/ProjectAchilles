import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { findAcceptanceFor, effectiveScope } from '../acceptanceCoverage.js';
import type { AcceptanceTarget, AcceptanceLookup } from '../acceptanceCoverage.js';

// The console holds the same table in its riskAcceptanceLookup test.
interface Row { name: string; target: AcceptanceTarget; acceptances: AcceptanceLookup; covered: boolean }
const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN: Row[] = JSON.parse(readFileSync(resolve(here, 'fixtures/acceptanceCoverageGolden.json'), 'utf8'));

describe('findAcceptanceFor', () => {
  it.each(GOLDEN.map((r) => [r.name, r] as const))('%s', (_n, row) => {
    expect(findAcceptanceFor(row.target, row.acceptances) !== undefined).toBe(row.covered);
  });

  it('prefers the host match over a global one', () => {
    const row = GOLDEN.find((r) => r.name === 'host and global both present')!;
    const [host, global] = row.acceptances[row.target.test_name];
    const found = findAcceptanceFor(row.target, {
      [row.target.test_name]: [global, { ...host, hostname: 'WS-014' }],
    });
    expect(found?.acceptance_id).toBe(host.acceptance_id);
  });

  it('infers scope for legacy entries', () => {
    expect(effectiveScope({ hostname: 'WS-014' })).toBe('host');
    expect(effectiveScope({})).toBe('global');
    expect(effectiveScope({ scope: 'global', hostname: 'WS-014' })).toBe('global');
  });
});
