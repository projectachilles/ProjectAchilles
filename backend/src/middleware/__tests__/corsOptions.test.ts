import { describe, it, expect } from 'vitest';
import express from 'express';
import cors from 'cors';
import request from 'supertest';
import { loadAuthConfig, type OidcConfig } from '../../services/auth/authConfig.js';
import { corsOptions } from '../corsOptions.js';

const oidcConfig = loadAuthConfig({
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', ENCRYPTION_SECRET: 'x'.repeat(32), PUBLIC_APP_URL: 'http://localhost:5173',
}) as OidcConfig;

describe('corsOptions', () => {
  it('is today\'s configuration in Clerk mode', () =>
    expect(corsOptions({ mode: 'clerk' }, { CORS_ORIGIN: 'https://a.example' })).toEqual({
      origin: 'https://a.example', credentials: true, allowedHeaders: ['Content-Type', 'Authorization'],
      exposedHeaders: ['Authorization', 'Content-Disposition', 'X-Result-Truncated'] }));

  it('defaults the origin as today', () => expect(corsOptions({ mode: 'clerk' }, {}).origin).toBe('http://localhost:5173'));

  it('sends no credentials header in OIDC mode and allows the CSRF header', async () => {
    const res = await request(express().use(cors(corsOptions(oidcConfig)))).options('/x')
      .set('Origin', oidcConfig.publicUrl).set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    expect(res.headers['access-control-allow-headers']).toContain('X-CSRF-Token');
    expect(res.headers['access-control-allow-origin']).toBe(oidcConfig.publicUrl);
  });

  it('uses the public URL as the origin in OIDC mode, whatever CORS_ORIGIN says', () => {
    const httpsConfig = loadAuthConfig({
      AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
      OIDC_CLIENT_SECRET: 'sec', ENCRYPTION_SECRET: 'x'.repeat(32), PUBLIC_APP_URL: 'https://achilles.example.org/',
    }) as OidcConfig;
    const options = corsOptions(httpsConfig, { CORS_ORIGIN: 'https://other.example' });
    expect(options.origin).toBe('https://achilles.example.org');
    expect(options.credentials).toBeFalsy();
    expect(options.allowedHeaders).toEqual(['Content-Type', 'Authorization', 'X-CSRF-Token']);
    expect(options.exposedHeaders).toEqual(['Authorization', 'Content-Disposition', 'X-Result-Truncated']);
  });

  it('still sends the credentials header in Clerk mode', async () => {
    const res = await request(express().use(cors(corsOptions({ mode: 'clerk' }, {})))).options('/x')
      .set('Origin', 'http://localhost:5173').set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-headers']).not.toContain('X-CSRF-Token');
  });
});
