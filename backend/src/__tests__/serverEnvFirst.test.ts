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

  it("mounts '/api/cli/auth' in the block that an exact Clerk-mode test opens", () => {
    expect(cliMountsOnlyInClerkBlock(src)).toBe(true);
  });

  it('the strict check refuses a mount outside that block or under a wider condition', () => {
    const mount = "  app.use('/api/cli/auth', cliAuthRoutes);";
    const accepted = ["if (authConfig.mode === 'clerk') {", mount, '}'];
    expect(cliMountsOnlyInClerkBlock(accepted.join('\n'))).toBe(true);
    const refused = [
      // After a closed Clerk block.
      ["if (authConfig.mode === 'clerk') {", '  other();', '}', mount],
      // In its else.
      ["if (authConfig.mode === 'clerk') {", '  other();', '} else {', mount, '}'],
      // Under a condition that is not the mode test alone.
      ["if (authConfig.mode === 'clerk' || true) {", mount, '}'],
      ["if (authConfig.mode === 'clerk' && x) {", mount, '}'],
      ["if (authConfig.mode !== 'clerk') {", mount, '}'],
      // In a nested block of its own, or a block another statement opens.
      ["if (authConfig.mode === 'clerk') {", '  if (x) {', mount, '  }', '}'],
      ["if (authConfig.mode === 'clerk') {", '}', 'for (const x of y) {', mount, '}'],
      // At the top level, and mounted twice.
      [mount],
      ["if (authConfig.mode === 'clerk') {", mount, mount, '}'],
    ];
    for (const layout of refused) expect(cliMountsOnlyInClerkBlock(layout.join('\n'))).toBe(false);
  });
});

/**
 * True when the source mounts '/api/cli/auth' exactly once, and the innermost
 * block holding that line is opened by a line that is exactly
 * `if (authConfig.mode === 'clerk') {`. Walks back from the mount counting
 * braces, so a block closed before the mount (and any else after it) is
 * skipped rather than taken for the enclosing one.
 */
function cliMountsOnlyInClerkBlock(text: string): boolean {
  const lines = text.split('\n');
  const mounts = lines.flatMap((l, i) => (l.includes("'/api/cli/auth'") ? [i] : []));
  if (mounts.length !== 1) return false;
  let depth = 0;
  for (let i = mounts[0] - 1; i >= 0; i--) {
    const line = lines[i];
    for (let c = line.length - 1; c >= 0; c--) {
      if (line[c] === '}') depth++;
      else if (line[c] === '{') {
        if (depth > 0) {
          depth--;
          continue;
        }
        // The brace that opens the block holding the mount.
        return c === line.trimEnd().length - 1 && /^\s*if \(authConfig\.mode === 'clerk'\) \{\s*$/.test(line);
      }
    }
  }
  return false;
}
