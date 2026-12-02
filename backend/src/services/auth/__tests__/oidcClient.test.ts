import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configFor, startFakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import { setAuthConfigForTests } from '../authConfig.js';
import {
  createOidcClient, getSharedOidcClient, safeReturnTo, setSharedOidcClientForTests, SignInError, TX_LIFETIME_MS,
} from '../oidcClient.js';
import type { OidcClient, SignInFailure, SignInTx } from '../oidcClient.js';

let p: FakeProvider;
let client: OidcClient;
beforeEach(async () => {
  p = await startFakeProvider();
  client = createOidcClient(configFor(p));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await p.close();
});

const signIn = async (c: OidcClient = client) => {
  const { url, tx } = await c.beginSignIn('/tests');
  return { tx, callback: new URL(await p.authorize(url)) };
};
const fails = async (category: SignInFailure, run: () => Promise<unknown>) =>
  expect(run()).rejects.toMatchObject({ category });

// Keeps the client's warnings out of the test output; tests that read them use the spy.
const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

describe('the fake provider (pins the helper, so a later failure is the client\'s)', () => {
  const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');
  const authorizeByHand = async (verifier: string) => {
    const u = new URL(`${p.issuer}/authorize`);
    u.search = new URLSearchParams({
      client_id: p.clientId, redirect_uri: configFor(p).redirectUri, response_type: 'code',
      scope: 'openid', state: 's1', nonce: 'n1', code_challenge: s256(verifier), code_challenge_method: 'S256',
    }).toString();
    const back = new URL(await p.authorize(u.href));
    expect(back.searchParams.get('state')).toBe('s1');
    return back.searchParams.get('code')!;
  };
  const tokenByHand = (body: Record<string, string>, basic?: string) =>
    fetch(`${p.issuer}/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(basic ? { authorization: `Basic ${Buffer.from(basic).toString('base64')}` } : {}),
      },
      body: new URLSearchParams(body),
    });

  it('issues an ID token that verifies against its JWKS, and spends the code', async () => {
    const verifier = randomBytes(32).toString('base64url');
    const code = await authorizeByHand(verifier);
    const form = { grant_type: 'authorization_code', code, redirect_uri: configFor(p).redirectUri, code_verifier: verifier };
    const res = await tokenByHand(form, `${p.clientId}:${p.clientSecret}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { id_token: string; refresh_token: string };
    const { payload, protectedHeader } = await jwtVerify(
      body.id_token, createRemoteJWKSet(new URL(`${p.issuer}/jwks`)), { issuer: p.issuer, audience: p.clientId },
    );
    expect(protectedHeader.alg).toBe('RS256');
    expect(payload).toMatchObject({ sub: 'sub-1', nonce: 'n1' });
    expect(body.refresh_token).toEqual(expect.any(String));
    expect(p.tokenRequests()).toBe(1);

    const again = await tokenByHand(form, `${p.clientId}:${p.clientSecret}`);
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('accepts client_secret_post and refuses a wrong secret or verifier', async () => {
    const verifier = randomBytes(32).toString('base64url');
    const redirect_uri = configFor(p).redirectUri;
    const post = await tokenByHand({
      grant_type: 'authorization_code', code: await authorizeByHand(verifier), redirect_uri,
      code_verifier: verifier, client_id: p.clientId, client_secret: p.clientSecret,
    });
    expect(post.status).toBe(200);

    const wrongSecret = await tokenByHand(
      { grant_type: 'authorization_code', code: await authorizeByHand(verifier), redirect_uri, code_verifier: verifier },
      `${p.clientId}:nope`,
    );
    expect(wrongSecret.status).toBe(401);
    expect(await wrongSecret.json()).toMatchObject({ error: 'invalid_client' });

    const wrongVerifier = await tokenByHand(
      { grant_type: 'authorization_code', code: await authorizeByHand(verifier), redirect_uri, code_verifier: 'x'.repeat(43) },
      `${p.clientId}:${p.clientSecret}`,
    );
    expect(await wrongVerifier.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('refuses an unknown redirect URI without redirecting, and answers 503 when down', async () => {
    const bad = await fetch(`${p.issuer}/authorize?client_id=${p.clientId}&redirect_uri=https://evil.example/cb&response_type=code`, { redirect: 'manual' });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('location')).toBeNull();
    p.down(true);
    expect((await fetch(`${p.issuer}/.well-known/openid-configuration`)).status).toBe(503);
  });
});

describe('createOidcClient', () => {
  it('signs in and returns who the provider says it is', async () => {
    p.setUser({ sub: 'abc', name: 'Ana Reyes', email: 'ana@example.org', oid: 'o1', tid: 't1', roles: ['admin'] });
    const { tx, callback } = await signIn();
    const who = await client.completeSignIn(callback, tx);
    expect(who).toMatchObject({ issuer: p.issuer, subject: 'abc', name: 'Ana Reyes', email: 'ana@example.org', oid: 'o1', tid: 't1' });
    expect(who.claims.roles).toEqual(['admin']);
    expect(who.refreshToken).toEqual(expect.any(String));
  });

  it('falls back to preferred_username for the name, and to empty and null for the rest', async () => {
    p.setUser({ sub: 'abc', preferred_username: 'ana.r' });
    const { tx, callback } = await signIn();
    expect(await client.completeSignIn(callback, tx)).toMatchObject({ name: 'ana.r', email: '', oid: null, tid: null });
    p.setUser({ sub: 'xyz' });
    const again = await signIn();
    expect(await client.completeSignIn(again.callback, again.tx)).toMatchObject({ subject: 'xyz', name: '' });
  });

  it('asks for the configured scopes with PKCE S256, state and nonce', async () => {
    const { url, tx } = await client.beginSignIn('/');
    const q = new URL(url).searchParams;
    expect(q.get('scope')).toBe('openid profile email offline_access');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toBe(createHash('sha256').update(tx.verifier).digest('base64url'));
    expect(q.get('state')).toBe(tx.state);
    expect(q.get('nonce')).toBe(tx.nonce);
    expect(q.get('client_id')).toBe(p.clientId);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('redirect_uri')).toBe(configFor(p).redirectUri);
    expect(url).not.toContain(tx.verifier);
    expect(tx.expiresAt - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(tx.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000);
  });

  it('sets the expiry from the time it is given, and keeps only a safe return path', async () => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    const { tx } = await client.beginSignIn('//evil.example', now);
    expect(TX_LIFETIME_MS).toBe(10 * 60_000);
    expect(tx.expiresAt).toBe(now.getTime() + TX_LIFETIME_MS);
    expect(tx.returnTo).toBe('/');
    expect((await client.beginSignIn('/tests?x=1')).tx.returnTo).toBe('/tests?x=1');
  });

  it('completes with a transaction that went through JSON', async () => {
    const { tx, callback } = await signIn();
    const restored = JSON.parse(JSON.stringify(tx)) as SignInTx;
    expect(restored).toEqual(tx);
    await expect(client.completeSignIn(callback, restored)).resolves.toMatchObject({ subject: 'sub-1' });
  });

  it('refuses a wrong and a missing state', async () => {
    quiet();
    const { tx, callback } = await signIn();
    await fails('sign_in_failed', () => client.completeSignIn(callback, { ...tx, state: 'other' }));
    const again = await signIn();
    again.callback.searchParams.delete('state');
    await fails('sign_in_failed', () => client.completeSignIn(again.callback, again.tx));
    expect(p.tokenRequests()).toBe(0);
  });

  it('refuses a code used twice', async () => {
    quiet();
    const { tx, callback } = await signIn();
    await client.completeSignIn(callback, tx);
    await fails('sign_in_failed', () => client.completeSignIn(callback, tx));
    expect(p.tokenRequests()).toBe(2);
  });

  it.each([
    ['a wrong nonce', { nonce: 'other' }], ['a wrong issuer', { issuer: 'https://evil.example' }],
    ['a wrong audience', { audience: 'someone-else' }], ['an expired token', { expiredBySeconds: 3600 }],
    ['an unsigned token', { alg: 'none' as const }], ['a token signed with the client secret', { alg: 'HS256' as const }],
    ['a token signed with another key', { wrongKey: true }],
  ])('refuses %s', async (_name, fault) => {
    quiet();
    const { url, tx } = await client.beginSignIn('/');
    p.tamper(fault);
    await fails('sign_in_failed', async () => client.completeSignIn(new URL(await p.authorize(url)), tx));
    expect(p.tokenRequests()).toBe(1);
  });

  it.each([[''], ['   ']])('refuses an ID token whose subject is %j', async (sub) => {
    const warn = quiet();
    p.setUser({ sub, roles: ['admin'] });
    const { tx, callback } = await signIn();
    await fails('sign_in_failed', () => client.completeSignIn(callback, tx));
    expect(warn).toHaveBeenCalled();
  });

  it('refuses a wrong PKCE verifier', async () => {
    quiet();
    const { tx, callback } = await signIn();
    await fails('sign_in_failed', () => client.completeSignIn(callback, { ...tx, verifier: 'x'.repeat(43) }));
  });

  it('keeps the provider\'s error text out of the error message', async () => {
    const warn = quiet();
    const { url, tx } = await client.beginSignIn('/');
    p.tamper({ authorizeError: { error: 'access_denied', description: 'PROVIDER-DETAIL-123' } });
    const err = await client.completeSignIn(new URL(await p.authorize(url)), tx).then(
      () => { throw new Error('the sign-in was accepted'); },
      (e: unknown) => e as SignInError,
    );
    expect(err).toBeInstanceOf(SignInError);
    expect(err.category).toBe('sign_in_failed');
    expect(err.message).not.toContain('PROVIDER-DETAIL-123');
    expect(err.message).not.toContain('access_denied');
    // The operator still learns why, from the log.
    expect(warn.mock.calls.flat().join(' ')).toContain('PROVIDER-DETAIL-123');
  });

  it('accepts a provider that issues no refresh token', async () => {
    const { url, tx } = await client.beginSignIn('/');
    p.tamper({ noRefreshToken: true });
    expect((await client.completeSignIn(new URL(await p.authorize(url)), tx)).refreshToken).toBeNull();
  });

  it('never hands back an empty refresh token: the library refuses a token answer that holds one', async () => {
    const warn = quiet();
    const { url, tx } = await client.beginSignIn('/');
    const callback = new URL(await p.authorize(url));
    // The token endpoint's answer with refresh_token set to "" (the client
    // uses the global fetch when no CA is configured).
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await realFetch(input, init);
      const href = input instanceof Request ? input.url : String(input);
      if (!href.endsWith('/token')) return res;
      const body = { ...(await res.json()) as Record<string, unknown>, refresh_token: '' };
      return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
    });
    // openid-client (oauth4webapi) rejects the answer ("refresh_token" must not
    // be empty), so "" never reaches the callback. completeSignIn still maps ""
    // to null, should a later library let it through.
    await fails('sign_in_failed', () => client.completeSignIn(callback, tx));
    expect(globalThis.fetch).toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).toMatch(/refresh_token\W* property must not be empty/);
  });

  it('says the provider is unreachable, and recovers without a new client', async () => {
    quiet();
    p.down(true);
    await fails('provider_unreachable', () => client.beginSignIn('/'));
    p.down(false);
    await expect(client.beginSignIn('/')).resolves.toMatchObject({ url: expect.stringContaining(p.issuer) });
  });

  it('says the provider is unreachable when nothing listens', async () => {
    quiet();
    await p.close();
    await fails('provider_unreachable', () => client.beginSignIn('/'));
  });

  it('says the provider is unreachable when the token endpoint answers 503', async () => {
    quiet();
    const { tx, callback } = await signIn();
    p.down(true);
    await fails('provider_unreachable', () => client.completeSignIn(callback, tx));
  });

  it('creating the client does not contact the provider', async () => {
    await p.close();
    expect(() => createOidcClient(configFor(p))).not.toThrow();
  });

  it('shares one discovery in flight and keeps it for an hour', async () => {
    const fresh = createOidcClient(configFor(p));
    expect(p.discoveryRequests()).toBe(0);
    await Promise.all([fresh.beginSignIn('/'), fresh.beginSignIn('/'), fresh.beginSignIn('/')]);
    expect(p.discoveryRequests()).toBe(1);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 59 * 60_000 });
    await fresh.beginSignIn('/');
    expect(p.discoveryRequests()).toBe(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await fresh.beginSignIn('/');
    expect(p.discoveryRequests()).toBe(2);
  });

  it.each([
    ['a different issuer', () => 'https://evil.example'],
    ['the issuer with a trailing slash', (iss: string) => `${iss}/`],
  ])('refuses a discovery document that names %s', async (_name, make) => {
    quiet();
    p.tamper({ discoveryIssuer: make(p.issuer) });
    await fails('sign_in_failed', () => createOidcClient(configFor(p)).beginSignIn('/'));
  });

  it('refuses a plain-http endpoint on another host, without contacting it', async () => {
    quiet();
    p.tamper({ discoveryTokenEndpoint: 'http://token.example/token' });
    await fails('sign_in_failed', () => createOidcClient(configFor(p)).beginSignIn('/'));
  });

  it('logs no token, code, secret, state, nonce or verifier', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await signIn();
    await fails('sign_in_failed', () => client.completeSignIn(failed.callback, { ...failed.tx, verifier: 'y'.repeat(43) }));
    const ok = await signIn();
    await client.completeSignIn(ok.callback, ok.tx);
    const idToken = p.lastIdToken();
    expect(idToken).toEqual(expect.any(String));

    const out = [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
    expect(warn).toHaveBeenCalled();
    for (const { tx, callback } of [failed, ok]) {
      for (const secret of [tx.verifier, tx.state, tx.nonce, callback.searchParams.get('code')!]) {
        expect(out).not.toContain(secret);
      }
    }
    expect(out).not.toContain('y'.repeat(43));
    expect(out).not.toContain(p.clientSecret);
    expect(out).not.toContain(idToken!);
  });

  it('offers the provider\'s sign-out page', async () => {
    const u = new URL((await client.endSessionUrl())!);
    expect(`${u.origin}${u.pathname}`).toBe(`${p.issuer}/end_session`);
    expect(u.searchParams.get('client_id')).toBe(p.clientId);
    expect(u.searchParams.get('post_logout_redirect_uri')).toBe(`${configFor(p).publicUrl}/signed-out`);
    expect(u.searchParams.has('id_token_hint')).toBe(false);
  });

  it('offers no sign-out page when the provider has none or cannot be reached', async () => {
    quiet();
    const none = await startFakeProvider({ endSession: false });
    try {
      expect(await createOidcClient(configFor(none)).endSessionUrl()).toBeNull();
    } finally {
      await none.close();
    }
    p.down(true);
    expect(await client.endSessionUrl()).toBeNull();
  });
});

