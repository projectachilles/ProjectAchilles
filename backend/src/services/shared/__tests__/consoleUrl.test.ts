import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { loadAuthConfig, setAuthConfigForTests, type OidcConfig } from '../../auth/authConfig.js';
import { consoleUrl } from '../consoleUrl.js';
import { tasksUiUrl } from '../../notices/notices.service.js';

const oidc = loadAuthConfig({
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', ENCRYPTION_SECRET: 'x'.repeat(32), PUBLIC_APP_URL: 'https://console.example.org',
}) as OidcConfig;

const saved = process.env.CORS_ORIGIN;
beforeEach(() => { setAuthConfigForTests({ mode: 'clerk' }); });
afterEach(() => {
  setAuthConfigForTests(null);
  if (saved === undefined) delete process.env.CORS_ORIGIN; else process.env.CORS_ORIGIN = saved;
});

describe('consoleUrl', () => {
  it('uses the public URL in OIDC mode, whatever CORS_ORIGIN says', () => {
    setAuthConfigForTests(oidc);
    process.env.CORS_ORIGIN = 'https://other.example';
    expect(consoleUrl('/analytics')).toBe('https://console.example.org/analytics');
  });
  it('uses the public URL in OIDC mode with CORS_ORIGIN unset', () => {
    setAuthConfigForTests(oidc);
    delete process.env.CORS_ORIGIN;
    expect(consoleUrl('/endpoints/tasks')).toBe('https://console.example.org/endpoints/tasks');
  });
  it('uses CORS_ORIGIN in Clerk mode', () => {
    process.env.CORS_ORIGIN = 'https://a.example';
    expect(consoleUrl('/analytics')).toBe('https://a.example/analytics');
  });
  it('takes the first entry of a comma list', () => {
    process.env.CORS_ORIGIN = ' https://a.example , https://b.example';
    expect(consoleUrl('/analytics')).toBe('https://a.example/analytics');
  });
  it('removes trailing slashes', () => {
    process.env.CORS_ORIGIN = 'https://a.example//';
    expect(consoleUrl('/analytics')).toBe('https://a.example/analytics');
  });
  it('falls back to the Vite dev origin when unset or empty', () => {
    delete process.env.CORS_ORIGIN;
    expect(consoleUrl('/analytics')).toBe('http://localhost:5173/analytics');
    process.env.CORS_ORIGIN = ' , ';
    expect(consoleUrl('/analytics')).toBe('http://localhost:5173/analytics');
  });
  it('tasksUiUrl follows the same rule', () => {
    process.env.CORS_ORIGIN = 'https://a.example';
    expect(tasksUiUrl()).toBe('https://a.example/endpoints/tasks');
    setAuthConfigForTests(oidc);
    expect(tasksUiUrl()).toBe('https://console.example.org/endpoints/tasks');
  });
});
