import { describe, it, expect } from 'vitest';

// Modules read the sign-in mode while they load, so a shell that exports
// AUTH_MODE must not flip the suite into another mode. The setup file removes
// it before each test file; a test that needs a mode sets it itself.
describe('test environment', () => {
  it('does not inherit AUTH_MODE from the shell', () => {
    expect(process.env.AUTH_MODE).toBeUndefined();
  });
});
