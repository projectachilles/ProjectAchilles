import { VALID_ROLES, type AppRole } from '../../types/roles.js';

// Highest first: a user holding several mapped values gets the first role here.
const RANK: readonly AppRole[] = ['admin', 'operator', 'analyst', 'explorer'];

// Parses "admin=<provider value>,operator=<provider value>,..." into a map
// keyed by the provider's value. Splits each pair on the first "=" only.
export function parseRoleMap(spec: string): ReadonlyMap<string, AppRole> {
  if (spec.trim() === '') throw new Error('The role map is empty');
  const map = new Map<string, AppRole>();
  const seenRoles = new Set<string>();
  for (const raw of spec.split(',')) {
    const pair = raw.trim();
    const eq = pair.indexOf('=');
    const role = (eq === -1 ? pair : pair.slice(0, eq)).trim();
    const value = eq === -1 ? '' : pair.slice(eq + 1).trim();
    if (!(VALID_ROLES as readonly string[]).includes(role)) {
      throw new Error(`"${role}" is not an Achilles role (use admin, operator, analyst or explorer)`);
    }
    if (value === '') throw new Error(`The role ${role} has no provider value`);
    if (seenRoles.has(role)) throw new Error(`The role ${role} is listed twice`);
    if (map.has(value)) throw new Error(`The provider value ${value} is mapped to two roles`);
    seenRoles.add(role);
    map.set(value, role as AppRole);
  }
  return map;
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
