import { describe, it, expect } from 'vitest';
import { parseArgs } from '../registry.js';

// parseArgs gets the arguments alone: bin/achilles.ts drops the runtime and the
// program's own path. A compiled binary's path is `/$bunfs/root/…` on Linux and
// macOS but `B:/~BUN/root/…` on Windows, so no rule on the text can find it.
describe('parseArgs', () => {
  it('reads the first argument as the command, whatever it contains', () => {
    const parsed = parseArgs(['bundles.js', 'list']);
    expect(parsed.command).toBe('bundles.js');
    expect(parsed.subcommand).toBe('list');
  });

  it('reads a command, a subcommand, arguments and flags', () => {
    const parsed = parseArgs(['tests', 'validate', './bun-library', '--folder', '--json']);
    expect(parsed.command).toBe('tests');
    expect(parsed.subcommand).toBe('validate');
    expect(parsed.positional).toEqual(['./bun-library']);
    expect(parsed.flags.folder).toBe(true);
    expect(parsed.globalFlags.json).toBe(true);
  });
});
