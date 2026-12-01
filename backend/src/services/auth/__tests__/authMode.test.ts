import { describe, it, expect } from 'vitest';
import { authMode } from '../authMode.js';

describe('authMode', () => {
  it.each([[undefined, 'clerk'], ['', 'clerk'], ['clerk', 'clerk'], ['oidc', 'oidc'], [' oidc ', 'oidc']])(
    'reads %j as %s',
    (value, mode) => {
      expect(authMode({ AUTH_MODE: value } as NodeJS.ProcessEnv)).toBe(mode);
    },
  );

  it.each(['OIDC', 'odic', 'both', 'clerk,oidc', 'true'])('refuses %j', (value) => {
    expect(() => authMode({ AUTH_MODE: value })).toThrow(
      `AUTH_MODE must be "clerk" or "oidc" (got "${value}")`,
    );
  });
});
