import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const ALLOWED = [/^middleware\/clerk[^/]*\.ts$/, /^services\/identity\/clerk[^/]*\.ts$/];
const IMPORTS_CLERK = /(from\s+['"]@clerk\/|import\(\s*['"]@clerk\/)/;
/** Files still to be moved behind the seam. Tasks 3-5 empty this list; it never grows. */
const KNOWN = [
  'api/cli-auth.routes.ts',
  'api/risk-acceptance.routes.ts',
  'api/users.routes.ts',
  'services/notices/userLabel.ts',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '__tests__' || e.name === 'node_modules') return [];
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : e.name.endsWith('.ts') ? [p] : [];
  });
}

describe('Clerk import boundary (backend)', () => {
  it('only the Clerk modules import @clerk/*', () => {
    const offenders = sourceFiles(SRC)
      .map((f) => relative(SRC, f).split('\\').join('/'))
      .filter((f) => !ALLOWED.some((a) => a.test(f)))
      .filter((f) => IMPORTS_CLERK.test(readFileSync(join(SRC, f), 'utf8')))
      .sort();
    expect(offenders).toEqual(KNOWN);
  });
});
