import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compactVerify, decodeJwt, importJWK } from 'jose';
import type { JWK } from 'jose';
import { configFor, startFakeProvider } from '../fakeOidcProvider.js';
import type { FakeProvider, FakeProviderOptions } from '../fakeOidcProvider.js';

let p: FakeProvider;

function basic(): string {
  return `Basic ${Buffer.from(`${p.clientId}:${p.clientSecret}`).toString('base64')}`;
}

async function tokenPost(form: Record<string, string>, auth: string | null = basic()): Promise<Response> {
  return fetch(`${p.issuer}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(auth ? { authorization: auth } : {}) },
    body: new URLSearchParams(form),
  });
}

const refresh = (token: string, auth: string | null = basic()) =>
  tokenPost({ grant_type: 'refresh_token', refresh_token: token }, auth);

// The code flow, by hand, up to the first token response.
async function signIn(): Promise<{ refreshToken: string }> {
  const verifier = randomBytes(32).toString('base64url');
  const redirectUri = configFor(p).redirectUri;
  const u = new URL(`${p.issuer}/authorize`);
  u.search = new URLSearchParams({
    client_id: p.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid offline_access',
    state: 's1', nonce: 'n1', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  const code = new URL(await p.authorize(u.href)).searchParams.get('code') ?? '';
  const res = await tokenPost({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
  const body = (await res.json()) as { refresh_token: string };
  return { refreshToken: body.refresh_token };
}

async function start(options: FakeProviderOptions = {}): Promise<void> {
  p = await startFakeProvider(options);
}

describe('fake provider: refresh grant', () => {
  beforeEach(async () => {
    await start();
  });
  afterEach(async () => {
    await p.close();
  });

  it('answers a refresh with a new token and an ID token for the same subject, without nonce', async () => {
    p.setUser({ sub: 'u1', email: 'a@example.test', roles: ['viewer'] });
    const { refreshToken } = await signIn();
    p.setUser({ sub: 'u1', email: 'a@example.test', roles: ['admin'] });
    const res = await refresh(refreshToken);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, string | number>;
    expect(body.token_type).toBe('Bearer');
    expect(typeof body.access_token).toBe('string');
    expect(typeof body.expires_in).toBe('number');
    expect(typeof body.refresh_token).toBe('string');
    expect(body.refresh_token).not.toBe(refreshToken);
    const claims = decodeJwt(body.id_token as string);
    expect(claims.sub).toBe('u1');
    expect(claims.iss).toBe(p.issuer);
    expect(claims.aud).toBe(p.clientId);
    expect(claims.roles).toEqual(['admin']);
    expect(claims.nonce).toBeUndefined();
    expect(p.refreshRequests()).toBe(1);
  });

  it('keeps the subject the token was issued for when setUser changed the sub', async () => {
    p.setUser({ sub: 'u1' });
    const { refreshToken } = await signIn();
    p.setUser({ sub: 'u2', name: 'Other' });
    const body = (await (await refresh(refreshToken)).json()) as { id_token: string };
    const claims = decodeJwt(body.id_token);
    expect(claims.sub).toBe('u1');
    expect(claims.name).toBe('Other');
  });

  it('rejects a wrong or missing client with invalid_client', async () => {
    const { refreshToken } = await signIn();
    expect((await refresh(refreshToken, null)).status).toBe(401);
    const bad = `Basic ${Buffer.from(`${p.clientId}:nope`).toString('base64')}`;
    const res = await refresh(refreshToken, bad);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_client');
    // the token was not spent
    expect((await refresh(refreshToken)).status).toBe(200);
  });

  it('answers invalid_grant for an unknown token', async () => {
    const res = await refresh('nope');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('rotates: the old token is spent, and presenting it revokes the family including the newest token', async () => {
    const { refreshToken: t1 } = await signIn();
    const t2 = ((await (await refresh(t1)).json()) as { refresh_token: string }).refresh_token;
    const reuse = await refresh(t1);
    expect(reuse.status).toBe(400);
    expect(await reuse.json()).toEqual({ error: 'invalid_grant' });
    const dead = await refresh(t2);
    expect(dead.status).toBe(400);
    expect(((await dead.json()) as { error: string }).error).toBe('invalid_grant');
    expect(p.refreshRequests()).toBe(3);
  });

  it('a second sign-in is a separate family', async () => {
    const a = await signIn();
    const b = await signIn();
    await refresh(a.refreshToken);
    expect((await refresh(a.refreshToken)).status).toBe(400);
    expect((await refresh(b.refreshToken)).status).toBe(200);
  });

  it('down(true) answers 503 on refresh', async () => {
    const { refreshToken } = await signIn();
    p.down(true);
    expect((await refresh(refreshToken)).status).toBe(503);
    p.down(false);
    expect((await refresh(refreshToken)).status).toBe(200);
  });

  it('revokeRefreshTokens(subject) kills every token of that subject in every family, not others', async () => {
    p.setUser({ sub: 'u1' });
    const a = await signIn();
    const b = await signIn();
    p.setUser({ sub: 'u2' });
    const c = await signIn();
    p.revokeRefreshTokens('u1');
    for (const t of [a, b]) {
      const res = await refresh(t.refreshToken);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    }
    expect((await refresh(c.refreshToken)).status).toBe(200);
  });

  describe('tamper fields apply once, to the next refresh answer only', () => {
    it('refreshError answers that status and does not spend the token', async () => {
      const { refreshToken } = await signIn();
      p.tamper({ refreshError: { status: 400, error: 'invalid_grant' } });
      const res = await refresh(refreshToken);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_grant' });
      const ok = await refresh(refreshToken);
      expect(ok.status).toBe(200);
      expect(p.refreshRequests()).toBe(2);
    });

    it('refreshNoIdToken omits the ID token once', async () => {
      const { refreshToken } = await signIn();
      p.tamper({ refreshNoIdToken: true });
      const first = (await (await refresh(refreshToken)).json()) as { id_token?: string; refresh_token: string };
      expect(first.id_token).toBeUndefined();
      const second = (await (await refresh(first.refresh_token)).json()) as { id_token?: string };
      expect(second.id_token).toBeDefined();
    });

    it('refreshSubject gives an ID token for another subject once', async () => {
      p.setUser({ sub: 'u1' });
      const { refreshToken } = await signIn();
      p.tamper({ refreshSubject: 'someone-else' });
      const first = (await (await refresh(refreshToken)).json()) as { id_token: string; refresh_token: string };
      expect(decodeJwt(first.id_token).sub).toBe('someone-else');
      const second = (await (await refresh(first.refresh_token)).json()) as { id_token: string };
      expect(decodeJwt(second.id_token).sub).toBe('u1');
    });

    it('refreshDelayMs delays the answer but rotates when the request arrives', async () => {
      const { refreshToken } = await signIn();
      p.tamper({ refreshDelayMs: 300 });
      const started = Date.now();
      const pendingAnswer = refresh(refreshToken);
      await new Promise((r) => setTimeout(r, 100));
      // the token is already spent while the answer is still on its way
      const reuse = await refresh(refreshToken);
      expect(reuse.status).toBe(400);
      const res = await pendingAnswer;
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(res.status).toBe(200);
    });

    it('refreshCutBody cuts the next 200 answer short after rotating, once', async () => {
      const { refreshToken } = await signIn();
      p.tamper({ refreshCutBody: true });
      const cut = await refresh(refreshToken);
      expect(cut.status).toBe(200);
      await expect(cut.text()).rejects.toThrow();
      // The token was spent before the answer was cut.
      expect((await refresh(refreshToken)).status).toBe(400);
      const next = await signIn();
      expect(((await (await refresh(next.refreshToken)).json()) as { refresh_token?: string }).refresh_token).toEqual(expect.any(String));
    });

    it('wrongKey and expiredBySeconds reach a refresh answer ID token, once', async () => {
      const { refreshToken } = await signIn();
      p.tamper({ expiredBySeconds: 3600 });
      const first = (await (await refresh(refreshToken)).json()) as { id_token: string; refresh_token: string };
      expect(decodeJwt(first.id_token).exp).toBeLessThan(Math.floor(Date.now() / 1000));
      const second = (await (await refresh(first.refresh_token)).json()) as { id_token: string; refresh_token: string };
      expect(decodeJwt(second.id_token).exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

      // wrongKey: signed with another key under the published kid, so the published key does not verify it.
      const { keys } = (await (await fetch(`${p.issuer}/jwks`)).json()) as { keys: JWK[] };
      const published = await importJWK(keys[0], 'RS256');
      await expect(compactVerify(second.id_token, published)).resolves.toBeDefined();
      p.tamper({ wrongKey: true });
      const third = (await (await refresh(second.refresh_token)).json()) as { id_token: string; refresh_token: string };
      await expect(compactVerify(third.id_token, published)).rejects.toThrow();
      const fourth = (await (await refresh(third.refresh_token)).json()) as { id_token: string };
      await expect(compactVerify(fourth.id_token, published)).resolves.toBeDefined();

      // Every token request is the one code grant or a refresh.
      expect(p.refreshRequests()).toBe(4);
      expect(p.tokenRequests()).toBe(1 + p.refreshRequests());
    });

    it('refresh tamper fields are not consumed by a code-grant answer', async () => {
      p.tamper({ refreshNoIdToken: true });
      const { refreshToken } = await signIn();
      const body = (await (await refresh(refreshToken)).json()) as { id_token?: string };
      expect(body.id_token).toBeUndefined();
    });

    it('a code-grant tamper (noRefreshToken) is not consumed by a refresh', async () => {
      const { refreshToken } = await signIn();
      p.tamper({ noRefreshToken: true });
      const body = (await (await refresh(refreshToken)).json()) as { refresh_token?: string };
      expect(body.refresh_token).toBeDefined();
    });
  });

  it('close() while a delayed refresh is pending does not hang', async () => {
    const { refreshToken } = await signIn();
    p.tamper({ refreshDelayMs: 60_000 });
    const answer = refresh(refreshToken).catch(() => null);
    await new Promise((r) => setTimeout(r, 50));
    await p.close();
    await answer;
  }, 5000);
});

describe('fake provider: rotateRefreshTokens false', () => {
  beforeEach(async () => {
    await start({ rotateRefreshTokens: false });
  });
  afterEach(async () => {
    await p.close();
  });

  it('keeps the same token valid and answers without refresh_token', async () => {
    const { refreshToken } = await signIn();
    for (let i = 0; i < 2; i += 1) {
      const res = await refresh(refreshToken);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect('refresh_token' in body).toBe(false);
      expect(body.id_token).toBeDefined();
    }
  });
});
