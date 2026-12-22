// Lightweight Cortex XDR public API client using fetch — no SDK.
// Auth: a Standard key is sent as it is; an Advanced key is sent as a SHA-256
// hash over key, nonce and timestamp. Handles pacing and 429/5xx back-off.
//
// SECURITY: every Cortex call is a POST, reads included, so the method cannot
// tell a read from a write. What protects the tenant is the closed list of read
// paths, checked in request() before anything reaches the network.

import { createHash, randomInt } from 'node:crypto';
import { describeError } from '../shared/networkError.js';
import type {
  CortexAlertsApi,
  CortexCredentials,
  CortexKeyType,
  CortexRawAlert,
  CortexTimeField,
} from '../../types/cortex.js';

const ALERT_PATHS: Readonly<Record<CortexAlertsApi, string>> = {
  v2: '/public_api/v2/alerts/get_alerts_multi_events',
  v1: '/public_api/v1/alerts/get_alerts_multi_events',
};
const ENDPOINTS_PATH = '/public_api/v1/endpoints/get_endpoint';

/** Every path the client may call. There is no write path. */
const READ_PATHS: ReadonlySet<string> = new Set([...Object.values(ALERT_PATHS), ENDPOINTS_PATH]);

const PAGE_SIZE = 100;
const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 30_000;
// Cortex allows 10 requests a second per tenant, shared with the organization's other tools.
const REQUESTS_PER_SECOND = 3;

const NONCE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const NONCE_LENGTH = 64;

const CORTEX_DOMAIN = '.paloaltonetworks.com';
const CORTEX_HOST_PATTERN = /^api-[a-z0-9-]+(\.[a-z0-9-]+)*\.paloaltonetworks\.com$/;

/** Printable ASCII only: fetch quotes a header value it refuses, which would put the key in the error. */
const HEADER_SAFE_RE = /^[\x21-\x7e]+$/;

const NO_ALERTS_API = 'This tenant does not offer the Alerts API.';

const STATUS_HINTS: Readonly<Record<number, string>> = {
  401: ' Check the API key, its ID and its type (Standard or Advanced); the key may have expired.',
  403: " The API key's role does not allow this. The Viewer role is enough for reading.",
};

/** Distinguishable error for Cortex XDR API failures (branch on statusCode). */
export class CortexApiError extends Error {
  constructor(message: string, readonly statusCode: number, readonly bodySnippet: string) {
    super(message);
    this.name = 'CortexApiError';
  }
}

export interface CortexProbe {
  ok: boolean;
  detail: string;
}

/**
 * Validate and normalize a tenant URL to `https://api-<tenant>.paloaltonetworks.com`
 * (no path, query, credentials or non-default port). A console host gains the
 * `api-` prefix. Throws on anything else.
 */
export function normalizeCortexApiUrl(input: string): string {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new Error('Invalid Cortex XDR API URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Cortex XDR API URL must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Cortex XDR API URL must not contain credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Cortex XDR API URL must not specify a custom port');
  }
  if (parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
    throw new Error('Cortex XDR API URL must be the bare host, e.g. https://api-<tenant>.paloaltonetworks.com');
  }
  const hostname = parsed.hostname.toLowerCase();
  const host = hostname.startsWith('api-') ? hostname : `api-${hostname}`;
  if (!hostname.endsWith(CORTEX_DOMAIN) || host.length > 253 || !CORTEX_HOST_PATTERN.test(host)) {
    throw new Error('Cortex XDR API URL must be a *.paloaltonetworks.com host');
  }
  // Rebuild from the constant domain and the URI-encoded tenant labels, so
  // nothing that could change the authority can reach the request host.
  return `https://${encodeURIComponent(host.slice(0, -CORTEX_DOMAIN.length))}${CORTEX_DOMAIN}`;
}

/** Every form a secret could be echoed in: raw, URI/form-encoded, JSON-escaped. */
function secretVariants(secret: string): string[] {
  const variants = [secret, encodeURIComponent(secret), new URLSearchParams({ s: secret }).toString().slice(2), JSON.stringify(secret).slice(1, -1)];
  return [...new Set(variants)].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
}

// Send times of the last second's requests, per tenant: the sync and a route
// each build their own client, and the limit is the tenant's.
const sendTimes = new Map<string, number[]>();
const sendQueues = new Map<string, Promise<void>>();

