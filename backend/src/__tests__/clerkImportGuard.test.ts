import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const ALLOWED = [/^middleware\/clerk[^/]*\.ts$/, /^services\/identity\/clerk[^/]*\.ts$/];
// Any quoted @clerk/ specifier: static, side-effect, dynamic and require forms alike.
const IMPORTS_CLERK = /['"`]@clerk\//;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '__tests__' || e.name === 'node_modules') return [];
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : e.name.endsWith('.ts') ? [p] : [];
  });
}

describe('Clerk import boundary (backend)', () => {
  it('only the Clerk modules import @clerk/*', () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f).split('\\').join('/'));
    // A wrong SRC would scan nothing and pass; prove the scan saw the tree.
    expect(files.length).toBeGreaterThan(100);
    const matching = files.filter((f) => IMPORTS_CLERK.test(readFileSync(join(SRC, f), 'utf8')));
    expect(matching).toContain('middleware/clerk.middleware.ts');
    const offenders = matching.filter((f) => !ALLOWED.some((a) => a.test(f))).sort();
    expect(offenders).toEqual([]);
  });
});
