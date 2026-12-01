import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SRC, sourceFilesRelative } from './helpers/sourceFiles.js';

const ALLOWED = [/^middleware\/clerk[^/]*\.ts$/, /^services\/identity\/clerk[^/]*\.ts$/];
// Any quoted @clerk/ specifier: static, side-effect, dynamic and require forms alike.
const IMPORTS_CLERK = /['"`]@clerk\//;

describe('Clerk import boundary (backend)', () => {
  const files = sourceFilesRelative();

  it('only the Clerk modules import @clerk/*', () => {
    // A wrong SRC would scan nothing and pass; prove the scan saw the tree.
    expect(files.length).toBeGreaterThan(100);
    const matching = files.filter((f) => IMPORTS_CLERK.test(readFileSync(join(SRC, f), 'utf8')));
    expect(matching).toContain('middleware/clerk.middleware.ts');
    const offenders = matching.filter((f) => !ALLOWED.some((a) => a.test(f))).sort();
    expect(offenders).toEqual([]);
  });

  it('the always-loaded Clerk middleware imports Clerk only by mode', () => {
    const text = readFileSync(join(SRC, 'middleware/clerk.middleware.ts'), 'utf8');
    expect(text).not.toMatch(/^import\s+(?!type\b)[^;]*['"]@clerk\//m);
    expect(text).toContain("await import('@clerk/express')");
  });

  it('the Clerk-only modules are reached only through their loaders', () => {
    const importers = (specifier: RegExp) => files.filter((f) => specifier.test(readFileSync(join(SRC, f), 'utf8')));
    expect(importers(/['"`][^'"`]*clerkDirectory\.js['"`]/)).toEqual(['services/identity/directory.ts']);
    expect(importers(/['"`][^'"`]*clerkClaimsFallback\.middleware\.js['"`]/)).toEqual(['middleware/authChain.ts']);
  });
});
