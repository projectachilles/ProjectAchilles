import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..');
const ALLOWED = [/^lib\/auth\/clerk\//];
// Any quoted @clerk/ specifier: static, side-effect, dynamic and require forms alike.
const IMPORTS_CLERK = /['"`]@clerk\//;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '__tests__' || e.name === 'node_modules') return [];
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.ts') || e.name.endsWith('.tsx') ? [p] : [];
  });
}

describe('Clerk import boundary (frontend)', () => {
  it('only the Clerk seam imports @clerk/*', () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f).split('\\').join('/'));
    // A wrong SRC would scan nothing and pass; prove the scan saw the tree.
    expect(files.length).toBeGreaterThan(100);
    const matching = files.filter((f) => IMPORTS_CLERK.test(readFileSync(join(SRC, f), 'utf8')));
    // The scan must see a file that does import Clerk, or a broken regex would pass.
    expect(matching).toContain('lib/auth/clerk/hooks.ts');
    const offenders = matching.filter((f) => !ALLOWED.some((a) => a.test(f))).sort();
    expect(offenders).toEqual([]);
  });

  // Catches a file outside lib/auth/ importing into lib/auth/clerk: any quoted
  // specifier containing `lib/auth/clerk` (alias or relative), or a relative
  // specifier that ends in `/clerk` or contains `/clerk/` from outside lib/auth/.
  it('nothing outside lib/auth/ imports into lib/auth/clerk', () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f).split('\\').join('/'));
    const deep = /['"`][^'"`\n]*lib\/auth\/clerk[^'"`\n]*['"`]/;
    const relativeClerk = /['"`]\.{1,2}\/(?:[^'"`\n]*\/)?clerk(?:\/[^'"`\n]*)?['"`]/;
    const reaches = (f: string, text: string) =>
      deep.test(text) || (!f.startsWith('lib/auth/') && relativeClerk.test(text));
    const offenders = files
      .filter((f) => !f.startsWith('lib/auth/'))
      .filter((f) => reaches(f, readFileSync(join(SRC, f), 'utf8')))
      .sort();
    expect(offenders).toEqual([]);
    // Positive control: the seam's own index must be seen importing from ./clerk/.
    const index = readFileSync(join(SRC, 'lib/auth/index.ts'), 'utf8');
    expect(index).toMatch(/from '\.\/clerk\//);
    expect(relativeClerk.test("from '../lib/auth/clerk/x'")).toBe(true);
    expect(relativeClerk.test("from './clerk'")).toBe(true);
    expect(deep.test("from '@/lib/auth/clerk/hooks'")).toBe(true);
  });
});
