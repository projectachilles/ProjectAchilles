import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// The offline library check bundles these modules, so what they import is a
// closed set: nothing may pull in the console's services.
const BROWSER = path.resolve(__dirname, '..');
const ENTRY = ['testContract', 'testFolders', 'kitVersion', 'categories'].map(n => path.join(BROWSER, `${n}.ts`));
const ALLOWED = [
  'browser/categories', 'browser/kitVersion', 'browser/readmeRules', 'browser/testContract',
  'browser/testFolders', 'browser/repositoryRoot', 'tests/embeddedFiles', 'browser/versionIdentity',
].map(m => path.resolve(BROWSER, '..', `${m}.ts`));
const BUILTINS = new Set(['fs', 'path', 'crypto']);

function importsOf(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  const re = /^\s*(import|export)\s+(type\s+)?([\w\s{},*$]*?)\s*from\s*['"]([^'"]+)['"]/gms;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m[2]) continue; // import type / export type
    out.push(m[4]);
  }
  const sideEffect = /^\s*import\s+['"]([^'"]+)['"]/gm;
  while ((m = sideEffect.exec(src))) out.push(m[1]);
  return out;
}

describe('the library check imports a closed set of modules', () => {
  it('reaches only the allowlist', () => {
    const seen = new Set<string>();
    const queue = [...ENTRY];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      expect(ALLOWED, `module outside the allowlist: ${file}`).toContain(file);
      for (const spec of importsOf(file)) {
        if (spec.startsWith('.')) {
          queue.push(path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts')));
        } else {
          expect(BUILTINS.has(spec.replace(/^node:/, '')), `${file} imports ${spec}`).toBe(true);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(4);
  });
});
