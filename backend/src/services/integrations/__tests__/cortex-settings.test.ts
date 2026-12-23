import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';
import { CortexAutoResolveModeSchema } from '../../../schemas/cortex.schemas.js';

const tmpHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'cortex-settings-'));

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const overrides = { homedir: () => tmpHome };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const { IntegrationsSettingsService } = await import('../settings.js');
const FILE = realPath.join(tmpHome, '.projectachilles', 'integrations.json');
const URL_A = 'https://api-example.xdr.us.paloaltonetworks.com';
const URL_B = 'https://api-example.xdr.eu.paloaltonetworks.com';
const KEY = 'example-cortex-api-key-0123456789';
const NEW_KEY = 'another-cortex-api-key-9876543210';
const CREDS = { api_url: URL_A, api_key_id: '7', api_key: KEY };
const SYNC = {
  last_alert_sync: '2026-01-01T00:00:00.000Z',
  last_reread: '2026-01-02T00:00:00.000Z',
  last_long_reread: '2026-01-03T00:00:00.000Z',
  sync_version: 2,
  time_field: 'creation_time',
  alerts_api: 'v1',
  synced_api_url: URL_A,
  duplicate_alerts: 4,
  duplicate_alerts_at: '2026-01-01T00:00:00.000Z',
  last_posture_sync: '2026-01-04T00:00:00.000Z',
} as const;
const ENV_VARS = ['CORTEX_API_URL', 'CORTEX_API_KEY_ID', 'CORTEX_API_KEY', 'CORTEX_API_KEY_TYPE', 'CORTEX_PERMISSION_MODE', 'CORTEX_LABEL'];

const readFile = () => realFs.readFileSync(FILE, 'utf8');
const setEnv = () => {
  process.env.CORTEX_API_URL = URL_A;
  process.env.CORTEX_API_KEY_ID = '7';
  process.env.CORTEX_API_KEY = KEY;
};

