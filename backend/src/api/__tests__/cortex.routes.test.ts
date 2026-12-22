import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realOs from 'os';
import { inspect } from 'util';

// Real settings, client and sync service against a temp HOME; only sign-in,
// DNS, Elasticsearch and the Cortex HTTP API (fetch) are mocked.
const tmpHome = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'cortex-routes-'));
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const overrides = { homedir: () => tmpHome };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const auth = vi.hoisted(() => ({ signedIn: true, permissions: new Set<string>() }));
vi.mock('../../middleware/clerk.middleware.js', async () => {
  const { AppError } = await vi.importActual<typeof import('../../middleware/error.middleware.js')>('../../middleware/error.middleware.js');
  type Next = (err?: unknown) => void;
  return {
    requireClerkAuth: () => (_req: unknown, _res: unknown, next: Next) =>
      next(auth.signedIn ? undefined : new AppError('Unauthorized', 401)),
    requirePermission: (permission: string) => (_req: unknown, _res: unknown, next: Next) =>
      next(auth.permissions.has(permission) ? undefined : new AppError(`Missing ${permission}`, 403)),
  };
});

const mockSsrf = vi.fn();
vi.mock('../../middleware/urlValidation.js', () => ({ validateUrlForSSRF: (...a: unknown[]) => mockSsrf(...a) }));

const ES_READY = { status: 'ready', checked_at: '2026-12-22T00:00:00.000Z', privileges_checked: true, missing: [], recommended: [] };
const mockPrepareEdrEs = vi.fn();
vi.mock('../../services/edr/es-readiness.js', () => ({ prepareEdrEs: (...a: unknown[]) => mockPrepareEdrEs(...a) }));

