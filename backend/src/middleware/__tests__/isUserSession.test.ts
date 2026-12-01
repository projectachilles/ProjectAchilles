import { describe, it, expect } from 'vitest';
import { isUserSession } from '../clerkAuthHelpers.js';
import type { AuthLike } from '../../types/auth.js';

describe('isUserSession', () => {
  it.each([
    [{ tokenType: 'session_token', userId: 'user_1' }, true],     // Clerk browser session, as today
    [{ userId: 'user_1' }, false],                                 // CLI token shape
    [{ userId: 'apikey:1', apiKeyPermissions: new Set() }, false], // API key shape
    [{ tokenType: 'api_key', userId: 'user_1' }, false],
    [{ userId: 'ou_1', session: true }, true],                     // OIDC cookie session
    [{ userId: 'ou_1', session: 'true' }, false],
    [{ userId: 'ou_1', session: 1 }, false],
    [{}, false],
  ])('isUserSession(%j) is %s', (auth, expected) => expect(isUserSession(auth as AuthLike)).toBe(expected));
});
