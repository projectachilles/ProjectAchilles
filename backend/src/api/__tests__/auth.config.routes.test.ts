import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { loadAuthConfig } from '../../services/auth/authConfig.js';
import type { AuthConfig, OidcConfig } from '../../services/auth/authConfig.js';
import { createAuthRouter } from '../auth.routes.js';

const oidcConfig = loadAuthConfig({
  AUTH_MODE: 'oidc',
  OIDC_ISSUER: 'https://login.example.org/t/v2.0',
  OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec',
  CORS_ORIGIN: 'https://achilles.example.org',
  ENCRYPTION_SECRET: 'x'.repeat(32),
  OIDC_PROVIDER_NAME: 'Contoso',
}) as OidcConfig;

const get = (config: AuthConfig) =>
  request(express().use('/api/auth', createAuthRouter(config))).get('/api/auth/config');

describe('GET /api/auth/config', () => {
  it('says Clerk and nothing else', async () => {
    const res = await get({ mode: 'clerk' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mode: 'clerk' });
    expect(res.headers['cache-control']).toBe('public, max-age=300');
  });

  it('says OIDC with the provider name, and no other setting', async () => {
    const res = await get(oidcConfig);               // providerName 'Contoso', a client secret set
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mode: 'oidc', providerName: 'Contoso' });
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.text).not.toContain('sec');
    expect(res.text).not.toContain('cid');
    expect(res.text).not.toContain('login.example.org');
  });
});