/** Wait, in call order, until another request fits into the last second. */
function acquireSlot(baseUrl: string): Promise<void> {
  const slot = (sendQueues.get(baseUrl) ?? Promise.resolve()).then(async () => {
    const recent = sendTimes.get(baseUrl) ?? [];
    if (recent.length >= REQUESTS_PER_SECOND) {
      const waitMs = recent[0] + 1000 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      recent.shift();
    }
    recent.push(Date.now());
    sendTimes.set(baseUrl, recent);
  });
  sendQueues.set(baseUrl, slot);
  return slot;
}

/** Test-only: forget every tenant's recent requests. */
export function __resetCortexRateLimitersForTests(): void {
  sendTimes.clear();
  sendQueues.clear();
}

export class CortexClient {
  readonly baseUrl: string;
  private readonly apiKeyId: string;
  private readonly apiKey: string;
  private readonly keyType: CortexKeyType;

  constructor(creds: CortexCredentials) {
    this.baseUrl = normalizeCortexApiUrl(creds.api_url);
    if (!creds.api_key_id || !creds.api_key) throw new Error('Cortex XDR API key and key ID are required');
    if (!HEADER_SAFE_RE.test(creds.api_key_id) || !HEADER_SAFE_RE.test(creds.api_key)) {
      throw new Error('Cortex XDR API key and key ID must not contain spaces or line breaks');
    }
    this.apiKeyId = creds.api_key_id;
    this.apiKey = creds.api_key;
    // Anything but an explicit 'standard' signs, so the key itself is not sent.
    this.keyType = creds.key_type === 'standard' ? 'standard' : 'advanced';
  }

  // ---------------------------------------------------------------------------
  // Core request
  // ---------------------------------------------------------------------------

  private authHeaders(): Record<string, string> {
    if (this.keyType === 'standard') {
      return { Authorization: this.apiKey, 'x-xdr-auth-id': this.apiKeyId };
    }
    let nonce = '';
    for (let i = 0; i < NONCE_LENGTH; i++) nonce += NONCE_ALPHABET[randomInt(NONCE_ALPHABET.length)];
    const timestamp = String(Date.now());
    return {
      Authorization: createHash('sha256').update(this.apiKey + nonce + timestamp).digest('hex'),
      'x-xdr-auth-id': this.apiKeyId,
      'x-xdr-nonce': nonce,
      'x-xdr-timestamp': timestamp,
    };
  }

  /** POST `{ request_data }` to a read path and return the `reply` object. */
  private async request(path: string, requestData: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!READ_PATHS.has(path)) {
      throw new Error(`Refusing Cortex XDR request to a path that is not a read path: ${path}`);
    }
    const body = JSON.stringify({ request_data: requestData });
    let attempt = 0;

    while (true) {
      await acquireSlot(this.baseUrl);
      // Signed per attempt: the nonce and timestamp must be fresh.
      const auth = this.authHeaders();
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { ...auth, Accept: 'application/json', 'Content-Type': 'application/json' },
        body,
        // Never follow redirects: a 3xx would replay the auth headers to a
        // host the allowlist never saw.
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        await res.text().catch(() => undefined);
        // The Location value is not echoed: it is attacker-influenced and could carry secrets.
        throw new CortexApiError(
          `Cortex XDR POST ${path} answered with a redirect (HTTP ${res.status}); refusing to follow it`,
          res.status,
          '',
        );
      }

