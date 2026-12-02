import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import forge from 'node-forge';
import { describe, it, expect, afterEach, afterAll, beforeAll } from 'vitest';
import {
  loadAuthConfig, getAuthConfig, setAuthConfigForTests, AuthConfigError, ignoredOidcSettingsWarning, revalidationNotes,
  type OidcConfig,
} from '../authConfig.js';

const base = {
  AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org/t/v2.0', OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'sec', CORS_ORIGIN: 'https://achilles.example.org',
  ENCRYPTION_SECRET: 'x'.repeat(32),
};

describe('loadAuthConfig', () => {
  it('is Clerk when AUTH_MODE is unset, and reads no OIDC variable', () =>
    expect(loadAuthConfig({ OIDC_ISSUER: 'not a url' })).toEqual({ mode: 'clerk' }));

  it('fills the defaults', () => {
    const c = loadAuthConfig(base) as OidcConfig;
    expect(c).toMatchObject({
      scopes: 'openid profile email offline_access', roleClaim: 'roles', providerName: 'your organization',
      orgId: undefined, caCertFile: undefined, sessionIdleMinutes: 120, sessionMaxHours: 12,
      revalidateMinutes: 60, logout: 'local', publicUrl: 'https://achilles.example.org',
      redirectUri: 'https://achilles.example.org/api/auth/oidc/callback', secureCookies: true,
    });
    expect([...c.roleMap]).toEqual([['admin', 'admin'], ['operator', 'operator'], ['analyst', 'analyst'], ['explorer', 'explorer']]);
  });

  it('treats an empty variable as unset', () => {
    const c = loadAuthConfig({ ...base, OIDC_SCOPES: '', OIDC_LOGOUT: '', OIDC_ORG_ID: '' }) as OidcConfig;
    expect(c.scopes).toBe('openid profile email offline_access');
    expect(c.logout).toBe('local');
    expect(c.orgId).toBeUndefined();
  });

  it('prefers PUBLIC_APP_URL and keeps only its origin', () =>
    expect((loadAuthConfig({ ...base, PUBLIC_APP_URL: 'https://a.example.org/x' }) as OidcConfig).publicUrl).toBe('https://a.example.org'));

  it('allows http on localhost, without Secure cookies', () => {
    const c = loadAuthConfig({ ...base, CORS_ORIGIN: 'http://localhost:5173', OIDC_ISSUER: 'http://127.0.0.1:9000' }) as OidcConfig;
    expect(c.secureCookies).toBe(false);
  });

  it.each([
    [{ OIDC_ISSUER: undefined }, 'OIDC_ISSUER'],
    [{ OIDC_CLIENT_ID: '' }, 'OIDC_CLIENT_ID'],
    [{ OIDC_CLIENT_SECRET: undefined }, 'OIDC_CLIENT_SECRET'],
    [{ OIDC_ISSUER: 'http://login.example.org' }, 'OIDC_ISSUER must use https'],
    [{ OIDC_ISSUER: 'https://login.microsoftonline.com/common/v2.0' }, 'tenant'],
    [{ OIDC_ISSUER: 'https://login.microsoftonline.com/organizations/v2.0' }, 'tenant'],
    [{ OIDC_ISSUER: 'https://login.microsoftonline.com/consumers/v2.0' }, 'tenant'],
    [{ CORS_ORIGIN: 'http://achilles.example.org' }, 'https'],
    [{ CORS_ORIGIN: undefined }, 'PUBLIC_APP_URL'],
    [{ ENCRYPTION_SECRET: undefined }, 'ENCRYPTION_SECRET'],
    [{ ENCRYPTION_SECRET: 'short' }, 'ENCRYPTION_SECRET'],
    [{ REQUIRE_ORG_ISOLATION: 'true' }, 'OIDC_ORG_ID'],
    [{ OIDC_ROLE_MAP: 'admin=A,boss=B' }, 'OIDC_ROLE_MAP'],
    [{ OIDC_SCOPES: 'profile email' }, 'openid'],
    [{ OIDC_LOGOUT: 'everywhere' }, 'OIDC_LOGOUT'],
    [{ OIDC_TOKEN_AUTH_METHOD: 'Basic' }, 'OIDC_TOKEN_AUTH_METHOD'],
    [{ OIDC_TOKEN_AUTH_METHOD: 'none' }, 'OIDC_TOKEN_AUTH_METHOD'],
    [{ OIDC_TOKEN_AUTH_METHOD: 'POST' }, 'OIDC_TOKEN_AUTH_METHOD'],
    [{ OIDC_SESSION_IDLE_MINUTES: '0' }, 'OIDC_SESSION_IDLE_MINUTES'],
    [{ OIDC_SESSION_MAX_HOURS: '1.5' }, 'OIDC_SESSION_MAX_HOURS'],
    [{ OIDC_REVALIDATE_MINUTES: 'soon' }, 'OIDC_REVALIDATE_MINUTES'],
    [{ OIDC_SESSION_IDLE_MINUTES: '1000' }, 'OIDC_SESSION_IDLE_MINUTES'],
  ])('refuses %j', (change, word) => {
    expect.assertions(2);
    expect(() => loadAuthConfig({ ...base, ...change })).toThrow(AuthConfigError);
    try { loadAuthConfig({ ...base, ...change }); } catch (e) {
      expect((e as AuthConfigError).problems.join('\n')).toContain(word);
    }
  });

  it('reports every problem at once', () => {
    expect.assertions(1);
    try { loadAuthConfig({ AUTH_MODE: 'oidc' }); } catch (e) {
      expect((e as AuthConfigError).problems.length).toBeGreaterThanOrEqual(5);
    }
  });

  it('allows REQUIRE_ORG_ISOLATION with OIDC_ORG_ID', () =>
    expect((loadAuthConfig({ ...base, REQUIRE_ORG_ISOLATION: 'true', OIDC_ORG_ID: 'org_1' }) as OidcConfig).orgId).toBe('org_1'));

  it('chooses how the client authenticates: basic by default, post when asked', () => {
    expect((loadAuthConfig(base) as OidcConfig).tokenAuthMethod).toBe('basic');
    expect((loadAuthConfig({ ...base, OIDC_TOKEN_AUTH_METHOD: '' }) as OidcConfig).tokenAuthMethod).toBe('basic');
    expect((loadAuthConfig({ ...base, OIDC_TOKEN_AUTH_METHOD: 'basic' }) as OidcConfig).tokenAuthMethod).toBe('basic');
    expect((loadAuthConfig({ ...base, OIDC_TOKEN_AUTH_METHOD: 'post' }) as OidcConfig).tokenAuthMethod).toBe('post');
  });

  it('names the setting\'s two values in the problem, with the others', () => {
    try { loadAuthConfig({ ...base, OIDC_TOKEN_AUTH_METHOD: 'none', OIDC_LOGOUT: 'x' }); expect.unreachable(); } catch (e) {
      const p = (e as AuthConfigError).problems;
      expect(p).toContain('OIDC_TOKEN_AUTH_METHOD must be "basic" or "post"');
      expect(p.some((x) => x.startsWith('OIDC_LOGOUT'))).toBe(true);
    }
  });

  it('never puts the client secret in an error', () => {
    expect.assertions(2);
    try { loadAuthConfig({ ...base, OIDC_CLIENT_SECRET: 'TOPSECRET', OIDC_LOGOUT: 'x' }); } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      expect((e as Error).message).not.toContain('TOPSECRET');
    }
  });

  it('throws for an unknown AUTH_MODE', () =>
    expect(() => loadAuthConfig({ AUTH_MODE: 'saml' })).toThrow('AUTH_MODE'));
});

