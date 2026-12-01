import { VALID_ROLES, type AppRole } from '../../types/roles.js';

// Highest first: a user holding several mapped values gets the first role here.
const RANK: readonly AppRole[] = ['admin', 'operator', 'analyst', 'explorer'];

// Parses "admin=<provider value>,operator=<provider value>,..." into a map
// keyed by the provider's value. Splits each pair on the first "=" only.
// A role may be listed with several provider values; one provider value may
// name only one role (an identical entry repeated is harmless).
export function parseRoleMap(spec: string): ReadonlyMap<string, AppRole> {
  if (spec.trim() === '') throw new Error('The role map is empty');
  const map = new Map<string, AppRole>();
  for (const raw of spec.split(',')) {
    const pair = raw.trim();
    const eq = pair.indexOf('=');
    const role = (eq === -1 ? pair : pair.slice(0, eq)).trim();
    const value = eq === -1 ? '' : pair.slice(eq + 1).trim();
    if (!(VALID_ROLES as readonly string[]).includes(role)) {
      throw new Error(`"${role}" is not an Achilles role (use admin, operator, analyst or explorer)`);
    }
    if (value === '') throw new Error(`The role ${role} has no provider value`);
    const existing = map.get(value);
    if (existing !== undefined && existing !== role) {
      throw new Error(`The provider value ${value} is mapped to two roles`);
    }
    map.set(value, role as AppRole);
  }
  return map;
}

// The effective map for the start-up log, role by role in rank order:
// "admin = A, B; operator = C; analyst = (none); explorer = explorer".
export function describeRoleMap(map: ReadonlyMap<string, AppRole>): string {
  return RANK.map((role) => {
    const values = [...map].filter(([, r]) => r === role).map(([v]) => v);
    return `${role} = ${values.length > 0 ? values.join(', ') : '(none)'}`;
  }).join('; ');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// The claim's own name first (it may contain dots, such as a URL), then a dot
// path over own properties only, because Keycloak nests its roles.
function readClaim(claims: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(claims, name)) return claims[name];
  if (!name.includes('.')) return undefined;
  let cur: unknown = claims;
  for (const segment of name.split('.')) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, segment)) return undefined;
    cur = cur[segment];
  }
  return cur;
}

// The highest Achilles role among the claim's values, or null when none maps.
// A string claim is one value; matching is case-sensitive.
export function roleFromClaims(
  claims: Record<string, unknown>,
  roleClaim: string,
  roleMap: ReadonlyMap<string, AppRole>,
): AppRole | null {
  const raw = readClaim(claims, roleClaim);
  const values = Array.isArray(raw) ? raw : [raw];
  const found = new Set<AppRole>();
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const role = roleMap.get(v);
    if (role) found.add(role);
  }
  return RANK.find((r) => found.has(r)) ?? null;
}