      // 429 / 5xx — back off (Retry-After or exponential) up to MAX_RETRIES.
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        await res.text().catch(() => undefined);
        const retryAfter = parseInt(res.headers.get('Retry-After') || '', 10);
        const delayMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : 2 ** attempt * 1000;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        attempt++;
        continue;
      }

      if (!res.ok) {
        // Redact the whole body first, then truncate, so a secret straddling the cut can't leak a prefix.
        let text = await res.text().catch(() => '');
        const secrets = [this.apiKey, auth.Authorization, auth['x-xdr-nonce']];
        for (const secret of secrets) {
          if (!secret) continue;
          for (const variant of secretVariants(secret)) text = text.split(variant).join('[REDACTED]');
        }
        const bodySnippet = text.slice(0, 300);
        throw new CortexApiError(
          `Cortex XDR POST ${path} failed: HTTP ${res.status}.${STATUS_HINTS[res.status] ?? ''} ${bodySnippet}`.trim(),
          res.status,
          bodySnippet,
        );
      }

      let json: { reply?: Record<string, unknown> } | null;
      try {
        json = (await res.json()) as { reply?: Record<string, unknown> } | null;
      } catch {
        // The parser's message quotes the body, so it is not passed on.
        throw new CortexApiError(`Cortex XDR POST ${path} answered with a body that is not JSON`, 502, '');
      }
      return json?.reply ?? {};
    }
  }

  /**
   * One page of a list reply. A reply of another shape is an error: read as
   * empty, it would let a sync move past alerts it never saw.
   */
  private async requestList(
    path: string,
    key: 'alerts' | 'endpoints',
    requestData: Record<string, unknown>,
  ): Promise<{ items: Record<string, unknown>[]; total: number }> {
    const reply = await this.request(path, requestData);
    const items = reply[key];
    const total = reply.total_count;
    if (!Array.isArray(items) || typeof total !== 'number') {
      throw new CortexApiError(`Cortex XDR POST ${path} gave an unexpected reply (no ${key} list or total_count)`, 502, '');
    }
    return { items: items as Record<string, unknown>[], total };
  }

  // ---------------------------------------------------------------------------
  // Read API
  // ---------------------------------------------------------------------------

  private async alertPage(
    api: CortexAlertsApi,
    filters: Record<string, unknown>[],
    offset: number,
  ): Promise<{ alerts: CortexRawAlert[]; total: number }> {
    const { items, total } = await this.requestList(ALERT_PATHS[api], 'alerts', {
      filters,
      search_from: offset,
      search_to: offset + PAGE_SIZE,
      sort: { field: 'creation_time', keyword: 'asc' },
    });
    return { alerts: items, total };
  }

  /** One page of alerts created in a window; `from` and `to` are epoch milliseconds. */
  async searchAlerts(
    q: { from: number; to: number; field: CortexTimeField; offset: number },
    api: CortexAlertsApi = 'v2',
  ): Promise<{ alerts: CortexRawAlert[]; total: number }> {
    return this.alertPage(
      api,
      [
        { field: q.field, operator: 'gte', value: q.from },
        { field: q.field, operator: 'lte', value: q.to },
      ],
      q.offset,
    );
  }

  async getAlertsByIds(ids: string[], api: CortexAlertsApi = 'v2'): Promise<CortexRawAlert[]> {
    if (ids.length > PAGE_SIZE) throw new Error(`getAlertsByIds: at most ${PAGE_SIZE} ids per call`);
    if (ids.length === 0) return [];
    const res = await this.alertPage(api, [{ field: 'alert_id_list', operator: 'in', value: ids }], 0);
    return res.alerts;
  }

  /** One page of the endpoint inventory. */
  async listEndpoints(offset: number): Promise<{ endpoints: Record<string, unknown>[]; total: number }> {
    const { items, total } = await this.requestList(ENDPOINTS_PATH, 'endpoints', {
      search_from: offset,
      search_to: offset + PAGE_SIZE,
    });
    return { endpoints: items, total };
  }

  // ---------------------------------------------------------------------------
  // Test Connection
  // ---------------------------------------------------------------------------

  private async probeAlerts(): Promise<CortexProbe> {
    const to = Date.now();
    const window = { from: to - 24 * 60 * 60 * 1000, to, field: 'server_creation_time' as const, offset: 0 };
    for (const api of ['v2', 'v1'] as const) {
      try {
        const { total } = await this.searchAlerts(window, api);
        return { ok: true, detail: `Alerts API ${api}: ${total} alert(s) in the last 24 hours` };
      } catch (err) {
        if (!(err instanceof CortexApiError && err.statusCode === 404)) return { ok: false, detail: describeError(err) };
      }
    }
    return { ok: false, detail: NO_ALERTS_API };
  }

  private async probeEndpoints(): Promise<CortexProbe> {
    try {
      const { total } = await this.listEndpoints(0);
      return { ok: true, detail: `${total} endpoint(s) visible` };
    } catch (err) {
      return { ok: false, detail: describeError(err) };
    }
  }

  /** Reads alerts and endpoints for the "Test Connection" button; alerts decide success. */
  async testConnection(): Promise<{ success: boolean; message: string; alerts: CortexProbe; endpoints: CortexProbe }> {
    const alerts = await this.probeAlerts();
    const endpoints = await this.probeEndpoints();
    let message = alerts.detail;
    if (alerts.ok) {
      message = `Connected to Cortex XDR. ${alerts.detail}`;
      if (!endpoints.ok) message += `. Endpoints could not be read: ${endpoints.detail}`;
    }
    return { success: alerts.ok, message, alerts, endpoints };
  }
}
