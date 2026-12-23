import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CortexClient,
  CortexApiError,
  CortexPermissionError,
  CortexWriteStoppedError,
  normalizeCortexApiUrl,
  __resetCortexRateLimitersForTests,
} from '../cortex-client.js';
import type { CortexCredentials } from '../../../types/cortex.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const KEY = 'test-key/0123456789+abcdefghijklmnopqrstuvwxyz';
const BASE = 'https://api-example.xdr.eu.paloaltonetworks.com';
const V2 = '/public_api/v2/alerts/get_alerts_multi_events';
const V1 = '/public_api/v1/alerts/get_alerts_multi_events';
const ENDPOINTS = '/public_api/v1/endpoints/get_endpoint';
const PROFILES = '/public_api/v1/endpoints/get_profiles';
const DISABLED_RULES = '/public_api/v1/disable_prevention/fetch';
const EXCEPTIONS = '/public_api/v1/legacy_exceptions/fetch';
const UPDATE = '/public_api/v1/alerts/update_alerts';
const WINDOW = { from: 1_000, to: 2_000, field: 'server_creation_time', offset: 0 } as const;

function creds(overrides: Partial<CortexCredentials> = {}): CortexCredentials {
  return { api_url: BASE, api_key_id: '7', api_key: KEY, key_type: 'advanced', permission_mode: 'read_only', ...overrides };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const alertsReply = (alerts: unknown[] = [], total = alerts.length) => jsonResponse({ reply: { total_count: total, alerts } });
const endpointsReply = (endpoints: unknown[] = [], total = endpoints.length) =>
  jsonResponse({ reply: { total_count: total, endpoints } });

const sentHeaders = (call: number) => mockFetch.mock.calls[call][1].headers as Record<string, string>;
const sentBody = (call: number) => JSON.parse(mockFetch.mock.calls[call][1].body as string);
const sentPath = (call: number) => new URL(mockFetch.mock.calls[call][0] as string).pathname;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Run every pending timer (pacing, back-off) until the call settles. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  const done = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  const outcome = await done;
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

const failure = (promise: Promise<unknown>): Promise<CortexApiError> =>
  settle(promise).then(
    () => { throw new Error('expected the call to fail'); },
    (err: CortexApiError) => err,
  );

beforeEach(() => {
  mockFetch.mockReset();
  __resetCortexRateLimitersForTests();
  vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('normalizeCortexApiUrl', () => {
  it('accepts an API host, lower-cased and without a trailing slash', () => {
    expect(normalizeCortexApiUrl(' https://API-Example.xdr.eu.paloaltonetworks.com/ ')).toBe(BASE);
  });

  it('adds the api- prefix to a console host', () => {
    expect(normalizeCortexApiUrl('https://example.xdr.eu.paloaltonetworks.com')).toBe(BASE);
  });

  it.each([
    ['http://api-example.paloaltonetworks.com', /https/],
    ['https://api-example.paloaltonetworks.com:8443', /port/],
    ['https://api-example.paloaltonetworks.com/public_api', /bare/],
    ['https://api-example.paloaltonetworks.com/?a=1', /bare/],
    ['https://user:pw@api-example.paloaltonetworks.com', /credentials/],
    ['https://evil-paloaltonetworks.com', /paloaltonetworks\.com host/],
    ['https://api-x.paloaltonetworks.com.evil.io', /paloaltonetworks\.com host/],
    ['https://paloaltonetworks.com', /paloaltonetworks\.com host/],
    ['https://api-a_b.paloaltonetworks.com', /paloaltonetworks\.com host/],
    ['not a url', /Invalid/],
  ])('refuses %s', (url, message) => {
    expect(() => normalizeCortexApiUrl(url)).toThrow(message);
  });
});

describe('CortexClient', () => {
  describe('construction', () => {
    it.each([
      ['api_key', { api_key: '' }],
      ['api_key_id', { api_key_id: '' }],
    ])('requires %s', (_name, overrides) => {
      expect(() => new CortexClient(creds(overrides))).toThrow(/required/);
    });

    it('refuses a key that could not be sent as a header, without quoting it', () => {
      let message = '';
      try {
        new CortexClient(creds({ api_key: 'abc\ndef-secret' }));
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/API key/);
      expect(message).not.toContain('def-secret');
    });
  });

  describe('authentication headers', () => {
    it('sends a standard key as it is', async () => {
      mockFetch.mockResolvedValueOnce(alertsReply());
      await settle(new CortexClient(creds({ key_type: 'standard' })).searchAlerts(WINDOW));

      expect(sentHeaders(0).Authorization).toBe(KEY);
      expect(sentHeaders(0)['x-xdr-auth-id']).toBe('7');
      expect(sentHeaders(0)).not.toHaveProperty('x-xdr-nonce');
      expect(sentHeaders(0)).not.toHaveProperty('x-xdr-timestamp');
    });

    it('signs an advanced key with a 64-character nonce and the time in ms', async () => {
      mockFetch.mockResolvedValueOnce(alertsReply());
      await settle(new CortexClient(creds()).searchAlerts(WINDOW));

      const headers = sentHeaders(0);
      expect(headers['x-xdr-nonce']).toMatch(/^[A-Za-z0-9]{64}$/);
      expect(headers['x-xdr-timestamp']).toBe(String(Date.parse('2026-01-01T00:00:00Z')));
      expect(headers.Authorization).toBe(sha256(KEY + headers['x-xdr-nonce'] + headers['x-xdr-timestamp']));
      expect(headers['x-xdr-auth-id']).toBe('7');
      expect(JSON.stringify(headers)).not.toContain(KEY);
    });

    it('signs again, with a fresh nonce, on every retry', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}, 429)).mockResolvedValueOnce(alertsReply());
      await settle(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(sentHeaders(1)['x-xdr-nonce']).not.toBe(sentHeaders(0)['x-xdr-nonce']);
      expect(Number(sentHeaders(1)['x-xdr-timestamp'])).toBeGreaterThan(Number(sentHeaders(0)['x-xdr-timestamp']));
      expect(sentHeaders(1).Authorization).toBe(
        sha256(KEY + sentHeaders(1)['x-xdr-nonce'] + sentHeaders(1)['x-xdr-timestamp']),
      );
    });
  });

  describe('read paths', () => {
    it('reaches only the six read paths, each with POST', async () => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url.endsWith(PROFILES)) return jsonResponse({ reply: [] });
        if (url.endsWith(DISABLED_RULES) || url.endsWith(EXCEPTIONS)) return jsonResponse({ reply: { total_count: 0, data: [] } });
        return url.endsWith(ENDPOINTS) ? endpointsReply() : alertsReply();
      });
      const client = new CortexClient(creds());
      await settle((async () => {
        await client.searchAlerts(WINDOW);
        await client.searchAlerts(WINDOW, 'v1');
        await client.getAlertsByIds(['1']);
        await client.getAlertsByIds(['1'], 'v1');
        await client.listEndpoints(0);
        await client.listPreventionProfiles();
        await client.listDisabledPreventionRules(0);
        await client.listLegacyExceptions(0);
        await client.testConnection();
      })());

      expect(new Set(mockFetch.mock.calls.map((_c, i) => sentPath(i)))).toEqual(new Set([V2, V1, ENDPOINTS, PROFILES, DISABLED_RULES, EXCEPTIONS]));
      for (const [url, init] of mockFetch.mock.calls) {
        expect(url.startsWith(`${BASE}/public_api/`)).toBe(true);
        expect(init.method).toBe('POST');
      }
    });

    it.each([
      '/public_api/v1/alerts/update_alerts',
      '/public_api/v1/endpoints/isolate',
      `${V2}/../update_alerts`,
    ])('refuses %s before it reaches the network', async (path) => {
      const client = new CortexClient(creds()) as unknown as { request(p: string, data: unknown): Promise<unknown> };
      await expect(client.request(path, {})).rejects.toThrow(/Refusing/);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('request bodies and replies', () => {
    it('asks for a page of alerts in a time window, oldest first', async () => {
      mockFetch.mockResolvedValueOnce(alertsReply([{ alert_id: '1' }], 250));
      const res = await settle(new CortexClient(creds()).searchAlerts({ ...WINDOW, field: 'creation_time', offset: 200 }));

      expect(res).toEqual({ alerts: [{ alert_id: '1' }], total: 250 });
      expect(sentPath(0)).toBe(V2);
      expect(sentBody(0)).toEqual({
        request_data: {
          filters: [
            { field: 'creation_time', operator: 'gte', value: 1_000 },
            { field: 'creation_time', operator: 'lte', value: 2_000 },
          ],
          search_from: 200,
          search_to: 300,
          sort: { field: 'creation_time', keyword: 'asc' },
        },
      });
    });

    it('asks for alerts by id', async () => {
      mockFetch.mockResolvedValueOnce(alertsReply([{ alert_id: '5' }]));
      const res = await settle(new CortexClient(creds()).getAlertsByIds(['5', '6'], 'v1'));

      expect(res).toEqual([{ alert_id: '5' }]);
      expect(sentPath(0)).toBe(V1);
      expect(sentBody(0).request_data.filters).toEqual([{ field: 'alert_id_list', operator: 'in', value: ['5', '6'] }]);
    });

    it('an answer that says it left alerts out is an error', async () => {
      mockFetch.mockResolvedValueOnce(alertsReply([{ alert_id: '5' }], 2));
      const err = await failure(new CortexClient(creds()).getAlertsByIds(['5', '6']));
      expect(err.message).toMatch(/1 of 2/);
    });

    it('sends nothing for no ids, and refuses more than 100', async () => {
      const client = new CortexClient(creds());
      expect(await client.getAlertsByIds([])).toEqual([]);
      await expect(client.getAlertsByIds(Array.from({ length: 101 }, (_v, i) => String(i)))).rejects.toThrow(/at most 100/);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('endpoints are sorted by endpoint_id', async () => {
      mockFetch.mockResolvedValueOnce(endpointsReply([{ endpoint_name: 'WIN-HOST-01' }], 101));
      const res = await settle(new CortexClient(creds()).listEndpoints(100));

      expect(res).toEqual({ endpoints: [{ endpoint_name: 'WIN-HOST-01' }], total: 101 });
      expect(sentPath(0)).toBe(ENDPOINTS);
      expect(sentBody(0)).toEqual({
        request_data: { search_from: 100, search_to: 200, sort: { field: 'endpoint_id', keyword: 'ASC' } },
      });
    });

    it('profiles: returns the array in reply', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ reply: [{ name: 'example' }] }));
      const res = await settle(new CortexClient(creds()).listPreventionProfiles());

      expect(res).toEqual([{ name: 'example' }]);
      expect(sentPath(0)).toBe(PROFILES);
      expect(sentBody(0)).toEqual({ request_data: { type: 'prevention' } });
    });

    it.each([
      ['an object', { reply: { total_count: 0, profiles: [] } }],
      ['nothing', {}],
    ])('profiles: %s in reply is an error, not an empty list', async (_name, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(body));
      const err = await failure(new CortexClient(creds()).listPreventionProfiles());

      expect(err).toBeInstanceOf(CortexApiError);
      expect(err.statusCode).toBe(502);
      expect(err.message).toMatch(/unexpected reply/);
    });

    it('disabled prevention rules: pages with search_from and search_to', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ reply: { total_count: 101, data: [{ rule_id: 'example' }] } }));
      const res = await settle(new CortexClient(creds()).listDisabledPreventionRules(100));

      expect(res).toEqual({ rules: [{ rule_id: 'example' }], total: 101 });
      expect(sentPath(0)).toBe(DISABLED_RULES);
      expect(sentBody(0)).toEqual({ request_data: { search_from: 100, search_to: 200 } });
    });

    it.each([
      ['DATA and TOTAL_COUNT', { TOTAL_COUNT: 101, DATA: [{ name: 'example' }] }],
      ['data and total_count', { total_count: 101, data: [{ name: 'example' }] }],
    ])('legacy exceptions: reads %s', async (_name, reply) => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ reply }));
      const res = await settle(new CortexClient(creds()).listLegacyExceptions(100));

      expect(res).toEqual({ exceptions: [{ name: 'example' }], total: 101 });
      expect(sentPath(0)).toBe(EXCEPTIONS);
      expect(sentBody(0)).toEqual({ request_data: { search_from: 100, search_to: 200 } });
    });

    it.each([
      ['disabled prevention rules', (c: CortexClient) => c.listDisabledPreventionRules(0)],
      ['legacy exceptions', (c: CortexClient) => c.listLegacyExceptions(0)],
    ])('%s: a reply without a list is an error', async (_name, call) => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ reply: { total_count: 0 } }));
      const err = await failure(call(new CortexClient(creds())));

      expect(err).toBeInstanceOf(CortexApiError);
      expect(err.statusCode).toBe(502);
      expect(err.message).toMatch(/unexpected reply/);
    });

    it('legacy exceptions: the error names the documented spelling', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ reply: {} }));
      const err = await failure(new CortexClient(creds()).listLegacyExceptions(0));
      expect(err.message).toContain('no DATA list or TOTAL_COUNT');
    });

    it('does not fall back to v1 by itself', async () => {
      mockFetch.mockResolvedValue(jsonResponse({}, 404));
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(err.statusCode).toBe(404);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['no reply', {}],
      ['no list', { reply: { total_count: 0 } }],
      ['no total', { reply: { alerts: [] } }],
    ])('fails on a reply with %s instead of reading it as empty', async (_name, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(body));
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(err).toBeInstanceOf(CortexApiError);
      expect(err.message).toMatch(/unexpected reply/);
    });

    it('does not quote a body that is not JSON', async () => {
      mockFetch.mockResolvedValueOnce(new Response(`${KEY} is not json`, { status: 200 }));
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(err).toBeInstanceOf(CortexApiError);
      expect(err.message).toMatch(/not JSON/);
      expect(err.message).not.toContain(KEY.slice(0, 8));
    });
  });

  describe('retries, pacing and redirects', () => {
    it('retries a 429 after Retry-After', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}, 429, { 'Retry-After': '5' })).mockResolvedValueOnce(alertsReply());
      const pending = new CortexClient(creds()).searchAlerts(WINDOW);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ alerts: [], total: 0 });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('gives up on a 5xx after three retries, 1, 2 and 4 seconds apart', async () => {
      const at: number[] = [];
      const start = Date.now();
      mockFetch.mockImplementation(async () => {
        at.push(Date.now() - start);
        return new Response('boom', { status: 503 });
      });
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(err.statusCode).toBe(503);
      expect(at).toEqual([0, 1_000, 3_000, 7_000]);
    });

    it('waits 60 seconds at most, however long Retry-After asks for', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}, 429, { 'Retry-After': '86400' })).mockResolvedValueOnce(alertsReply());
      const pending = new CortexClient(creds()).searchAlerts(WINDOW);

      await vi.advanceTimersByTimeAsync(59_999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      await pending;
    });

    const networkError = () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    const timeoutError = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

    it.each([['a network error', networkError], ['a timeout', timeoutError]])('retries %s, signed again', async (_name, error) => {
      mockFetch.mockRejectedValueOnce(error()).mockResolvedValueOnce(alertsReply([], 3));
      await expect(settle(new CortexClient(creds()).searchAlerts(WINDOW))).resolves.toEqual({ alerts: [], total: 3 });
      expect(sentHeaders(1)['x-xdr-nonce']).not.toBe(sentHeaders(0)['x-xdr-nonce']);
    });

    it('gives up on a network error after three retries, 1, 2 and 4 seconds apart', async () => {
      const at: number[] = [];
      const start = Date.now();
      mockFetch.mockImplementation(async () => {
        at.push(Date.now() - start);
        throw networkError();
      });
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(at).toEqual([0, 1_000, 3_000, 7_000]);
      expect(err.message).toContain('ECONNRESET');
    });

    it('network errors and HTTP errors share one retry limit', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}, 503)).mockRejectedValueOnce(networkError())
        .mockResolvedValueOnce(jsonResponse({}, 429)).mockRejectedValueOnce(networkError()).mockResolvedValue(alertsReply());
      await failure(new CortexClient(creds()).searchAlerts(WINDOW));
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('says that a request timed out', async () => {
      mockFetch.mockImplementation(async () => { throw timeoutError(); });
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));
      expect(err.message).toMatch(/no complete answer within 30 seconds/);
    });

    /** A 200 whose body breaks off. */
    const brokenBody = () => new Response(new ReadableStream({ start(c) { c.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })); } }), { status: 200 });

    it('a body that breaks off is retried, and is not reported as "not JSON"', async () => {
      mockFetch.mockImplementationOnce(async () => brokenBody()).mockResolvedValueOnce(alertsReply([], 3));
      await expect(settle(new CortexClient(creds()).searchAlerts(WINDOW))).resolves.toEqual({ alerts: [], total: 3 });

      mockFetch.mockImplementation(async () => brokenBody());
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));
      expect(err.message).toContain('UND_ERR_SOCKET');
      expect(err.message).not.toMatch(/not JSON/);
    });

    it('pacing does not follow the wall clock', async () => {
      mockFetch.mockImplementation(async () => alertsReply());
      const client = new CortexClient(creds());
      await settle(Promise.all([1, 2, 3].map(() => client.searchAlerts(WINDOW))));
      __resetCortexRateLimitersForTests();
      mockFetch.mockClear();

      const pending = Promise.all([1, 2, 3].map(() => client.searchAlerts(WINDOW)));
      await vi.advanceTimersByTimeAsync(0);
      // The clock is set back an hour: the fourth request still waits one second.
      vi.setSystemTime(Date.now() - 3_600_000);
      const fourth = client.searchAlerts(WINDOW);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockFetch).toHaveBeenCalledTimes(4);
      await Promise.all([pending, fourth]);
    });

    it('does not retry another 4xx', async () => {
      mockFetch.mockResolvedValue(new Response('bad', { status: 400 }));
      await failure(new CortexClient(creds()).searchAlerts(WINDOW));
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('sends at most 3 requests a second, across clients of one tenant', async () => {
      const at: number[] = [];
      const start = Date.now();
      mockFetch.mockImplementation(async () => {
        at.push(Date.now() - start);
        return alertsReply();
      });
      const clients = [new CortexClient(creds()), new CortexClient(creds())];
      await settle(Promise.all(Array.from({ length: 7 }, (_v, i) => clients[i % 2].searchAlerts(WINDOW))));

      expect(at).toEqual([0, 0, 0, 1_000, 1_000, 1_000, 2_000]);
    });

    it('gives each attempt a 30 second timeout and never follows redirects', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      mockFetch.mockResolvedValueOnce(alertsReply());
      await settle(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(mockFetch.mock.calls[0][1].redirect).toBe('manual');
      expect(mockFetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
      timeout.mockRestore();
    });

    it.each([301, 302, 307, 308])('treats HTTP %i as an error without echoing the Location', async (status) => {
      mockFetch.mockResolvedValueOnce(new Response('', { status, headers: { Location: 'https://evil.example.com/x' } }));
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(err.statusCode).toBe(status);
      expect(err.message).toContain('redirect');
      expect(err.message).not.toContain('evil.example.com');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('treats an opaque redirect as an error', async () => {
      mockFetch.mockResolvedValueOnce({ type: 'opaqueredirect', status: 0, ok: false, text: async () => '', headers: new Headers() });
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));
      expect(err.message).toContain('redirect');
    });
  });

  describe('errors', () => {
    it.each(['standard', 'advanced'] as const)('redacts what a %s request sent from an echoed body', async (keyType) => {
      let sent: string[] = [];
      mockFetch.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) => {
        sent = [KEY, encodeURIComponent(KEY), init.headers.Authorization, init.headers['x-xdr-nonce']].filter(Boolean);
        // The first secret straddles the 300-character cut.
        return new Response('x'.repeat(290) + sent.join(' '), { status: 400 });
      });
      const short = await failure(new CortexClient(creds({ key_type: keyType })).searchAlerts(WINDOW));
      for (const secret of sent) {
        expect(short.message).not.toContain(secret.slice(0, 8));
        expect(short.bodySnippet).not.toContain(secret.slice(0, 8));
      }

      mockFetch.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) => {
        sent = [KEY, init.headers.Authorization, init.headers['x-xdr-nonce']].filter(Boolean);
        return new Response(sent.join(' '), { status: 400 });
      });
      const whole = await failure(new CortexClient(creds({ key_type: keyType })).searchAlerts(WINDOW));
      expect(whole.bodySnippet).toBe(sent.map(() => '[REDACTED]').join(' '));
    });

    it.each(['standard', 'advanced'] as const)('a final network error quotes nothing a %s request sent', async (keyType) => {
      let sent: string[] = [];
      mockFetch.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) => {
        sent = [KEY, encodeURIComponent(KEY), init.headers.Authorization, init.headers['x-xdr-nonce']].filter(Boolean);
        throw new TypeError(`bad header ${sent[0]}`, { cause: { code: 'ECONNRESET', message: `while sending ${sent.join(' ')}` } });
      });
      const err = await failure(new CortexClient(creds({ key_type: keyType })).searchAlerts(WINDOW));
      expect(err.message).toContain('[REDACTED]');
      // Nor anything a logger would print with it.
      const printed = inspect(err);
      for (const secret of sent) expect(printed).not.toContain(secret.slice(0, 8));
    });

    it.each([
      [401, 'Check the API key, its ID and its type (Standard or Advanced); the key may have expired.'],
      [403, "The API key's role does not allow this. By Palo Alto's documentation, the Viewer role can read."],
    ])('explains HTTP %i', async (status, hint) => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ reply: { err_code: status } }, status));
      const err = await failure(new CortexClient(creds()).searchAlerts(WINDOW));

      expect(err).toBeInstanceOf(CortexApiError);
      expect(err.statusCode).toBe(status);
      expect(err.message).toContain(hint);
      expect(err.bodySnippet).toContain('err_code');
    });
  });

  describe('resolveAlertsAsSecurityTesting', () => {
    const writer = (overrides: Partial<CortexCredentials> = {}) => new CortexClient(creds({ permission_mode: 'response', ...overrides }));
    const updated = (ids: unknown = ['1', '2']) => jsonResponse({ reply: ids });
    type RawRequest = { request(p: string, data: unknown, kind?: 'read' | 'write'): Promise<unknown> };

    it.each(['read_only', undefined, 'Response'])('permission mode %s refuses the write before any request', async (mode) => {
      const client = writer({ permission_mode: mode as never });
      expect(client.permissionMode).toBe('read_only');
      // No timer runs here: the refusal does not wait for a slot either.
      await expect(client.resolveAlertsAsSecurityTesting(['1'], 'c')).rejects.toBeInstanceOf(CortexPermissionError);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('response mode sends exactly status and comment', async () => {
      mockFetch.mockResolvedValueOnce(updated());
      const client = writer();
      expect(client.permissionMode).toBe('response');
      await settle(client.resolveAlertsAsSecurityTesting(['1', '2'], 'c'));

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe(`${BASE}${UPDATE}`);
      expect(mockFetch.mock.calls[0][1].method).toBe('POST');
      expect(sentBody(0)).toEqual({
        request_data: { alert_id_list: ['1', '2'], update_data: { status: 'resolved_security_testing', comment: 'c' } },
      });
    });

    it('response mode opens one write path: no other, not as a read, and no read path as a write', async () => {
      const client = writer() as unknown as RawRequest;
      await expect(client.request('/public_api/v1/incidents/update_incident', {}, 'write')).rejects.toThrow(/Refusing/);
      await expect(client.request('/public_api/v1/endpoints/isolate', {}, 'write')).rejects.toThrow(/Refusing/);
      await expect(client.request(V2, {}, 'write')).rejects.toThrow(/Refusing/);
      await expect(client.request(UPDATE, {})).rejects.toThrow(/Refusing/);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each([
      ['a network error', async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); }, /ECONNRESET/],
      ['a timeout', async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, /no complete answer/],
      ['a body that breaks off', async () => new Response(new ReadableStream({ start(c) { c.error(new TypeError('terminated')); } }), { status: 200 }), /terminated/],
      ['a 503', async () => jsonResponse({}, 503), /HTTP 503/],
    ])('the write is not retried after %s', async (_name, answer, message) => {
      mockFetch.mockImplementation(answer);
      const err = await failure(writer().resolveAlertsAsSecurityTesting(['1'], 'c'));
      expect(err.message).toMatch(message);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('a 429 is thrown, not waited out: the alert may have changed by then', async () => {
      mockFetch.mockImplementation(async () => jsonResponse({}, 429, { 'Retry-After': '1' }));
      const err = await failure(writer().resolveAlertsAsSecurityTesting(['1'], 'c'));
      expect(err).toMatchObject({ name: 'CortexApiError', statusCode: 429 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('asks whether it may still write after the wait for a slot, directly before the send', async () => {
      const client = writer();
      mockFetch.mockImplementation(async () => alertsReply([]));
      await settle(Promise.all([1, 2, 3].map(() => client.searchAlerts(WINDOW))));
      mockFetch.mockClear();
      let allowed = true;
      const mayWrite = vi.fn(() => allowed);
      const write = client.resolveAlertsAsSecurityTesting(['1'], 'c', mayWrite);
      const outcome = expect(write).rejects.toBeInstanceOf(CortexWriteStoppedError);
      // Held back by the pacing: the opt-in ends meanwhile.
      await Promise.resolve();
      expect(mayWrite).not.toHaveBeenCalled();
      allowed = false;
      await vi.runAllTimersAsync();
      await outcome;
      expect(mayWrite).toHaveBeenCalledTimes(1);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('reads the ids from reply.alerts_ids too', async () => {
      mockFetch.mockResolvedValueOnce(updated({ alerts_ids: [1, '3'] }));
      await expect(settle(writer().resolveAlertsAsSecurityTesting(['1', '2', '3'], 'c'))).resolves.toEqual(['1', '3']);
    });

    it.each([
      ['0 ids', []],
      ['101 ids', Array.from({ length: 101 }, (_v, i) => String(i))],
      ['an id that is not a number', ['1', 'abc']],
      ['an empty id', ['']],
      ['an id with a line break', ['1\n']],
      ['an id of 21 digits', ['1'.repeat(21)]],
    ])('refuses %s before any request', async (_name, ids) => {
      await expect(writer().resolveAlertsAsSecurityTesting(ids, 'c')).rejects.toThrow(/alert ids/);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('accepts 100 ids', async () => {
      const ids = Array.from({ length: 100 }, (_v, i) => String(i));
      mockFetch.mockResolvedValueOnce(updated(ids));
      await expect(settle(writer().resolveAlertsAsSecurityTesting(ids, 'c'))).resolves.toEqual(ids);
    });

    it('returns the ids Cortex updated, numbers as strings', async () => {
      mockFetch.mockResolvedValueOnce(updated([1, '3']));
      await expect(settle(writer().resolveAlertsAsSecurityTesting(['1', '2', '3'], 'c'))).resolves.toEqual(['1', '3']);
    });

    it.each([
      ['an object', { reply: { updated: 1 } }],
      ['nothing', {}],
      ['true', { reply: true }],
      ['a list of something else than ids', { reply: [{ alert_id: '1' }] }],
    ])('an answer with %s in reply is an error', async (_name, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(body));
      const err = await failure(writer().resolveAlertsAsSecurityTesting(['1'], 'c'));
      expect(err).toBeInstanceOf(CortexApiError);
      expect(err.statusCode).toBe(502);
      expect(err.message).toMatch(/unexpected reply/);
    });

    it('the key is redacted from a write error', async () => {
      mockFetch.mockResolvedValueOnce(new Response(`echo ${KEY}`, { status: 400 }));
      const err = await failure(writer({ key_type: 'standard' }).resolveAlertsAsSecurityTesting(['1'], 'c'));
      expect(err.bodySnippet).toBe('echo [REDACTED]');
      expect(err.message).not.toContain(KEY);
    });

    it('a 403 says that the role may not change alerts', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({}, 403));
      const err = await failure(writer().resolveAlertsAsSecurityTesting(['1'], 'c'));
      expect(err.statusCode).toBe(403);
      expect(err.message).toContain("The API key's role may not change alerts.");
      expect(err.message).not.toContain('Viewer');
    });
  });

  describe('testConnection', () => {
    it('reports alerts and endpoints separately, and succeeds when alerts do', async () => {
      mockFetch.mockImplementation(async (url: string) => (url.endsWith(ENDPOINTS) ? jsonResponse({}, 403) : alertsReply([], 4)));
      const res = await settle(new CortexClient(creds()).testConnection());

      expect(res.success).toBe(true);
      expect(res.alerts.ok).toBe(true);
      expect(res.alerts.detail).toContain('v2');
      expect(res.endpoints.ok).toBe(false);
      expect(res.endpoints.detail).toContain('HTTP 403');
      expect(res.message).toContain('HTTP 403');
    });

    it('fails when alerts cannot be read, even if endpoints can', async () => {
      mockFetch.mockImplementation(async (url: string) => (url.endsWith(ENDPOINTS) ? endpointsReply() : jsonResponse({}, 401)));
      const res = await settle(new CortexClient(creds()).testConnection());

      expect(res.success).toBe(false);
      expect(res.alerts.ok).toBe(false);
      expect(res.endpoints.ok).toBe(true);
      expect(res.message).toContain('HTTP 401');
    });

    it('tries v1 when v2 answers 404', async () => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url.endsWith(V2)) return jsonResponse({}, 404);
        return url.endsWith(V1) ? alertsReply() : endpointsReply();
      });
      const res = await settle(new CortexClient(creds()).testConnection());

      expect(res.success).toBe(true);
      expect(res.alerts.detail).toContain('v1');
    });

    it.each([400, 500])('reads alerts by creation_time when the tenant answers %i to server_creation_time, as the sync does', async (status) => {
      mockFetch.mockImplementation(async (url: string, init: { body: string }) => {
        if (url.endsWith(ENDPOINTS)) return endpointsReply();
        return init.body.includes('server_creation_time') ? jsonResponse({}, status) : alertsReply([], 5);
      });
      const res = await settle(new CortexClient(creds()).testConnection());

      expect(res.success).toBe(true);
      expect(res.alerts.detail).toContain('5 alert(s)');
      expect(res.alerts.detail).toContain('creation_time');
    });

    it('does not try the other time field for a refused key', async () => {
      mockFetch.mockImplementation(async (url: string) => (url.endsWith(ENDPOINTS) ? endpointsReply() : jsonResponse({}, 403)));
      const res = await settle(new CortexClient(creds()).testConnection());

      expect(res.success).toBe(false);
      const fields = mockFetch.mock.calls.flatMap((_c, i) => (sentBody(i).request_data.filters ?? []).map((f: { field: string }) => f.field));
      expect(new Set(fields)).toEqual(new Set(['server_creation_time']));
    });

    it('says so when neither alerts path exists', async () => {
      mockFetch.mockImplementation(async (url: string) => (url.endsWith(ENDPOINTS) ? endpointsReply() : jsonResponse({}, 404)));
      const res = await settle(new CortexClient(creds()).testConnection());

      expect(res.success).toBe(false);
      expect(res.alerts).toEqual({ ok: false, detail: 'This tenant does not offer the Alerts API.' });
      expect(res.message).toBe('This tenant does not offer the Alerts API.');
    });

    it('names the cause of a network failure', async () => {
      mockFetch.mockRejectedValue(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }));
      const res = await settle(new CortexClient(creds()).testConnection());

      expect(res.success).toBe(false);
      expect(res.message).toContain('ENOTFOUND');
    });
  });
});
