import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..');
const ALLOWED = [/^lib\/auth\/clerk\//];
// Any quoted @clerk/ specifier: static, side-effect, dynamic and require forms alike.
const IMPORTS_CLERK = /['"`]@clerk\//;

// Quoted specifiers that reach lib/auth/clerk: any naming `lib/auth/clerk`
// (alias or relative), and any relative one ending in `/clerk` or containing
// `/clerk/` (`./clerk`, `../clerk/hooks`, ...).
const DEEP_CLERK = /['"`][^'"`\n]*lib\/auth\/clerk[^'"`\n]*['"`]/;
const RELATIVE_CLERK = /['"`]\.{1,2}\/(?:[^'"`\n]*\/)?clerk(?:\/[^'"`\n]*)?['"`]/;
// The one specifier allowed inside lib/auth/, in boot.ts only.
const SEAM_CLERK_IMPORT = "import('./clerk')";

/** True when a file of lib/auth/ (outside its clerk folder) reaches the Clerk folder. */
function seamReachesClerk(file: string, text: string): boolean {
  const rest = file === 'lib/auth/boot.ts' ? text.replace(SEAM_CLERK_IMPORT, '') : text;
  return DEEP_CLERK.test(rest) || RELATIVE_CLERK.test(rest);
}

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
    expect(relativeClerk.test("from '../lib/auth/clerk/x'")).toBe(true);
    expect(relativeClerk.test("from './clerk'")).toBe(true);
    expect(deep.test("from '@/lib/auth/clerk/hooks'")).toBe(true);
  });

  // Inside lib/auth/ (outside its clerk folder) the one way to the Clerk
  // folder is boot.ts's dynamic import. Any other quoted specifier that names
  // the folder, by any spelling, would make Clerk statically reachable again.
  it('the seam reaches the Clerk folder through boot.ts\'s dynamic import only', () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f).split('\\').join('/'));
    const inAuth = files.filter((f) => f.startsWith('lib/auth/') && !f.startsWith('lib/auth/clerk/'));
    // Positive control: the scan sees the seam's files.
    expect(inAuth).toEqual(expect.arrayContaining(['lib/auth/index.ts', 'lib/auth/boot.ts']));
    const boot = readFileSync(join(SRC, 'lib/auth/boot.ts'), 'utf8');
    expect(boot.split(SEAM_CLERK_IMPORT).length - 1).toBe(1);
    const offenders = inAuth.filter((f) => seamReachesClerk(f, readFileSync(join(SRC, f), 'utf8')));
    expect(offenders).toEqual([]);

    // The rule itself, on text: each way around it is reported...
    const bootWith = (extra: string) => `const m = await ${SEAM_CLERK_IMPORT};\n${extra}\n`;
    expect(seamReachesClerk('lib/auth/boot.ts', bootWith(''))).toBe(false);
    expect(seamReachesClerk('lib/auth/index.ts', "import { clerkAuth } from '@/lib/auth/clerk';")).toBe(true);
    expect(seamReachesClerk('lib/auth/oidc/index.ts', "import { clerkAuth } from '../clerk';")).toBe(true);
    expect(seamReachesClerk('lib/auth/oidc/x.ts', "import { useAuthState } from '../clerk/hooks';")).toBe(true);
    expect(seamReachesClerk('lib/auth/boot.ts', bootWith("export { clerkAuth } from './clerk';"))).toBe(true);
    expect(seamReachesClerk('lib/auth/boot.ts', bootWith("import { clerkAuth } from './clerk/index';"))).toBe(true);
    expect(seamReachesClerk('lib/auth/x.ts', SEAM_CLERK_IMPORT)).toBe(true);
    expect(seamReachesClerk('lib/auth/x.ts', "import x from '../../lib/auth/clerk/hooks';")).toBe(true);
    // ...and ordinary specifiers are not.
    expect(seamReachesClerk('lib/auth/index.ts', "import type { X } from './types';")).toBe(false);
    expect(seamReachesClerk('lib/auth/boot.ts', bootWith("const o = await import('./oidc');"))).toBe(false);
  });

  // The OIDC implementation is reached the same way as Clerk's: through
  // boot.ts's dynamic import only. A page that imported lib/auth/oidc would
  // bypass the seam and load the OIDC chunk in Clerk mode.
  it('nothing outside lib/auth/ imports from lib/auth/oidc', () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f).split('\\').join('/'));
    const deepOidc = /['"`][^'"`\n]*lib\/auth\/oidc[^'"`\n]*['"`]/;
    const relativeOidc = /['"`]\.{1,2}\/(?:[^'"`\n]*\/)?oidc(?:\/[^'"`\n]*)?['"`]/;
    const reaches = (text: string) => deepOidc.test(text) || relativeOidc.test(text);
    const offenders = files
      .filter((f) => !f.startsWith('lib/auth/'))
      .filter((f) => reaches(readFileSync(join(SRC, f), 'utf8')))
      .sort();
    expect(offenders).toEqual([]);

    // Positive control: in the seam, outside the oidc folder, the scan finds
    // the one reference there is, boot.ts's dynamic import.
    const seamRefs = files
      .filter((f) => f.startsWith('lib/auth/') && !f.startsWith('lib/auth/oidc/'))
      .filter((f) => reaches(readFileSync(join(SRC, f), 'utf8')));
    expect(seamRefs).toEqual(['lib/auth/boot.ts']);
    const boot = readFileSync(join(SRC, 'lib/auth/boot.ts'), 'utf8');
    expect(boot.split("import('./oidc')").length - 1).toBe(1);

    // The rule itself, on text: every spelling is caught, and the mode name is not.
    expect(reaches("import { oidcAuth } from '@/lib/auth/oidc';")).toBe(true);
    expect(reaches("import { useSession } from '@/lib/auth/oidc/hooks';")).toBe(true);
    expect(reaches("import x from '../../lib/auth/oidc/session';")).toBe(true);
    expect(reaches("const m = await import('../auth/oidc');")).toBe(true);
    expect(reaches("export * from './oidc';")).toBe(true);
    expect(reaches("if (mode === 'oidc') return null;")).toBe(false);
    expect(reaches("import { useAuthConfig } from '@/lib/auth';")).toBe(false);
  });

  // A manual chunk group for Clerk also takes in react-dom, which the entry
  // needs, so the page would load Clerk up front again. Without a group, Clerk
  // stays in the chunk of boot.ts's dynamic import.
  it('the build config gives Clerk no manual chunk', () => {
    const config = readFileSync(join(SRC, '..', 'vite.config.ts'), 'utf8');
    // Positive control: this is the build config, with its other chunk groups.
    expect(config).toMatch(/manualChunks/);
    for (const group of ['vendor-react', 'vendor-charts', 'vendor-ui', 'vendor-code']) {
      expect(config).toContain(`'${group}'`);
    }
    expect(config).not.toMatch(/@clerk|vendor-clerk/);
  });
});