describe('getSharedOidcClient', () => {
  afterEach(() => {
    setSharedOidcClientForTests(null);
    setAuthConfigForTests(null);
  });

  it('builds one client from the process\'s settings and returns it every time', async () => {
    setAuthConfigForTests(configFor(p));
    setSharedOidcClientForTests(null);
    const shared = getSharedOidcClient();
    expect(getSharedOidcClient()).toBe(shared);
    // It is the provider's client: it signs in there.
    const { tx, callback } = await signIn(shared);
    const who = await shared.completeSignIn(callback, tx);
    expect(who.issuer).toBe(p.issuer);
  });

  it('serves a sign-in and a refresh with one discovery', async () => {
    setAuthConfigForTests(configFor(p));
    setSharedOidcClientForTests(null);
    const { tx, callback } = await signIn(getSharedOidcClient());
    const who = await getSharedOidcClient().completeSignIn(callback, tx);
    expect(await getSharedOidcClient().refresh(who.refreshToken!, who.subject)).toMatchObject({ kind: 'ok' });
    expect(p.discoveryRequests()).toBe(1);
  });

  it('throws outside OIDC mode, and builds nothing', () => {
    setAuthConfigForTests({ mode: 'clerk' });
    setSharedOidcClientForTests(null);
    expect(() => getSharedOidcClient()).toThrow(Error);
    setAuthConfigForTests(configFor(p));
    // The failed call kept nothing: in OIDC mode it now builds a client.
    expect(getSharedOidcClient()).toEqual(expect.objectContaining({ refresh: expect.any(Function) }));
  });

  it('can be replaced and cleared for tests', () => {
    setAuthConfigForTests(configFor(p));
    const replacement = createOidcClient(configFor(p));
    setSharedOidcClientForTests(replacement);
    expect(getSharedOidcClient()).toBe(replacement);
    setSharedOidcClientForTests(null);
    expect(getSharedOidcClient()).not.toBe(replacement);
  });
});

