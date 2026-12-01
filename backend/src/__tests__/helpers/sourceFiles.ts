import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

/** backend/src, for tests that read the source tree. */
export const SRC = fileURLToPath(new URL('../..', import.meta.url));

/** Every non-test .ts file under `dir` (no __tests__ folders, no node_modules), as absolute paths. */
export function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '__tests__' || e.name === 'node_modules') return [];
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : e.name.endsWith('.ts') ? [p] : [];
  });
}

/** The same files relative to backend/src, with forward slashes. */
export function sourceFilesRelative(): string[] {
  return sourceFiles(SRC).map((f) => relative(SRC, f).split('\\').join('/'));
}
