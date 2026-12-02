import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { sourceFilesRelative } from './helpers/sourceFiles.js';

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

// server.ts cannot be imported in a test (it starts the server), so the rule
// that the CLI is wired only through authChain.ts is checked in its text.
describe('server.ts CLI wiring', () => {
  const lines = src.split('\n');

  it('read the real file', () => {
    expect(lines.length).toBeGreaterThan(100);
    expect(src).toContain('buildCliAuth(authConfig)');
  });

  it('mounts CLI token auth only through buildCliAuth', () => {
    expect(src).not.toMatch(/acceptCliAuth/);
  });

  // The CLI device-flow routes are reached only through buildCliRoutes
  // (authChain.ts), whose behaviour in each mode is tested in
  // middleware/__tests__/authChain.cli.test.ts. Matched as bare text, so the
  // quote style of an import cannot hide one.
  it('loads the CLI routes only in authChain.ts', () => {
    const files = sourceFilesRelative();
    // A wrong SRC would scan nothing and pass; prove the scan saw the tree.
    expect(files.length).toBeGreaterThan(100);
    const importers = files.filter((f) => readFileSync(join(SRC, f), 'utf8').includes('cli-auth.routes'));
    expect(importers).toEqual(['middleware/authChain.ts']);
  });

  it('server.ts does not load or mount the CLI router itself', () => {
    expect(src).not.toContain('cli-auth.routes');
    expect(src).not.toContain('cliAuthRoutes');
    expect(src).not.toContain('acceptCliAuth');
    expect(src).toContain('buildCliRoutes(authConfig)');
  });
});
