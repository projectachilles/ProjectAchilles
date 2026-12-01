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
