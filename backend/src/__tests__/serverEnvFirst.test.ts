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

// server.ts cannot be imported in a test (it starts the server), so the rule
// that the CLI is off in OIDC mode is checked in its text.
describe('server.ts CLI wiring', () => {
  const lines = src.split('\n');

  it('read the real file', () => {
    expect(lines.length).toBeGreaterThan(100);
    expect(src).toContain('buildCliAuth(authConfig)');
  });

  it('mounts CLI token auth only through buildCliAuth', () => {
    expect(src).not.toMatch(/acceptCliAuth/);
  });

  it("mounts '/api/cli/auth' only inside a Clerk-mode block", () => {
    const mounts = lines.flatMap((l, i) => (l.includes("'/api/cli/auth'") ? [i] : []));
    expect(mounts).toHaveLength(1);
    // The nearest line above the mount that opens an if block.
    let opener = mounts[0] - 1;
    while (opener >= 0 && !/\bif \(.*\{\s*$/.test(lines[opener])) opener--;
    expect(opener).toBeGreaterThanOrEqual(0);
    expect(lines[opener]).toContain("authConfig.mode === 'clerk'");
  });
});
