import { afterEach, describe, expect, it } from 'vitest';
import { startFakeProvider } from '../fakeOidcProvider.js';
import type { FakeProvider, FakeProviderOptions } from '../fakeOidcProvider.js';

let p: FakeProvider;
afterEach(async () => {
  await p.close();
});

const SECRET = 's3cr+t/with space&=';
const formEncoded = (s: string) => new URLSearchParams({ x: s }).toString().slice(2);

function post(body: Record<string, string>, authorization?: string): Promise<Response> {
  return fetch(`${p.issuer}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(authorization ? { authorization } : {}) },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: 'nope', ...body }),
  });
}
const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${formEncoded(id)}:${formEncoded(secret)}`).toString('base64')}`;

const start = async (o: FakeProviderOptions = {}) => {
  p = await startFakeProvider(o);
};

describe('the fake provider checks how the client authenticates', () => {
  it('records the method of each token request, in order, the refused ones too', async () => {
    await start({ clientSecret: SECRET });
    await post({}, basic(p.clientId, SECRET));
    await post({ client_id: p.clientId, client_secret: SECRET });
    await post({ client_id: p.clientId, client_secret: 'wrong' });
    expect(p.tokenAuthMethods()).toEqual(['basic', 'post', 'post']);
  });

  it('accepts a right secret with special characters either way (a wrong code is then the only refusal)', async () => {
    await start({ clientSecret: SECRET });
    for (const res of [await post({}, basic(p.clientId, SECRET)), await post({ client_id: p.clientId, client_secret: SECRET })]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_grant' });
    }
  });

  it('answers invalid_client (401) to a wrong, missing or doubly sent secret', async () => {
    await start({ clientSecret: SECRET });
    const refused = [
      await post({}, basic(p.clientId, 'wrong')),
      await post({ client_id: p.clientId, client_secret: 'wrong' }),
      await post({ client_id: p.clientId }),
      await post({}),
      await post({ client_id: p.clientId, client_secret: SECRET }, basic(p.clientId, SECRET)),
    ];
    for (const res of refused) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_client' });
    }
  });

  it('advertises both methods by default, and only the ones it is given', async () => {
    await start();
    const doc = async () =>
      ((await (await fetch(`${p.issuer}/.well-known/openid-configuration`)).json()) as { token_endpoint_auth_methods_supported: string[] });
    expect((await doc()).token_endpoint_auth_methods_supported).toEqual(['client_secret_basic', 'client_secret_post']);
    await p.close();
    await start({ tokenAuthMethods: ['post'] });
    expect((await doc()).token_endpoint_auth_methods_supported).toEqual(['client_secret_post']);
  });

  it('refuses the method it does not accept, even with the right secret', async () => {
    await start({ tokenAuthMethods: ['post'] });
    expect((await post({}, basic(p.clientId, p.clientSecret))).status).toBe(401);
    expect((await post({ client_id: p.clientId, client_secret: p.clientSecret })).status).toBe(400);
    await p.close();
    await start({ tokenAuthMethods: ['basic'] });
    expect((await post({ client_id: p.clientId, client_secret: p.clientSecret })).status).toBe(401);
    expect((await post({}, basic(p.clientId, p.clientSecret))).status).toBe(400);
  });

  it('keeps the address of every request, so a test can look for a secret in one', async () => {
    await start();
    await fetch(`${p.issuer}/.well-known/openid-configuration`);
    await post({});
    expect(p.requestUrls()).toEqual(['/.well-known/openid-configuration', '/token']);
  });
});
