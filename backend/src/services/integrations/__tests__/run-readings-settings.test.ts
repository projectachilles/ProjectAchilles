import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';

const tmpHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'run-readings-settings-'));

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const overrides = { homedir: () => tmpHome };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const { IntegrationsSettingsService } = await import('../settings.js');
const FILE = realPath.join(tmpHome, '.projectachilles', 'integrations.json');
const KEY = 'sk-test-key-0123456789abcdef0123456789';
const ENV = ['RUN_READINGS_API_KEY', 'RUN_READINGS_ENABLED', 'RUN_READINGS_MODEL', 'RUN_READINGS_BATCH', 'RUN_READINGS_DAILY_LIMIT', 'RUN_READINGS_REVIEW'];

describe('IntegrationsSettingsService, run readings', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_SECRET = 'test-encryption-secret-that-is-at-least-32-chars-long';
    for (const name of ENV) delete process.env[name];
    realFs.rmSync(realPath.join(tmpHome, '.projectachilles'), { recursive: true, force: true });
  });
  afterAll(() => {
    for (const name of ENV) delete process.env[name];
    realFs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('is off and unconfigured on a fresh install', () => {
    const svc = new IntegrationsSettingsService();
    expect(svc.getRunReadingsSettings()).toBeNull();
    expect(svc.getRunReadingsSettingsMasked()).toEqual({
      configured: false, env_configured: false, enabled: false, provider: 'anthropic', model: 'claude-opus-5-5',
      api_key_set: false, batch: true, daily_limit: 300, enabled_at: null, saved_section: false, review: false,
    });
  });

  it('saving a key does not switch readings on', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveRunReadingsSettings({ api_key: KEY });
    expect(svc.getRunReadingsSettings()).toMatchObject({ enabled: false, configured: true, api_key: KEY, model: 'claude-opus-5-5', batch: true, daily_limit: 300 });
    expect(svc.getRunReadingsSettings()!.enabled_at).toBeUndefined();
  });

  it('stores the key encrypted, mode 600, and never returns it masked', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveRunReadingsSettings({ api_key: KEY, enabled: true });
    const raw = realFs.readFileSync(FILE, 'utf8');
    expect(raw).not.toContain(KEY);
    expect(JSON.parse(raw).run_readings.api_key).toMatch(/^enc:/);
    expect(realFs.statSync(FILE).mode & 0o777).toBe(0o600);
    const masked = svc.getRunReadingsSettingsMasked();
    expect(JSON.stringify(masked)).not.toContain(KEY);
    expect(masked).toMatchObject({ configured: true, enabled: true, api_key_set: true });
  });

  it('refuses to be set up or switched on without a key', () => {
    const svc = new IntegrationsSettingsService();
    expect(() => svc.saveRunReadingsSettings({ enabled: true })).toThrow(/API key is required/);
    expect(realFs.existsSync(FILE)).toBe(false);
  });

  it('keeps the saved key on a partial update', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveRunReadingsSettings({ api_key: KEY });
    svc.saveRunReadingsSettings({ model: 'claude-sonnet-5-5', daily_limit: 50, batch: false });
    expect(svc.getRunReadingsSettings()).toMatchObject({ api_key: KEY, model: 'claude-sonnet-5-5', daily_limit: 50, batch: false, enabled: false });
  });

  it('refuses a model that is not a model id', () => {
    const svc = new IntegrationsSettingsService();
    expect(() => svc.saveRunReadingsSettings({ api_key: KEY, model: 'gpt-4 ; rm -rf' })).toThrow(/model id/);
  });

  it('records when readings were switched on, keeps it while they stay on, and renews it when switched on again', async () => {
    const svc = new IntegrationsSettingsService();
    svc.saveRunReadingsSettings({ api_key: KEY, enabled: true });
    const first = svc.getRunReadingsSettings()!.enabled_at!;
    expect(Date.parse(first)).toBeGreaterThan(Date.now() - 5_000);
    svc.saveRunReadingsSettings({ daily_limit: 10 });
    expect(svc.getRunReadingsSettings()!.enabled_at).toBe(first);
    svc.saveRunReadingsSettings({ enabled: false });
    expect(svc.getRunReadingsSettings()!.enabled_at).toBeUndefined();
    await new Promise((r) => setTimeout(r, 5));
    svc.saveRunReadingsSettings({ enabled: true });
    expect(Date.parse(svc.getRunReadingsSettings()!.enabled_at!)).toBeGreaterThan(Date.parse(first));
  });

  it('shows proposals to reviewers only when told to, apart from the readings switch, and keeps the choice on a partial update', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveRunReadingsSettings({ api_key: KEY, enabled: true });
    expect(svc.getRunReadingsSettingsMasked().review).toBe(false);
    svc.saveRunReadingsSettings({ review: true, enabled: false });
    expect(svc.getRunReadingsSettingsMasked()).toMatchObject({ review: true, enabled: false });
    svc.saveRunReadingsSettings({ daily_limit: 10 });
    expect(svc.getRunReadingsSettingsMasked().review).toBe(true);
    svc.saveRunReadingsSettings({ review: false });
    expect(svc.getRunReadingsSettingsMasked().review).toBe(false);
  });

  it('bounds the daily limit', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveRunReadingsSettings({ api_key: KEY, daily_limit: 9_999_999 });
    expect(svc.getRunReadingsSettings()!.daily_limit).toBe(5_000);
  });

  it('is deployment-wide: an organization reads and writes the same section', () => {
    new IntegrationsSettingsService('org_a').saveRunReadingsSettings({ api_key: KEY });
    expect(JSON.parse(realFs.readFileSync(FILE, 'utf8')).orgs).toBeUndefined();
    expect(new IntegrationsSettingsService('org_b').getRunReadingsSettings()).toMatchObject({ api_key: KEY });
  });

  it('leaves the other integrations in the file alone', () => {
    const svc = new IntegrationsSettingsService();
    svc.saveSophosSettings({ client_id: '11111111-2222-3333-4444-555555555555', client_secret: 'sophos-secret-0123456789' });
    svc.saveRunReadingsSettings({ api_key: KEY });
    expect(svc.isSophosConfigured()).toBe(true);
    svc.deleteRunReadingsSettings();
    expect(svc.getRunReadingsSettings()).toBeNull();
    expect(svc.isSophosConfigured()).toBe(true);
  });

  it('refuses to write over a settings file it cannot read', () => {
    realFs.mkdirSync(realPath.dirname(FILE), { recursive: true });
    realFs.writeFileSync(FILE, '{ not json');
    expect(() => new IntegrationsSettingsService().saveRunReadingsSettings({ api_key: KEY })).toThrow(/Refusing to overwrite/);
    expect(realFs.readFileSync(FILE, 'utf8')).toBe('{ not json');
  });

  describe('from the environment', () => {
    it('a key alone configures readings but does not switch them on', () => {
      process.env.RUN_READINGS_API_KEY = KEY;
      const svc = new IntegrationsSettingsService();
      expect(svc.getRunReadingsSettings()).toMatchObject({ configured: true, enabled: false, api_key: KEY, model: 'claude-opus-5-5', batch: true, daily_limit: 300 });
      expect(svc.getRunReadingsSettingsMasked()).toMatchObject({ env_configured: true, configured: true, enabled: false, api_key_set: true });
    });

    it('reads the switch, the model, the batch choice and the limit', () => {
      Object.assign(process.env, {
        RUN_READINGS_API_KEY: KEY, RUN_READINGS_ENABLED: 'true', RUN_READINGS_MODEL: 'claude-sonnet-5-5',
        RUN_READINGS_BATCH: 'false', RUN_READINGS_DAILY_LIMIT: '40',
      });
      expect(new IntegrationsSettingsService().getRunReadingsSettings()).toMatchObject({ enabled: true, model: 'claude-sonnet-5-5', batch: false, daily_limit: 40 });
    });

    it('falls back to the defaults on a model or limit it cannot use', () => {
      Object.assign(process.env, { RUN_READINGS_API_KEY: KEY, RUN_READINGS_MODEL: 'not a model', RUN_READINGS_DAILY_LIMIT: 'lots' });
      expect(new IntegrationsSettingsService().getRunReadingsSettings()).toMatchObject({ model: 'claude-opus-5-5', daily_limit: 300 });
    });

    it('shows proposals only with RUN_READINGS_REVIEW=true, whatever the card saved', () => {
      const svc = new IntegrationsSettingsService();
      svc.saveRunReadingsSettings({ api_key: 'sk-saved-key-0123456789abcdef0123456789', review: true });
      process.env.RUN_READINGS_API_KEY = KEY;
      expect(svc.getRunReadingsSettingsMasked().review).toBe(false);
      process.env.RUN_READINGS_REVIEW = 'true';
      expect(svc.getRunReadingsSettingsMasked().review).toBe(true);
    });

    it('a switch with no key is nothing', () => {
      process.env.RUN_READINGS_ENABLED = 'true';
      expect(new IntegrationsSettingsService().getRunReadingsSettings()).toBeNull();
    });

    it('comes before a section saved on the card: RUN_READINGS_ENABLED=false switches readings off', () => {
      const svc = new IntegrationsSettingsService();
      svc.saveRunReadingsSettings({ api_key: 'sk-saved-key-0123456789abcdef0123456789', enabled: true, model: 'claude-sonnet-5-5', daily_limit: 900 });
      expect(svc.getRunReadingsSettings()).toMatchObject({ enabled: true });
      Object.assign(process.env, { RUN_READINGS_API_KEY: KEY, RUN_READINGS_ENABLED: 'false' });
      // Nothing of the saved section is in use: not its switch, its key, its model or its limit.
      expect(svc.getRunReadingsSettings()).toEqual({
        enabled: false, provider: 'anthropic', model: 'claude-opus-5-5', api_key: KEY, configured: true, batch: true, daily_limit: 300, review: false,
      });
      expect(svc.getRunReadingsSettingsMasked()).toMatchObject({ env_configured: true, enabled: false, enabled_at: null, saved_section: true });
    });

    it('lets the saved section be removed, so it cannot come back into use when the variables are removed', () => {
      const svc = new IntegrationsSettingsService();
      svc.saveRunReadingsSettings({ api_key: 'sk-saved-key-0123456789abcdef0123456789', enabled: true });
      process.env.RUN_READINGS_API_KEY = KEY;
      svc.deleteRunReadingsSettings();
      expect(svc.getRunReadingsSettingsMasked()).toMatchObject({ env_configured: true, configured: true, saved_section: false });
      delete process.env.RUN_READINGS_API_KEY;
      expect(svc.getRunReadingsSettings()).toBeNull();
    });
  });
});
