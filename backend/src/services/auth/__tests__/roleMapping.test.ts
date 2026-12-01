import { describe, it, expect } from 'vitest';
import { parseRoleMap, roleFromClaims, describeRoleMap } from '../roleMapping.js';

const map = parseRoleMap('admin=Achilles.Admin,operator=Achilles.Operator,analyst=analyst,explorer=explorer');

describe('parseRoleMap', () => {
  it('maps provider values to roles', () => expect(map.get('Achilles.Admin')).toBe('admin'));
  it.each([
    ['admin=A,boss=B', 'boss'],
    ['admin=A,operator=A', 'A'],
    ['admin', 'admin'],
    ['admin=', 'admin'],
    ['', 'empty'],
  ])('refuses %j', (spec, word) => expect(() => parseRoleMap(spec)).toThrow(word));
  it('splits on the first = only', () => expect(parseRoleMap('admin=a=b').get('a=b')).toBe('admin'));
  it('maps several provider values to one role', () => {
    const m = parseRoleMap('admin=A,admin=B');
    expect(m.get('A')).toBe('admin');
    expect(m.get('B')).toBe('admin');
    expect(m.size).toBe(2);
  });
  it('still refuses one provider value for two roles', () =>
    expect(() => parseRoleMap('admin=A,operator=A')).toThrow('mapped to two roles'));
  it('accepts an identical entry repeated', () =>
    expect([...parseRoleMap('admin=A,admin=A')]).toEqual([['A', 'admin']]));
});

describe('describeRoleMap', () => {
  it('lists each role in rank order with its provider values', () =>
    expect(describeRoleMap(parseRoleMap('operator=Achilles.Operator,admin=Achilles.Admin,admin=Sec-Leads,analyst=analyst,explorer=explorer')))
      .toBe('admin = Achilles.Admin, Sec-Leads; operator = Achilles.Operator; analyst = analyst; explorer = explorer'));
  it('shows (none) for a role with no provider value', () =>
    expect(describeRoleMap(parseRoleMap('admin=A')))
      .toBe('admin = A; operator = (none); analyst = (none); explorer = (none)'));
});

describe('roleFromClaims', () => {
  const r = (claims: Record<string, unknown>, claim = 'roles') => roleFromClaims(claims, claim, map);
  it('takes the highest of several', () => expect(r({ roles: ['analyst', 'Achilles.Admin', 'x'] })).toBe('admin'));
  it('accepts one string', () => expect(r({ roles: 'Achilles.Operator' })).toBe('operator'));
  it('is null with no claim, no mapped value, or a non-string', () => {
    expect(r({})).toBeNull();
    expect(r({ roles: ['Everyone'] })).toBeNull();
    expect(r({ roles: [1, null, { v: 'Achilles.Admin' }] })).toBeNull();
    expect(r({ roles: 'achilles.admin' })).toBeNull();
    expect(r({ roles: 'Achilles.Admin Achilles.Operator' })).toBeNull();
  });
  it('reads a nested claim by dot path', () =>
    expect(r({ realm_access: { roles: ['Achilles.Admin'] } }, 'realm_access.roles')).toBe('admin'));
  it('prefers a claim whose own name contains dots', () =>
    expect(r({ 'https://example.org/roles': ['analyst'], https: 1 }, 'https://example.org/roles')).toBe('analyst'));
  it('never walks inherited properties', () => expect(r({}, '__proto__.constructor')).toBeNull());
});