vi.mock('../../services/analytics/settings.js', () => ({
  SettingsService: class { getSettings = () => ({ configured: true, indexPattern: 'achilles-results-*' }); },
}));
vi.mock('../../services/analytics/client.js', () => ({ createEsClient: () => ({}) }));
const mockEnsureIndex = vi.fn();
vi.mock('../../services/cortex/index-management.js', () => ({
  CORTEX_INDEX: 'achilles-cortex',
  ensureCortexIndex: () => mockEnsureIndex(),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const { default: routes, cortexSyncService } = await import('../cortex.routes.js');
const { errorHandler } = await import('../../middleware/error.middleware.js');
const { __resetCortexRateLimitersForTests } = await import('../../services/cortex/cortex-client.js');
const { IntegrationsSettingsService } = await import('../../services/integrations/settings.js');

const BASE = '/api/integrations/cortex';
const HOST = 'api-example.xdr.eu.paloaltonetworks.com';
const URL_STORED = `https://${HOST}`;
const URL_OTHER = 'https://api-other-example.xdr.eu.paloaltonetworks.com';
const KEY = 'route-test-key-0123456789abcdefghijkl';
const OTHER_KEY = 'another-test-key-0123456789abcdefghij';
const ENV = { CORTEX_API_URL: URL_STORED, CORTEX_API_KEY_ID: '7', CORTEX_API_KEY: KEY };

function app() {
  const a = express();
  a.use(express.json());
  a.use(BASE, routes);
  a.use(errorHandler);
  return a;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const save = (extra: Record<string, unknown> = {}) =>
  request(app()).post(BASE).send({ api_url: URL_STORED, api_key_id: '7', api_key: KEY, ...extra });
const testConnection = (body: Record<string, unknown> = {}) => request(app()).post(`${BASE}/test`).send(body);

/** Headers and URLs of every call that reached Cortex. */
const calls = () => mockFetch.mock.calls.map(([url, init]) => ({
  host: new URL(String(url)).hostname,
  headers: (init as { headers: Record<string, string> }).headers,
}));

const cortexAnswers = () => mockFetch.mockImplementation(async (url: unknown) =>
  String(url).includes('/alerts/')
    ? json({ reply: { total_count: 4, alerts: [] } })
    : json({ reply: { total_count: 9, endpoints: [] } }));

/** Everything printed during a test, objects in full, to look for the keys in. */
let printed: string[];

describe('Cortex XDR routes', () => {
  const stubSync = () => vi.spyOn(cortexSyncService, 'syncAll').mockResolvedValue({ timestamp: 'now' });
  let syncAll: ReturnType<typeof stubSync>;

  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_SECRET', 'test-encryption-secret-that-is-at-least-32-chars-long');
    for (const name of [...Object.keys(ENV), 'CORTEX_API_KEY_TYPE', 'CORTEX_PERMISSION_MODE', 'CORTEX_LABEL', 'REQUIRE_ORG_ISOLATION']) {
      vi.stubEnv(name, undefined);
    }
    realFs.rmSync(realPath.join(tmpHome, '.projectachilles'), { recursive: true, force: true });
    auth.signedIn = true;
    auth.permissions = new Set(['integrations:read', 'integrations:write']);
    mockFetch.mockReset();
    mockSsrf.mockReset().mockResolvedValue(undefined);
    mockEnsureIndex.mockReset().mockResolvedValue(undefined);
    mockPrepareEdrEs.mockReset().mockResolvedValue(ES_READY);
    __resetCortexRateLimitersForTests();
    printed = [];
    for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        printed.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: null, breakLength: Infinity, showHidden: true }))).join(' '));
      });
    }
    syncAll = stubSync();
  });

  afterEach(() => {
    // Undone first, so that a key found here does not fail the next tests too.
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const key of [KEY, OTHER_KEY]) expect(printed.join('\n')).not.toContain(key);
  });

  describe('access', () => {
    const ROUTES = [
      ['get', '/', 'integrations:read'],
      ['get', '/sync/status', 'integrations:read'],
      ['post', '/', 'integrations:write'],
      ['delete', '/', 'integrations:write'],
      ['post', '/test', 'integrations:write'],
      ['post', '/sync', 'integrations:write'],
    ] as const;

    it.each(ROUTES)('%s %s needs %s', async (method, path, permission) => {
      auth.permissions.delete(permission);
      const res = await request(app())[method](BASE + path).send({});
      expect(res.status).toBe(403);
      expect(res.body.error).toBe(`Missing ${permission}`);
    });

    it.each(ROUTES)('%s %s needs a signed-in user', async (method, path) => {
      auth.signedIn = false;
      expect((await request(app())[method](BASE + path).send({})).status).toBe(401);
    });

    it('refuses every write with REQUIRE_ORG_ISOLATION=true, and still reads', async () => {
      await save();
      syncAll.mockClear();
      vi.stubEnv('REQUIRE_ORG_ISOLATION', 'true');
      for (const [method, path, permission] of ROUTES) {
        const res = await request(app())[method](BASE + path).send({});
        expect(res.status, `${method} ${path}`).toBe(permission === 'integrations:write' ? 403 : 200);
      }
      expect(syncAll).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
      expect(new IntegrationsSettingsService().isCortexConfigured()).toBe(true);
    });
  });

  describe('settings', () => {
    it('GET / answers unconfigured, then the settings without the key', async () => {
      expect((await request(app()).get(BASE)).body).toEqual({ configured: false, env_configured: false });
      await save({ label: 'Main', permission_mode: 'response' });
      const res = await request(app()).get(BASE);
      expect(res.body).toEqual({
        configured: true, env_configured: false, api_url: URL_STORED, api_key_id: '7', api_key_set: true,
        key_type: 'advanced', permission_mode: 'response', label: 'Main',
        poll_interval_minutes: 5, backfill_days: 30, auto_resolve_mode: 'disabled',
      });
    });

    it.each([
      ['the URL', { api_url: undefined }],
      ['the key ID', { api_key_id: undefined }],
      ['the key', { api_key: undefined }],
    ])('the first save needs %s', async (_name, without) => {
      const res = await save(without);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/api_url, api_key_id and api_key are required/);
      expect(syncAll).not.toHaveBeenCalled();
      expect(new IntegrationsSettingsService().isCortexConfigured()).toBe(false);
    });

    it('a save prepares Elasticsearch, starts a sync, and says nothing about writing to Cortex', async () => {
      const res = await save({ permission_mode: 'response' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, elasticsearch: ES_READY });
      expect(mockPrepareEdrEs).toHaveBeenCalledWith('cortex');
      expect(syncAll).toHaveBeenCalledTimes(1);
      expect((await request(app()).post(BASE).send({ label: 'Renamed' })).status).toBe(200);
      expect(new IntegrationsSettingsService().getCortexCredentials()?.api_key).toBe(KEY);
    });

    it('stores the normalized URL, and checks that one for SSRF', async () => {
      await save({ api_url: 'https://EXAMPLE.xdr.eu.paloaltonetworks.com/' });
      expect(mockSsrf).toHaveBeenCalledWith(URL_STORED);
      expect((await request(app()).get(BASE)).body.api_url).toBe(URL_STORED);
    });

    it('refuses a host that is not Cortex, and one that fails the SSRF check', async () => {
      const foreign = await save({ api_url: 'https://example.com' });
      expect(foreign.status).toBe(400);
      expect(foreign.body.error).toMatch(/paloaltonetworks\.com/);
      mockSsrf.mockRejectedValue(new Error('URL hostname resolves to a private or reserved IP address'));
      const internal = await save();
      expect(internal.status).toBe(400);
      expect(internal.body.error).toMatch(/private/);
      expect(new IntegrationsSettingsService().isCortexConfigured()).toBe(false);
    });

    it.each([
      ['another host', { api_url: URL_OTHER }],
      ['another key ID', { api_key_id: '8' }],
    ])('never pairs the stored key with %s', async (_name, change) => {
      await save();
      syncAll.mockClear();
      const res = await request(app()).post(BASE).send(change);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Enter the API key/);
      expect(syncAll).not.toHaveBeenCalled();
      expect(new IntegrationsSettingsService().getCortexCredentials()).toMatchObject({ api_url: URL_STORED, api_key_id: '7' });
      expect((await request(app()).post(BASE).send({ ...change, api_key: OTHER_KEY })).status).toBe(200);
    });

    it.each([
      [{ backfill_days: 91 }], [{ backfill_days: 0 }], [{ poll_interval_minutes: 0 }],
      [{ key_type: 'other' }], [{ permission_mode: 'write' }], [{ api_key: `${KEY} with spaces` }], [{ api_key_id: '7\n8' }],
    ])('refuses invalid input %#', async (bad) => {
      const res = await save(bad);
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(KEY);
      expect(new IntegrationsSettingsService().isCortexConfigured()).toBe(false);
    });

    it('refuses to save or delete while env credentials are set', async () => {
      for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
      const saved = await save();
      expect(saved.status).toBe(400);
      expect(saved.body.error).toMatch(/environment variables/);
      const deleted = await request(app()).delete(BASE);
      expect(deleted.status).toBe(400);
      expect(deleted.body.error).toMatch(/environment variables/);
      expect(syncAll).not.toHaveBeenCalled();
      expect((await request(app()).get(BASE)).body).toMatchObject({ configured: true, env_configured: true });
    });

    it('DELETE / removes the stored settings', async () => {
      await save();
      expect((await request(app()).delete(BASE)).body).toEqual({ success: true });
      expect((await request(app()).get(BASE)).body.configured).toBe(false);
    });
  });

  describe('POST /test', () => {
    it('uses the stored key for the stored host and key ID, and reports each read', async () => {
      await save();
      cortexAnswers();
      // A console URL of the same tenant is the same host once normalized.
      for (const body of [{}, { api_url: `https://${HOST.slice(4)}`, api_key_id: '7' }]) {
        const res = await testConnection(body);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          success: true,
          message: expect.stringContaining('Connected to Cortex XDR'),
          alerts: { ok: true, detail: expect.stringContaining('4 alert(s)') },
          endpoints: { ok: true, detail: '9 endpoint(s) visible' },
        });
      }
      expect(calls().every((c) => c.host === HOST)).toBe(true);
      expect(mockSsrf).toHaveBeenLastCalledWith(URL_STORED);
    });

    it.each([
      ['another host', { api_url: URL_OTHER }],
      ['another key ID', { api_key_id: '8' }],
    ])('answers 400 without a key for %s, before any call', async (_name, body) => {
      await save();
      mockSsrf.mockClear();
      const res = await testConnection(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Enter the API key/);
      expect(mockSsrf).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('answers 400 with nothing stored and something missing', async () => {
      for (const body of [{}, { api_url: URL_STORED, api_key_id: '7' }, { api_url: URL_STORED, api_key: KEY }, { api_key_id: '7', api_key: KEY }]) {
        const res = await testConnection(body);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/required/);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('sends a submitted key, not the stored one, to another host', async () => {
      await save({ key_type: 'standard' });
      cortexAnswers();
      expect((await testConnection({ api_url: URL_OTHER, api_key: OTHER_KEY })).body.success).toBe(true);
      expect(calls().map((c) => c.headers.Authorization)).toEqual([OTHER_KEY, OTHER_KEY]);
    });

    it('uses the submitted key type, else the stored one', async () => {
      await save({ key_type: 'standard' });
      cortexAnswers();
      await testConnection();
      expect(calls()[0].headers).not.toHaveProperty('x-xdr-nonce');
      mockFetch.mockClear();
      await testConnection({ key_type: 'advanced' });
      expect(calls()[0].headers).toHaveProperty('x-xdr-nonce');
    });

    it.each([401, 403])('a %i from Cortex is a failed test, not the console refusing the caller', async (status) => {
      await save({ key_type: 'standard' });
      mockFetch.mockImplementation(async () => json({ reply: { err_msg: `refused ${KEY}` } }, status));
      const res = await testConnection();
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: false, alerts: { ok: false }, endpoints: { ok: false } });
      expect(res.body.error).toContain(`HTTP ${status}`);
      expect(res.text).not.toContain(KEY);
    });

    it('answers 400 for a refused host, before any call to it', async () => {
      const body = { api_url: 'https://example.com', api_key_id: '7', api_key: KEY };
      expect((await testConnection(body)).status).toBe(400);
      mockSsrf.mockRejectedValue(new Error('URL hostname resolves to a private or reserved IP address'));
      expect((await testConnection({ ...body, api_url: URL_STORED })).status).toBe(400);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('answers 400 for env credentials that cannot be sent', async () => {
      for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
      vi.stubEnv('CORTEX_API_KEY', `${KEY} x`);
      const res = await testConnection();
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(KEY);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('sync', () => {
    it('answers 400 when not configured', async () => {
      expect((await request(app()).post(`${BASE}/sync`).send({})).status).toBe(400);
      expect(syncAll).not.toHaveBeenCalled();
    });

    it('answers 202 at once; only reset clears the checkpoint', async () => {
      await save();
      syncAll.mockClear();
      const checkpoint = () => new IntegrationsSettingsService().getCortexSyncState().last_alert_sync;
      new IntegrationsSettingsService().saveCortexSyncState({ last_alert_sync: '2026-12-22T00:00:00.000Z' });

      const res = await request(app()).post(`${BASE}/sync`).send({});
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ success: true, data: { started: true, inProgress: true } });
      expect(checkpoint()).toBe('2026-12-22T00:00:00.000Z');

      expect((await request(app()).post(`${BASE}/sync`).send({ reset: true })).status).toBe(202);
      expect(checkpoint()).toBeUndefined();
      expect(syncAll).toHaveBeenCalledTimes(2);
    });

    it('returns the status as the sync service gives it', async () => {
      const status = {
        lastAlertSync: '2026-12-22T00:00:00.000Z', late_alerts_limited: true, skippedAlerts: 3, duplicateAlerts: 2,
        duplicateAlertsAt: '2026-12-21T00:00:00.000Z',
        lastSyncResult: null, lastAttemptAt: '2026-12-22T00:05:00.000Z',
        lastError: { stage: 'alerts' as const, message: 'x', at: '2026-12-22T00:05:01.000Z' }, inProgress: false,
      };
      vi.spyOn(cortexSyncService, 'getSyncStatus').mockReturnValue(status);
      expect((await request(app()).get(`${BASE}/sync/status`)).body).toEqual(status);
    });

    // The lock, the reset count and isDue live in the instance, so the tick in
    // server.ts has to use the one the routes use.
    it('a sync started by the route holds the lock of the exported instance', async () => {
      await save();
      syncAll.mockRestore();
      const reset = vi.spyOn(cortexSyncService, 'resetCheckpoints');
      let fail: (err: Error) => void = () => {};
      mockEnsureIndex.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
      expect(cortexSyncService.isDue()).toBe(true);

      expect((await request(app()).post(`${BASE}/sync`).send({})).body.data.started).toBe(true);
      expect(cortexSyncService.isDue()).toBe(false);
      expect(cortexSyncService.getSyncStatus().inProgress).toBe(true);
      const second = await request(app()).post(`${BASE}/sync`).send({ reset: true });
      expect(second.status).toBe(202);
      expect(second.body).toEqual({ success: true, data: { started: false, inProgress: true } });
      expect(reset).not.toHaveBeenCalled();

      fail(new Error('index refused'));
      await vi.waitFor(() => expect(cortexSyncService.getSyncStatus().inProgress).toBe(false));
      expect((await request(app()).get(`${BASE}/sync/status`)).body.lastError).toMatchObject({ stage: 'setup', message: 'index refused' });
      expect(mockEnsureIndex).toHaveBeenCalledTimes(1);
    });
  });
});

// server.ts cannot be imported in a test (it starts the server), so its wiring
// is checked in the source.
describe('Cortex XDR wiring', () => {
  const read = (path: string) => realFs.readFileSync(new URL(path, import.meta.url), 'utf8');
  const server = read('../../server.ts');

  it('mounts the integration routes before the general integrations router', () => {
    const own = server.indexOf("app.use('/api/integrations/cortex', cortexRoutes)");
    expect(own).toBeGreaterThan(-1);
    expect(own).toBeLessThan(server.indexOf("app.use('/api/integrations', integrationsRoutes)"));
    expect(server).toContain("app.use('/api/analytics/cortex', cortexAnalyticsRoutes)");
  });

  it('the background tick uses the sync service of the routes, and stops at shutdown', () => {
    expect(server).toMatch(/import cortexRoutes, \{ cortexSyncService \} from '\.\/api\/cortex\.routes\.js'/);
    expect(server).not.toContain('new CortexSyncService');
    expect(server).toContain('cortexSyncService.isDue()');
    expect(server).toContain('cortexSyncService.syncAll().catch(logCortexError)');
    expect(server).toContain('clearInterval(cortexInterval)');
  });

  it('is offered by this backend and not by the serverless one', () => {
    expect(server).toMatch(/cortex: true,/);
    expect(read('../../../../backend-serverless/src/app.ts')).toMatch(/cortex: false,/);
  });
});