describe('loadAuthConfig settings checks', () => {
  const problemsOf = (change: NodeJS.ProcessEnv): string[] => {
    try {
      loadAuthConfig({ ...base, ...change });
    } catch (e) {
      if (e instanceof AuthConfigError) return [...e.problems];
      throw e;
    }
    return [];
  };

  it.each([
    'https://user:pass@login.example.org/t/v2.0',
    'https://user@login.example.org/t/v2.0',
    'https://login.example.org/t/v2.0?tenant=x',
    'https://login.example.org/t/v2.0?',
    'https://login.example.org/t/v2.0#frag',
  ])('refuses OIDC_ISSUER %s', (issuer) => {
    const problems = problemsOf({ OIDC_ISSUER: issuer });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('OIDC_ISSUER');
  });

  it('names CORS_ORIGIN when that is the variable read', () => {
    const problems = problemsOf({ CORS_ORIGIN: 'http://achilles.example.org' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('CORS_ORIGIN');
    expect(problems[0]).not.toContain('PUBLIC_APP_URL');
  });

  it('names PUBLIC_APP_URL when it is set, even with CORS_ORIGIN set', () => {
    const problems = problemsOf({ PUBLIC_APP_URL: 'not a url' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('PUBLIC_APP_URL');
    expect(problems[0]).not.toContain('CORS_ORIGIN');
  });

  it('names PUBLIC_APP_URL when neither is set', () => {
    const problems = problemsOf({ CORS_ORIGIN: undefined });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('PUBLIC_APP_URL');
  });

  it('refuses a public URL list and asks for the one address in PUBLIC_APP_URL', () => {
    const problems = problemsOf({ CORS_ORIGIN: 'https://a.example.org,https://b.example.org' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('CORS_ORIGIN');
    expect(problems[0]).toContain('Set PUBLIC_APP_URL to the one address people open');
  });

  it('refuses a comma in PUBLIC_APP_URL too', () => {
    const problems = problemsOf({ PUBLIC_APP_URL: 'https://a.example.org,https://b.example.org' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('PUBLIC_APP_URL');
  });

  it.each([
    ['OIDC_SESSION_MAX_HOURS', '721', '720'],
    ['OIDC_SESSION_IDLE_MINUTES', '43201', '43200'],
    ['OIDC_REVALIDATE_MINUTES', '1441', '1440'],
  ])('refuses %s above its bound and accepts the bound', (name, above, bound) => {
    // The idle time may not exceed the session, so test it with the longest session.
    const room = name === 'OIDC_SESSION_IDLE_MINUTES' ? { OIDC_SESSION_MAX_HOURS: '720' } : {};
    const problems = problemsOf({ ...room, [name]: above });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(name);
    expect(problems[0]).toContain(bound);
    expect(problemsOf({ ...room, [name]: bound })).toEqual([]);
  });

  it('refuses OIDC_ORG_ID=default, which means no organization', () => {
    const problems = problemsOf({ OIDC_ORG_ID: 'default' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('OIDC_ORG_ID');
    expect(problems[0]).toContain('default');
  });
});

describe('OIDC_CA_CERT_FILE', () => {
  let dir: string;
  let certPem: string;
  let certFile: string;
  let notACertFile: string;
  let withKeyFile: string;
  let brokenFile: string;
  const KEY_TEXT = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-not-a-real-key';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'achilles-auth-config-'));
    const keys = forge.pki.rsa.generateKeyPair(1024);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date();
    cert.validity.notAfter = new Date(Date.now() + 3600_000);
    cert.setSubject([{ name: 'commonName', value: 'Test CA' }]);
    cert.setIssuer([{ name: 'commonName', value: 'Test CA' }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    certPem = forge.pki.certificateToPem(cert);
    certFile = join(dir, 'ca.pem');
    writeFileSync(certFile, certPem);
    notACertFile = join(dir, 'not-a-cert.pem');
    writeFileSync(notACertFile, 'just some text, SECRET-CONTENT\n');
    withKeyFile = join(dir, 'with-key.pem');
    writeFileSync(withKeyFile, `${certPem}-----BEGIN PRIVATE KEY-----\n${KEY_TEXT}\n-----END PRIVATE KEY-----\n`);
    brokenFile = join(dir, 'broken.pem');
    writeFileSync(brokenFile, '-----BEGIN CERTIFICATE-----\nU0VDUkVULUNPTlRFTlQ=\n-----END CERTIFICATE-----\n');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const problemsOf = (file: string): string[] => {
    try {
      loadAuthConfig({ ...base, OIDC_CA_CERT_FILE: file });
    } catch (e) {
      if (e instanceof AuthConfigError) return [...e.problems];
      throw e;
    }
    return [];
  };

  it('keeps the path of a file that holds a certificate', () =>
    expect((loadAuthConfig({ ...base, OIDC_CA_CERT_FILE: certFile }) as OidcConfig).caCertFile).toBe(certFile));

  it.each([
    ['/nonexistent/ca.pem', 'OIDC_CA_CERT_FILE'],
    ['not a certificate', 'certificate'],
    ['a private key', 'private key'],
    ['a block that is not a certificate', 'certificate'],
  ])('refuses %s', (which, word) => {
    const file = {
      'not a certificate': notACertFile,
      'a private key': withKeyFile,
      'a block that is not a certificate': brokenFile,
    }[which] ?? which;
    const problems = problemsOf(file);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('OIDC_CA_CERT_FILE');
    expect(problems[0]).toContain(word);
    // Never the file's content.
    expect(problems[0]).not.toContain('SECRET-CONTENT');
    expect(problems[0]).not.toContain('U0VDUkVULUNPTlRFTlQ');
    expect(problems[0]).not.toContain(KEY_TEXT);
  });
});

describe('revalidationNotes', () => {
  const note = 'OIDC_SCOPES has no offline_access: the provider may issue no refresh token, or one that ends with its own session. '
    + 'Users may then be signed out when their hourly re-check is refused.';
  const withScopes = (scopes: string) => loadAuthConfig({ ...base, OIDC_SCOPES: scopes }) as OidcConfig;

  it('says nothing when offline_access is requested (the default)', () => {
    expect(revalidationNotes(loadAuthConfig(base) as OidcConfig)).toEqual([]);
    expect(revalidationNotes(withScopes('offline_access openid'))).toEqual([]);
    expect(revalidationNotes(withScopes('openid   offline_access\temail'))).toEqual([]);
  });

  it('warns when offline_access is not requested', () => {
    expect(revalidationNotes(withScopes('openid profile email'))).toEqual([note]);
  });

  it('counts the word only: offline_accessx, xoffline_access or another case is not it', () => {
    expect(revalidationNotes(withScopes('openid offline_accessx'))).toEqual([note]);
    expect(revalidationNotes(withScopes('openid xoffline_access'))).toEqual([note]);
    expect(revalidationNotes(withScopes('openid OFFLINE_ACCESS'))).toEqual([note]);
  });
});

describe('ignoredOidcSettingsWarning', () => {
  const warning = 'OIDC settings are present but AUTH_MODE is not "oidc": this install signs in with Clerk.';
  it('warns in Clerk mode when OIDC_ISSUER is set', () => {
    expect(ignoredOidcSettingsWarning({ OIDC_ISSUER: 'https://login.example.org' })).toBe(warning);
    expect(ignoredOidcSettingsWarning({ AUTH_MODE: 'clerk', OIDC_ISSUER: 'https://login.example.org' })).toBe(warning);
  });
  it('is silent when OIDC_ISSUER is unset or empty', () => {
    expect(ignoredOidcSettingsWarning({})).toBeNull();
    expect(ignoredOidcSettingsWarning({ OIDC_ISSUER: '' })).toBeNull();
    expect(ignoredOidcSettingsWarning({ OIDC_ISSUER: '  ' })).toBeNull();
    expect(ignoredOidcSettingsWarning({ OIDC_CLIENT_ID: 'cid' })).toBeNull();
  });
  it('is silent in OIDC mode', () =>
    expect(ignoredOidcSettingsWarning({ AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://login.example.org' })).toBeNull());
});

describe('getAuthConfig', () => {
  afterEach(() => setAuthConfigForTests(null));
  it('returns the config set for tests', () => {
    setAuthConfigForTests({ mode: 'clerk' });
    expect(getAuthConfig()).toEqual({ mode: 'clerk' });
  });
});
