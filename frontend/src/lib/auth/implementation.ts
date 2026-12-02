import type { AuthImplementation } from './types';

// The sign-in mode the app runs in. It is set once, before the app's first
// render, and never changes after that.
let current: AuthImplementation | null = null;

export function setAuthImplementation(impl: AuthImplementation | null): void {
  current = impl;
}

export function hasAuthImplementation(): boolean {
  return current !== null;
}

export function authImplementation(): AuthImplementation {
  if (!current) throw new Error('The sign-in mode is not loaded yet');
  return current;
}

/**
 * Tells the sign-in mode that the backend answered 401. That proves nothing
 * about the session by itself (a route may forward another service's 401), so
 * the mode only checks its session again. Does nothing before a mode is
 * loaded, or when the mode has no such method.
 */
export function notifyUnauthorized(): void {
  current?.onUnauthorized?.();
}

/**
 * Tells the sign-in mode that the backend refused a permission (a 403 with no
 * code). The role the console shows may be out of date, so the mode may check
 * its session again. Does nothing before a mode is loaded, or when the mode
 * has no such method, and never throws into the caller.
 */
export function notifyForbidden(): void {
  try {
    current?.onForbidden?.();
  } catch {
    // The caller must still get the 403, whatever the mode did with it.
  }
}

/**
 * Tells the sign-in mode that the person clicked to sign in, just before a
 * move to /sign-in. Does nothing before a mode is loaded, or when the mode has
 * no such method.
 */
export function noteSignInClick(): void {
  current?.noteSignInClick?.();
}

/**
 * Asks the sign-in mode for a fresh CSRF token after the backend refused one.
 * Resolves true when the refused request is worth sending again; false before
 * a mode is loaded, or when the mode has no such method. Async so that a
 * method that throws before returning a promise rejects instead.
 */
export async function refreshCsrf(): Promise<boolean> {
  return (await current?.refreshCsrf?.()) ?? false;
}
