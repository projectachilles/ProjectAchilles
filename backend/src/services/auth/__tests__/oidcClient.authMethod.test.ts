import { afterEach, describe, expect, it, vi } from 'vitest';
import { configFor, startFakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider, FakeProviderOptions } from '../../../__tests__/helpers/fakeOidcProvider.js';
import { createOidcClient, resetRefreshLogForTests } from '../oidcClient.js';
import type { OidcClient } from '../oidcClient.js';

let p: FakeProvider;
afterEach(async () => {
  vi.restoreAllMocks();
  await p.close();
});

const SPECIAL = 's3cr+t/with space&=';

async function setup(method: 'basic' | 'post' | undefined, options: FakeProviderOptions = {}): Promise<OidcClient> {
  resetRefreshLogForTests();
  p = await startFakeProvider(options);
  const base = configFor(p);
  return createOidcClient(method ? { ...base, tokenAuthMethod: method } : base);
}

async function signIn(c: OidcClient) {
  p.setUser({ sub: 'sub-1', roles: ['viewer'] });
  const { url, tx } = await c.beginSignIn('/');
  return c.completeSignIn(new URL(await p.authorize(url)), tx);
}

describe.each(['basic', 'post'] as const)('with OIDC_TOKEN_AUTH_METHOD=%s', (method) => {
  it('sends the secret that way on the code exchange and on a refresh', async () => {
    const c = await setup(method, { clientSecret: SPECIAL });
    const who = await signIn(c);
    const out = await c.refresh(who.refreshToken!, 'sub-1');
    expect(out.kind).toBe('ok');
    expect(p.tokenAuthMethods()).toEqual([method, method]);
  });

  it('never puts the secret in an address', async () => {
    const c = await setup(method, { clientSecret: SPECIAL });
    const who = await signIn(c);
    await c.refresh(who.refreshToken!, 'sub-1');
    const raw = p.requestUrls().join('\n');
    for (const form of [SPECIAL, encodeURIComponent(SPECIAL), new URLSearchParams({ s: SPECIAL }).toString().slice(2)]) {
      expect(raw).not.toContain(form);
    }
  });
});

it('defaults to the header when the configuration names no method', async () => {
  const c = await setup(undefined);
  await signIn(c);
  expect(p.tokenAuthMethods()).toEqual(['basic']);
});

describe('a provider that accepts one method only', () => {
  it('lets the sign-in through with post configured against a post-only provider', async () => {
    const c = await setup('post', { tokenAuthMethods: ['post'] });
    await expect(signIn(c)).resolves.toMatchObject({ refreshToken: expect.any(String) });
  });

  it('refuses the exchange with basic configured against a post-only provider, and logs no secret', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await setup('basic', { tokenAuthMethods: ['post'], clientSecret: SPECIAL });
    let thrown: unknown;
    try { await signIn(c); } catch (e) { thrown = e; }
    expect(thrown).toBeDefined();
    const text = [String((thrown as Error).message), ...warn.mock.calls.flat().map(String), ...error.mock.calls.flat().map(String)].join('\n');
    expect(text).not.toContain(SPECIAL);
    expect(text).not.toContain(Buffer.from(`${p.clientId}:${SPECIAL}`).toString('base64'));
  });

  it('refuses the exchange with post configured against a basic-only provider', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = await setup('post', { tokenAuthMethods: ['basic'] });
    await expect(signIn(c)).rejects.toBeDefined();
  });
});
