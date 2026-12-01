import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..');
const ALLOWED = [/^lib\/auth\/clerk\//];
// Any quoted @clerk/ specifier: static, side-effect, dynamic and require forms alike.
const IMPORTS_CLERK = /['"`]@clerk\//;

// Files that still import Clerk directly; the tasks that move them onto
// `@/lib/auth` empty this list.
const KNOWN = [
  'App.tsx',
  'components/auth/RequireAuth.tsx',
  'components/layout/AccountRow.tsx',
  'components/layout/AppShell.tsx',
  'hooks/useAnalyticsAuth.tsx',
  'hooks/useAppRole.ts',
  'hooks/useAuthenticatedApi.ts',
  'hooks/useBuildQueue.tsx',
  'hooks/useConsoleIdentity.tsx',
  'hooks/useTestPreferences.ts',
  'pages/auth/CliAuthPage.tsx',
  'pages/auth/SignInPage.tsx',
  'pages/auth/SignUpPage.tsx',
  'pages/auth/UserProfilePage.tsx',
  'pages/settings/components/UsersTab.tsx',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '__tests__' || e.name === 'node_modules') return [];
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.ts') || e.name.endsWith('.tsx') ? [p] : [];
  });
}

describe('Clerk import boundary (frontend)', () => {
  it('only the Clerk seam and the known files import @clerk/*', () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f).split('\\').join('/'));
    // A wrong SRC would scan nothing and pass; prove the scan saw the tree.
    expect(files.length).toBeGreaterThan(100);
    const matching = files.filter((f) => IMPORTS_CLERK.test(readFileSync(join(SRC, f), 'utf8')));
    expect(matching).toContain('App.tsx');
    const offenders = matching.filter((f) => !ALLOWED.some((a) => a.test(f))).sort();
    expect(offenders).toEqual(KNOWN);
  });
});
