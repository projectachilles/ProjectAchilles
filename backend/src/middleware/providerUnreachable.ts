// OIDC mode: what a browser gets when its session could not be confirmed with
// the identity provider past the grace period. A 503, never a 401: a 401 tells
// the console "you are signed out" and sends it into a sign-in that fails at
// the same unreachable provider.

import type { Response } from 'express';

export const PROVIDER_UNREACHABLE = {
  success: false,
  error: 'The identity provider cannot be reached to confirm your sign-in. Try again shortly.',
  code: 'provider_unreachable',
} as const;

/** The session middleware set the flag: the request carried a session that could not be checked. */
export function isAuthUnavailable(res: Response): boolean {
  return res.locals.authUnavailable === true;
}
