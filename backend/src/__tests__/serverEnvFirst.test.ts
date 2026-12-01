import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// The mode is read while modules load, so the env file must be loaded by the
// first import, not in the body of server.ts.
const SRC = fileURLToPath(new URL('..', import.meta.url));
const src = readFileSync(join(SRC, 'server.ts'), 'utf8');

describe('server.ts environment loading', () => {
  it('imports ./env.js before anything else', () => {
    const first = src.split('\n').find((l) => /^import\b/.test(l));
    expect(first).toBe("import './env.js';");
  });

  it('does not load the env file a second time in the body', () => {
    expect(src).not.toMatch(/dotenv/);
  });
});
