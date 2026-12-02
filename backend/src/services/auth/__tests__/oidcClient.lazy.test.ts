import { expect, it, vi } from 'vitest';
import { loadAuthConfig } from '../authConfig.js';
import type { OidcConfig } from '../authConfig.js';

// Any load of the library fails, so a test passes only if nothing loads it.
vi.mock('openid-client', () => {
  throw new Error('loaded');
});

const { createOidcClient } = await import('../oidcClient.js');

const config = loadAuthConfig({
  AUTH_MODE: 'oidc',
  OIDC_ISSUER: 'https://idp.example.org',
  OIDC_CLIENT_ID: 'client',
  OIDC_CLIENT_SECRET: 'secret',
  CORS_ORIGIN: 'http://localhost:5173',
  ENCRYPTION_SECRET: 'a'.repeat(32),
}) as OidcConfig;

it('creating the client neither loads the library nor contacts the provider', () => {
  expect(() => createOidcClient(config)).not.toThrow();
});

it('loads the library on first use, and a failure to load is a failed sign-in', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(createOidcClient(config).beginSignIn('/')).rejects.toMatchObject({ category: 'sign_in_failed' });
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

it('a refresh whose library fails to load is unavailable, never a throw', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(createOidcClient(config).refresh('rt', 'sub')).resolves.toEqual({ kind: 'unavailable', why: 'other' });
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});
