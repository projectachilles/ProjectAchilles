import { describe, it, expect } from 'vitest';
import { parseAppRole } from '../roles.js';

describe('parseAppRole', () => {
  it('returns the value when it is one of the four roles', () => {
    expect(['admin', 'operator', 'analyst', 'explorer'].map(parseAppRole)).toEqual(['admin', 'operator', 'analyst', 'explorer']);
  });
  it('returns undefined for anything else', () => {
    expect([undefined, null, '', 'owner', 'Admin', 1, {}].map(parseAppRole)).toEqual(Array(7).fill(undefined));
  });
});