describe('safeReturnTo', () => {
  it.each([
    ['/tests?x=1#y', '/tests?x=1#y'], ['/', '/'], [undefined, '/'], ['', '/'], ['tests', '/'],
    ['//evil.example', '/'], ['/\\evil.example', '/'], ['https://evil.example/', '/'],
    ['/a\nb', '/'], ['/api/auth/oidc/login', '/'], [['/a', '/b'], '/'], ['/' + 'a'.repeat(3000), '/'],
    ['/API/x', '/'], ['/Api', '/'], ['/aPi/auth/oidc/login', '/'], ['/apix', '/apix'],
  ])('safeReturnTo(%j) is %j', (input, out) => expect(safeReturnTo(input)).toBe(out));

  it('caps the value at 512 bytes as it is stored: UTF-8 of its JSON text, less the quotes', () => {
    const at = '/' + 'a'.repeat(511);
    expect(safeReturnTo(at)).toBe(at);
    expect(safeReturnTo(at + 'a')).toBe('/');
    // 301 characters, 601 bytes.
    const wide = '/' + 'é'.repeat(300);
    expect(wide.length).toBeLessThan(512);
    expect(safeReturnTo(wide)).toBe('/');
    // 255 two-byte characters plus the slash: 511 bytes.
    const fits = '/' + 'é'.repeat(255);
    expect(safeReturnTo(fits)).toBe(fits);
    // A quote is stored as two characters (\"): 305 characters, 605 bytes stored.
    const quotes = '/x?q=' + '"'.repeat(300);
    expect(quotes.length).toBeLessThan(512);
    expect(safeReturnTo(quotes)).toBe('/');
    // 253 quotes after "/x?q=": 5 + 506 = 511 bytes stored, kept; one more is 513.
    const fewer = '/x?q=' + '"'.repeat(253);
    expect(safeReturnTo(fewer)).toBe(fewer);
    expect(safeReturnTo(fewer + '"')).toBe('/');
  });
});