describe('IntegrationsSettingsService — Cortex XDR', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_SECRET = 'test-encryption-secret-that-is-at-least-32-chars-long';
    for (const name of ENV_VARS) delete process.env[name];
    realFs.rmSync(realPath.join(tmpHome, '.projectachilles'), { recursive: true, force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of ENV_VARS) delete process.env[name];
  });
  afterAll(() => realFs.rmSync(tmpHome, { recursive: true, force: true }));

  it('stores the API key encrypted at rest and fills the defaults', () => {
    const svc = new IntegrationsSettingsService();
    expect(svc.isCortexConfigured()).toBe(false);
    svc.saveCortexSettings(CREDS);

    expect(readFile()).not.toContain(KEY);
    expect(JSON.parse(readFile()).cortex.api_key.startsWith('enc:')).toBe(true);
    expect(svc.getCortexCredentials()).toEqual({ ...CREDS, key_type: 'advanced', permission_mode: 'read_only' });
    expect(svc.isCortexConfigured()).toBe(true);
    expect(svc.isEnvCortexConfigured()).toBe(false);
  });

  it('the masked view says whether a key is set, never the key', () => {
    const svc = new IntegrationsSettingsService();
    expect(svc.getCortexSettingsMasked()).toEqual({ configured: false, env_configured: false });
    svc.saveCortexSettings({ ...CREDS, label: 'Example' });
    const masked = svc.getCortexSettingsMasked();
    expect(masked).toEqual({
      configured: true, env_configured: false, api_url: URL_A, api_key_id: '7', api_key_set: true,
      key_type: 'advanced', permission_mode: 'read_only', label: 'Example',
      poll_interval_minutes: 5, backfill_days: 30, auto_resolve_mode: 'disabled',
    });
    expect(JSON.stringify(masked)).not.toContain(KEY);
    // An org reads the deployment-wide settings, masked the same way.
    expect(new IntegrationsSettingsService('org_x').getCortexSettingsMasked()).toEqual(masked);
  });

  it('requires all three credentials for the initial setup and stores nothing without them', () => {
    const svc = new IntegrationsSettingsService();
    for (const missing of ['api_url', 'api_key_id', 'api_key'] as const) {
      expect(() => svc.saveCortexSettings({ ...CREDS, [missing]: undefined }), missing).toThrow(/required/);
    }
    expect(realFs.existsSync(FILE)).toBe(false);
  });

  it('a partial save keeps the key, the other fields and the sync state', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings({ ...CREDS, key_type: 'standard', permission_mode: 'response', poll_interval_minutes: 10, backfill_days: 60 });
    svc.saveCortexSyncState(SYNC);
    svc.saveCortexSettings({ label: 'Renamed' });
    expect(svc.getCortexCredentials()).toEqual({ ...CREDS, key_type: 'standard', permission_mode: 'response' });
    expect(svc.getCortexSettings()).toMatchObject({ label: 'Renamed', poll_interval_minutes: 10, backfill_days: 60, ...SYNC });
    expect(readFile()).not.toContain(KEY);
  });

  it('refuses a new API URL or key ID without a key and leaves the file unchanged', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    const before = readFile();
    expect(() => svc.saveCortexSettings({ api_url: URL_B })).toThrow(/API key/);
    expect(() => svc.saveCortexSettings({ api_key_id: '8' })).toThrow(/API key/);
    expect(readFile()).toBe(before);

    svc.saveCortexSettings({ api_key_id: '8', api_key: NEW_KEY });
    expect(svc.getCortexCredentials()).toMatchObject({ api_url: URL_A, api_key_id: '8', api_key: NEW_KEY });
  });

  it('compares the normalized URL, so another spelling of the saved one is no change', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    svc.saveCortexSyncState(SYNC);
    svc.saveCortexSettings({ api_url: 'https://Example.xdr.us.paloaltonetworks.com/', api_key_id: '7' });
    expect(svc.getCortexCredentials()).toMatchObject(CREDS);
    expect(svc.getCortexSyncState()).toEqual(SYNC);
  });

  it('refuses a URL that is not a Cortex host, without echoing the key', () => {
    const svc = new IntegrationsSettingsService();
    let message = '';
    try {
      svc.saveCortexSettings({ ...CREDS, api_url: 'https://api-example.example.com' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/paloaltonetworks\.com/);
    expect(message).not.toContain(KEY);
    expect(realFs.existsSync(FILE)).toBe(false);
  });

  it('a new URL resets the sync state; a new key ID on the same tenant does not', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    svc.saveCortexSyncState({ ...SYNC, auto_resolve_mode: 'dry_run' });

    svc.saveCortexSettings({ api_key_id: '8', api_key: NEW_KEY });
    expect(svc.getCortexSyncState()).toEqual({ ...SYNC, auto_resolve_mode: 'dry_run' });

    svc.saveCortexSettings({ api_url: URL_B, api_key: NEW_KEY });
    // The mode is the user's choice, not something learned from the tenant.
    expect(svc.getCortexSyncState()).toEqual({ auto_resolve_mode: 'dry_run' });
  });

  it('env credentials are used with each default, and their sync state goes to cortex_sync', () => {
    setEnv();
    const svc = new IntegrationsSettingsService();
    expect(svc.isEnvCortexConfigured()).toBe(true);
    expect(svc.isCortexConfigured()).toBe(true);
    expect(svc.getCortexCredentials()).toEqual({ ...CREDS, key_type: 'advanced', permission_mode: 'read_only' });
    expect(svc.getCortexSettingsMasked()).toEqual({
      configured: true, env_configured: true, api_url: URL_A, api_key_id: '7', api_key_set: true,
      key_type: 'advanced', permission_mode: 'read_only', label: undefined,
      poll_interval_minutes: 5, backfill_days: 30, auto_resolve_mode: 'disabled',
    });

    svc.saveCortexSyncState({ ...SYNC, auto_resolve_mode: 'dry_run' });
    const parsed = JSON.parse(readFile());
    expect(parsed.cortex).toBeUndefined();
    expect(parsed.cortex_sync).toEqual({ ...SYNC, auto_resolve_mode: 'dry_run' });
    expect(svc.getCortexSyncState()).toEqual({ ...SYNC, auto_resolve_mode: 'dry_run' });
    expect(readFile()).not.toContain(KEY);
  });

  it('reads the optional env vars, and any other value falls back to the default', () => {
    setEnv();
    process.env.CORTEX_API_KEY_TYPE = 'standard';
    process.env.CORTEX_PERMISSION_MODE = 'response';
    process.env.CORTEX_LABEL = 'Example';
    const svc = new IntegrationsSettingsService();
    expect(svc.getCortexSettings()).toMatchObject({ key_type: 'standard', permission_mode: 'response', label: 'Example' });
    expect(svc.getCortexPermissionMode()).toBe('response');

    process.env.CORTEX_API_KEY_TYPE = 'Standard-ish';
    process.env.CORTEX_PERMISSION_MODE = 'write';
    expect(svc.getCortexSettings()).toMatchObject({ key_type: 'advanced', permission_mode: 'read_only' });
    expect(svc.getCortexPermissionMode()).toBe('read_only');
  });

  it('ignores env credentials that are incomplete or name another host', () => {
    setEnv();
    delete process.env.CORTEX_API_KEY_ID;
    const svc = new IntegrationsSettingsService();
    expect(svc.isEnvCortexConfigured()).toBe(false);

    setEnv();
    process.env.CORTEX_API_URL = 'https://api-example.example.com';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(svc.isEnvCortexConfigured()).toBe(false);
    expect(svc.getCortexCredentials()).toBeNull();
    expect(JSON.stringify(warn.mock.calls)).toContain('CORTEX_API_URL');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
  });

  it('saved settings win over env', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings({ api_url: URL_B, api_key_id: '9', api_key: NEW_KEY });
    setEnv();
    expect(svc.getCortexCredentials()).toMatchObject({ api_url: URL_B, api_key_id: '9', api_key: NEW_KEY });
  });

  it('delete is refused while env credentials are set, and otherwise removes the section and cortex_sync', () => {
    setEnv();
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSyncState(SYNC);
    svc.saveCortexSettings(CREDS);
    expect(() => svc.deleteCortexSettings()).toThrow(/environment variables/);
    expect(svc.isCortexConfigured()).toBe(true);

    for (const name of ENV_VARS) delete process.env[name];
    svc.deleteCortexSettings();
    expect(svc.isCortexConfigured()).toBe(false);
    expect(JSON.parse(readFile())).toEqual({});
  });

  it('auto-resolve mode: the stored one, disabled when missing or unknown', () => {
    const svc = new IntegrationsSettingsService();
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
    svc.saveCortexSettings(CREDS);
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
    svc.saveCortexSyncState({ auto_resolve_mode: 'dry_run', auto_resolve_api_url: URL_A });
    expect(svc.getCortexAutoResolveMode()).toBe('dry_run');
    svc.saveCortexSyncState({ auto_resolve_mode: 'bogus' as never });
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
  });

  it('going back to read-only turns enabled auto-resolve off; dry_run survives', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings({ ...CREDS, permission_mode: 'response' });
    svc.setCortexAutoResolveMode('enabled');
    svc.saveCortexSettings({ label: 'x' });
    expect(svc.getCortexAutoResolveMode()).toBe('enabled');
    svc.saveCortexSettings({ permission_mode: 'read_only' });
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');

    svc.setCortexAutoResolveMode('dry_run');
    svc.saveCortexSettings({ permission_mode: 'read_only' });
    expect(svc.getCortexAutoResolveMode()).toBe('dry_run');
  });

  it('setting the mode refuses an unknown mode and an unconfigured integration', () => {
    const svc = new IntegrationsSettingsService();
    expect(() => svc.setCortexAutoResolveMode('dry_run')).toThrow(/not configured/);
    expect(realFs.existsSync(FILE)).toBe(false);
    svc.saveCortexSettings({ ...CREDS, permission_mode: 'response' });
    expect(() => svc.setCortexAutoResolveMode('bogus' as never)).toThrow(/Invalid auto_resolve_mode/);
    expect(svc.getCortexSyncState()).toEqual({});
  });

  it('enabled needs Response mode; dry_run works in read-only mode', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    expect(() => svc.setCortexAutoResolveMode('enabled')).toThrow(/Response mode/);
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
    svc.setCortexAutoResolveMode('dry_run');
    expect(svc.getCortexAutoResolveMode()).toBe('dry_run');
    expect(svc.getCortexSyncState()).toEqual({ auto_resolve_mode: 'dry_run', auto_resolve_api_url: URL_A });

    svc.saveCortexSettings({ permission_mode: 'response' });
    svc.setCortexAutoResolveMode('enabled');
    expect(svc.getCortexAutoResolveMode()).toBe('enabled');
    svc.setCortexAutoResolveMode('disabled');
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
  });

  it('a stored mode that names no tenant, or is enabled without Response mode, reads as disabled', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    svc.saveCortexSyncState({ auto_resolve_mode: 'dry_run' });
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
    svc.saveCortexSyncState({ auto_resolve_mode: 'enabled', auto_resolve_api_url: URL_A });
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
  });

  it('a mode chosen for another tenant reads as disabled: a new URL is saved', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings({ ...CREDS, permission_mode: 'response' });
    svc.setCortexAutoResolveMode('enabled');
    svc.saveCortexSettings({ api_url: URL_B, api_key: NEW_KEY });
    expect(svc.getCortexPermissionMode()).toBe('response');
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
    expect(svc.getCortexSettingsMasked().auto_resolve_mode).toBe('disabled');

    svc.setCortexAutoResolveMode('enabled');
    expect(svc.getCortexAutoResolveMode()).toBe('enabled');
  });

  it('a mode chosen for another tenant reads as disabled: CORTEX_API_URL changes', () => {
    setEnv();
    process.env.CORTEX_PERMISSION_MODE = 'response';
    const svc = new IntegrationsSettingsService();
    svc.setCortexAutoResolveMode('enabled');
    expect(svc.getCortexAutoResolveMode()).toBe('enabled');
    expect(JSON.parse(readFile())).toEqual({ cortex_sync: { auto_resolve_mode: 'enabled', auto_resolve_api_url: URL_A } });

    process.env.CORTEX_API_URL = URL_B;
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
  });

  it('with env credentials, enabled reads as disabled while the integration is read-only; the stored mode stays', () => {
    setEnv();
    process.env.CORTEX_PERMISSION_MODE = 'response';
    const svc = new IntegrationsSettingsService();
    svc.setCortexAutoResolveMode('enabled');
    process.env.CORTEX_PERMISSION_MODE = 'read_only';
    expect(svc.getCortexAutoResolveMode()).toBe('disabled');
    expect(svc.getCortexSyncState().auto_resolve_mode).toBe('enabled');
  });

  it('a checkpoint reset keeps the mode', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    svc.saveCortexSyncState(SYNC);
    svc.setCortexAutoResolveMode('dry_run');
    expect(svc.getCortexSyncState()).toMatchObject(SYNC);
    svc.resetCortexSyncState();
    expect(svc.getCortexSyncState()).toEqual({ auto_resolve_mode: 'dry_run', auto_resolve_api_url: URL_A });
    expect(svc.getCortexAutoResolveMode()).toBe('dry_run');
  });

  it('the schema accepts the three modes only', () => {
    for (const mode of ['disabled', 'dry_run', 'enabled']) expect(CortexAutoResolveModeSchema.parse({ mode })).toEqual({ mode });
    expect(CortexAutoResolveModeSchema.safeParse({ mode: 'on' }).success).toBe(false);
    expect(CortexAutoResolveModeSchema.safeParse({}).success).toBe(false);
  });

  it('saving sync state leaves the keys it does not name; reset clears all but the mode', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    svc.saveCortexSyncState({ ...SYNC, auto_resolve_mode: 'dry_run' });
    svc.saveCortexSyncState({ last_reread: '2026-02-02T00:00:00.000Z' });
    expect(svc.getCortexSyncState()).toEqual({ ...SYNC, auto_resolve_mode: 'dry_run', last_reread: '2026-02-02T00:00:00.000Z' });

    svc.resetCortexSyncState();
    expect(svc.getCortexSyncState()).toEqual({ auto_resolve_mode: 'dry_run' });
    expect(svc.getCortexCredentials()).toMatchObject(CREDS);
  });

  it('the tenant the state belongs to is kept apart from the credentials, so a changed env URL is noticed', () => {
    setEnv();
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSyncState(SYNC);
    process.env.CORTEX_API_URL = URL_B;
    expect(svc.getCortexCredentials()?.api_url).toBe(URL_B);
    expect(svc.getCortexSyncState().synced_api_url).toBe(URL_A);
  });

  it('never overwrites an integrations.json it cannot parse', () => {
    const broken = '{ "defender": { "configured": true, ';
    realFs.mkdirSync(realPath.dirname(FILE), { recursive: true });
    realFs.writeFileSync(FILE, broken);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const svc = new IntegrationsSettingsService();
    expect(() => svc.saveCortexSettings(CREDS)).toThrow(/not valid JSON/);
    expect(() => svc.saveCortexSyncState({ sync_version: 1 })).toThrow(/not valid JSON/);
    expect(() => svc.resetCortexSyncState()).toThrow(/not valid JSON/);
    expect(() => svc.deleteCortexSettings()).toThrow(/not valid JSON/);
    expect(readFile()).toBe(broken);
  });

  it('a key that cannot be decrypted reads as not configured', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveCortexSettings(CREDS);
    process.env.ENCRYPTION_SECRET = 'a-different-secret-that-is-also-at-least-32-chars';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(svc.isCortexConfigured()).toBe(false);
    expect(svc.getCortexCredentials()).toBeNull();
  });

  it('an org never changes, or copies, the deployment-wide section', () => {
    const deployment = new IntegrationsSettingsService();
    deployment.saveCortexSettings(CREDS);
    const before = readFile();
    const org = new IntegrationsSettingsService('org_a');
    expect(org.isCortexConfigured()).toBe(true);
    expect(() => org.saveCortexSettings({ label: 'mine' })).toThrow(/whole deployment/);
    expect(() => org.deleteCortexSettings()).toThrow(/whole deployment/);
    expect(() => org.setCortexAutoResolveMode('dry_run')).toThrow(/whole deployment/);
    expect(readFile()).toBe(before);
  });

  it('an org sets the auto-resolve mode only in a section of its own', () => {
    setEnv();
    const org = new IntegrationsSettingsService('org_a');
    expect(() => org.setCortexAutoResolveMode('dry_run')).toThrow(/not configured for this organization/);
    expect(realFs.existsSync(FILE)).toBe(false);
    org.saveCortexSettings(CREDS);
    org.setCortexAutoResolveMode('dry_run');
    expect(org.getCortexAutoResolveMode()).toBe('dry_run');
    expect(new IntegrationsSettingsService().getCortexAutoResolveMode()).toBe('disabled');
  });

  it('decrypts a section saved under an org and lists it as dormant', () => {
    const org = new IntegrationsSettingsService('org_a');
    org.saveCortexSettings(CREDS);
    expect(readFile()).not.toContain(KEY);
    expect(org.getCortexCredentials()?.api_key).toBe(KEY);
    const deployment = new IntegrationsSettingsService();
    expect(deployment.isCortexConfigured()).toBe(false);
    expect(deployment.listDormantOrgEdrSections()).toEqual([{ orgId: 'org_a', integrations: ['cortex'] }]);
  });
});
