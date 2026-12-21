/**
 * Role-Based Access Control (RBAC) definitions.
 *
 * Roles are stored in Clerk publicMetadata and embedded in JWTs via session claims.
 * If a user has no role assigned, they default to the `explorer` permission set
 * (read-only — see getPermissionsForRole).
 */

export type AppRole = 'admin' | 'operator' | 'analyst' | 'explorer';

/** Atomic permission strings using module:resource:action format. */
export type Permission =
  // Tests module
  | 'tests:library:read'
  | 'tests:builds:read'
  | 'tests:builds:create'
  | 'tests:builds:delete'
  | 'tests:sync:execute'
  // Analytics module
  | 'analytics:dashboards:read'
  | 'analytics:settings:read'
  | 'analytics:settings:write'
  | 'analytics:index:create'
  | 'analytics:executions:archive'
  | 'analytics:risk:read'
  | 'analytics:risk:write'
  | 'analytics:proposals:read'
  | 'analytics:proposals:write'
  | 'analytics:proposals:confirm'
  | 'analytics:verdicts:override'
  // Endpoints module
  | 'endpoints:agents:read'
  | 'endpoints:agents:write'
  | 'endpoints:agents:delete'
  | 'endpoints:tokens:create'
  | 'endpoints:tokens:delete'
  | 'endpoints:tasks:read'
  | 'endpoints:tasks:create'
  | 'endpoints:tasks:cancel'
  | 'endpoints:tasks:delete'
  | 'endpoints:tasks:notes'
  | 'endpoints:tasks:command'
  | 'endpoints:schedules:read'
  | 'endpoints:schedules:create'
  | 'endpoints:schedules:write'
  | 'endpoints:schedules:delete'
  | 'endpoints:versions:read'
  | 'endpoints:versions:create'
  | 'endpoints:versions:delete'
  // Settings module
  | 'settings:platform:read'
  | 'settings:platform:write'
  | 'settings:certificates:read'
  | 'settings:certificates:create'
  | 'settings:certificates:delete'
  | 'settings:users:manage'
  // Integrations module
  | 'integrations:read'
  | 'integrations:write';

/** Full permission set — every Permission value. */
const ALL_PERMISSIONS: readonly Permission[] = [
  'tests:library:read',
  'tests:builds:read',
  'tests:builds:create',
  'tests:builds:delete',
  'tests:sync:execute',
  'analytics:dashboards:read',
  'analytics:settings:read',
  'analytics:settings:write',
  'analytics:index:create',
  'analytics:executions:archive',
  'analytics:risk:read',
  'analytics:risk:write',
  'analytics:proposals:read',
  'analytics:proposals:write',
  'analytics:proposals:confirm',
  'analytics:verdicts:override',
  'endpoints:agents:read',
  'endpoints:agents:write',
  'endpoints:agents:delete',
  'endpoints:tokens:create',
  'endpoints:tokens:delete',
  'endpoints:tasks:read',
  'endpoints:tasks:create',
  'endpoints:tasks:cancel',
  'endpoints:tasks:delete',
  'endpoints:tasks:notes',
  'endpoints:tasks:command',
  'endpoints:schedules:read',
  'endpoints:schedules:create',
  'endpoints:schedules:write',
  'endpoints:schedules:delete',
  'endpoints:versions:read',
  'endpoints:versions:create',
  'endpoints:versions:delete',
  'settings:platform:read',
  'settings:platform:write',
  'settings:certificates:read',
  'settings:certificates:create',
  'settings:certificates:delete',
  'settings:users:manage',
  'integrations:read',
  'integrations:write',
] as const;

/**
 * Read-only permission set used by `read`-scope API keys.
 *
 * Defined derivationally — every Permission whose action segment is `:read`.
 * Any future Permission ending in `:read` is automatically included; any
 * write / execute / delete is automatically excluded. The naming convention
 * is the security boundary.
 */
export const READ_ONLY_PERMISSIONS: readonly Permission[] =
  ALL_PERMISSIONS.filter((p) => p.endsWith(':read'));

/**
 * Maps each role to its granted permissions.
 * Permissions are additive — higher roles include all lower-role permissions.
 */
export const ROLE_PERMISSIONS: Record<AppRole, readonly Permission[]> = {
  admin: ALL_PERMISSIONS,

  operator: [
    // Tests — full read, build, sync (no delete)
    'tests:library:read',
    'tests:builds:read',
    'tests:builds:create',
    'tests:sync:execute',
    // Analytics — full read + settings read + risk acceptance (no settings write, no index create)
    'analytics:dashboards:read',
    'analytics:settings:read',
    'analytics:risk:read',
    'analytics:risk:write',
    // Run readings — read what a reading proposes and record a judgment of it (the write routes take a signed-in session only)
    'analytics:proposals:read',
    'analytics:proposals:write',
    // Confirming a proposal changes what a run reads as; only while the release allows it, and from a signed-in session only
    'analytics:proposals:confirm',
    // Changing a run's verdict by hand: only on an install that switches it on, and from a signed-in session only
    'analytics:verdicts:override',
    // Endpoints — full read/write/create, cancel tasks (no deletes, no command tasks)
    'endpoints:agents:read',
    'endpoints:agents:write',
    'endpoints:tokens:create',
    'endpoints:tasks:read',
    'endpoints:tasks:create',
    'endpoints:tasks:cancel',
    'endpoints:tasks:notes',
    'endpoints:schedules:read',
    'endpoints:schedules:create',
    'endpoints:schedules:write',
    'endpoints:versions:read',
    'endpoints:versions:create',
    // Settings — read certs and platform, create certs (no delete, no users, no write platform)
    'settings:platform:read',
    'settings:certificates:read',
    'settings:certificates:create',
    // Integrations — read only (admins manage credentials)
    'integrations:read',
  ],

  analyst: [
    // Tests — read-only
    'tests:library:read',
    // Analytics — full read + risk acceptance read
    'analytics:dashboards:read',
    'analytics:settings:read',
    'analytics:risk:read',
    // Endpoints — tasks read-only + notes
    'endpoints:tasks:read',
    'endpoints:tasks:notes',
    // Settings — read-only integrations (see ES connection status)
    'settings:platform:read',
  ],

  explorer: [
    // Tests — read-only
    'tests:library:read',
    // Analytics — full read
    'analytics:dashboards:read',
    'analytics:settings:read',
    // Settings — read-only integrations (see ES connection status)
    'settings:platform:read',
  ],
} as const;

/** Returns the permission set for a role. If role is undefined, defaults to explorer (read-only). */
export function getPermissionsForRole(role: AppRole | undefined): ReadonlySet<Permission> {
  if (!role) return new Set(ROLE_PERMISSIONS.explorer);
  return new Set(ROLE_PERMISSIONS[role]);
}

/** Checks whether a role (or undefined = explorer) has ALL of the given permissions. */
export function hasPermissions(role: AppRole | undefined, ...permissions: Permission[]): boolean {
  const granted = getPermissionsForRole(role);
  return permissions.every(p => granted.has(p));
}

export const VALID_ROLES: readonly AppRole[] = ['admin', 'operator', 'analyst', 'explorer'] as const;

/** The value when it is one of the four roles, else undefined. */
export function parseAppRole(value: unknown): AppRole | undefined {
  return VALID_ROLES.find((role) => role === value);
}
