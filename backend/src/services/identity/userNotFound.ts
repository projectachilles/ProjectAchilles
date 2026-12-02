// Its own module, not part of directory.ts: localDirectory.ts needs the class
// as a value, and a value import back into directory.ts would leave both
// modules waiting for each other. directory.ts re-exports it.

/** Thrown by `SessionAdmin.signOutEverywhere` for an id with no user. */
export class UserNotFoundError extends Error {
  constructor() {
    super('User not found');
    this.name = 'UserNotFoundError';
  }
}
