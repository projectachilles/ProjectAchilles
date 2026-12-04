import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { VERSION, USER_AGENT, resolveVersion } from '../config/constants.js';

const packageVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version as string;

describe('CLI version', () => {
  it('uses the version stamped at compile time', () => {
    expect(resolveVersion('2.13.0', packageVersion)).toBe('2.13.0');
    expect(resolveVersion('2.13.0-rc.1', packageVersion)).toBe('2.13.0-rc.1');
    expect(resolveVersion('v2.13.0', packageVersion)).toBe('2.13.0');
  });

  it('falls back to the package version when nothing usable was stamped', () => {
    for (const stamped of [undefined, '', 'v', 'main', '2.13', 42]) {
      expect(resolveVersion(stamped, packageVersion)).toBe(packageVersion);
    }
  });

  it('is the package version when run from source (no stamp)', () => {
    expect(VERSION).toBe(packageVersion);
    expect(USER_AGENT).toBe(`achilles-cli/${packageVersion}`);
  });
});
