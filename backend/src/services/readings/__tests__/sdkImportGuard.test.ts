import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// The model provider's SDK is named in one module, which loads it on first use.
// An install with readings off must never load it, and nothing else may send a
// request with the stored key.
const SRC = fileURLToPath(new URL('../../../', import.meta.url));
const ALLOWED = 'services/readings/anthropicProvider.ts';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sourceFiles(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

describe('the model provider SDK', () => {
  const files = sourceFiles(SRC);

  it('is named by one module under src/', () => {
    const naming = files.filter((f) => /@anthropic-ai\//.test(readFileSync(f, 'utf8'))).map((f) => relative(SRC, f));
    expect(naming).toEqual([ALLOWED]);
  });

  it('is loaded on first use: its only value import is a dynamic one', () => {
    const text = readFileSync(join(SRC, ALLOWED), 'utf8');
    const statics = text.split('\n').filter((l) => /^import .*@anthropic-ai\//.test(l));
    expect(statics.length).toBeGreaterThan(0);
    for (const line of statics) expect(line).toMatch(/^import type /);
    expect(text).toMatch(/await import\('@anthropic-ai\/sdk'\)/);
  });

  it('is reached by the pass and the routes only through the provider interface', () => {
    const direct = files
      .filter((f) => /from '.*anthropicProvider\.js'/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f))
      .sort();
    // provider.ts loads it; pass.ts and the routes take constants and pure helpers only.
    expect(direct).toEqual(['api/readings.routes.ts', 'services/readings/pass.ts']);
    expect(readFileSync(join(SRC, 'services/readings/provider.ts'), 'utf8')).toMatch(/await import\('\.\/anthropicProvider\.js'\)/);
  });
});
