// Lightweight Cortex XDR public API client using fetch — no SDK.
// Auth: a Standard key is sent as it is; an Advanced key is sent as a SHA-256
// hash over key, nonce and timestamp. Handles pacing. Reads are retried on 429,
// 5xx and network errors, the one write never: it may have been applied, and
// after a wait the alert may no longer be what the caller saw.
//
// SECURITY: every Cortex call is a POST, reads included, so the method cannot
// tell a read from a write. What protects the tenant is two closed lists, the
// read paths and the one write path, checked in request() before anything
// reaches the network. The write also needs Response mode.

import { createHash, randomInt } from 'node:crypto';
import { describeError } from '../shared/networkError.js';
import type {
  CortexAlertsApi,
  CortexCredentials,
  CortexKeyType,
  CortexPermissionMode,
  CortexRawAlert,
  CortexTimeField,
} from '../../types/cortex.js';

const ALERT_PATHS: Readonly<Record<CortexAlertsApi, string>> = {
  v2: '/public_api/v2/alerts/get_alerts_multi_events',
  v1: '/public_api/v1/alerts/get_alerts_multi_events',
};
const ENDPOINTS_PATH = '/public_api/v1/endpoints/get_endpoint';
const PROFILES_PATH = '/public_api/v1/endpoints/get_profiles';
const DISABLED_RULES_PATH = '/public_api/v1/disable_prevention/fetch';
const EXCEPTIONS_PATH = '/public_api/v1/legacy_exceptions/fetch';

const UPDATE_ALERTS_PATH = '/public_api/v1/alerts/update_alerts';

/** Every path the client may read from. */
const READ_PATHS: ReadonlySet<string> = new Set([
  ...Object.values(ALERT_PATHS),
  ENDPOINTS_PATH,
  PROFILES_PATH,
  DISABLED_RULES_PATH,
  EXCEPTIONS_PATH,
]);

/** Every path that changes something in the tenant; refused unless the integration is in Response mode. */
const WRITE_PATHS: ReadonlySet<string> = new Set([UPDATE_ALERTS_PATH]);

/** The only status the client sets. */
const RESOLVED_STATUS = 'resolved_security_testing';
export const CORTEX_ALERT_ID_RE = /^\d{1,20}$/;

const PAGE_SIZE = 100;
const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 30_000;
/** The longest a Retry-After is followed. */
const MAX_RETRY_AFTER_MS = 60_000;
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
  403: " The API key's role does not allow this. By Palo Alto's documentation, the Viewer role can read.",
};
// Which roles may change alerts is not documented.
const WRITE_FORBIDDEN_HINT = " The API key's role may not change alerts.";

/** Distinguishable error for Cortex XDR API failures (branch on statusCode). */
export class CortexApiError extends Error {
  constructor(message: string, readonly statusCode: number, readonly bodySnippet: string) {
    super(message);
    this.name = 'CortexApiError';
  }
}

/** Raised when a write is attempted by a read-only integration. */
export class CortexPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CortexPermissionError';
  }
}

/** The caller withdrew a write before it was sent: nothing was changed. */
export class CortexWriteStoppedError extends Error {
  constructor() {
    super('Cortex XDR write stopped before it was sent');
    this.name = 'CortexWriteStoppedError';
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Before the next attempt: Retry-After, capped, or 1, 2 and 4 seconds. */
function backOffMs(attempt: number, retryAfter: string | null = null): number {
  const seconds = parseInt(retryAfter ?? '', 10);
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_AFTER_MS) : 2 ** attempt * 1000;
}

// Send times (monotonic clock) of the last second's requests, per tenant: the sync and a route
// each build their own client, and the limit is the tenant's.
const sendTimes = new Map<string, number[]>();
const sendQueues = new Map<string, Promise<void>>();

/** Wait, in call order, until another request fits into the last second. */
function acquireSlot(baseUrl: string): Promise<void> {
  const slot = (sendQueues.get(baseUrl) ?? Promise.resolve()).then(async () => {
    const recent = sendTimes.get(baseUrl) ?? [];
    if (recent.length >= REQUESTS_PER_SECOND) {
      const waitMs = Math.ceil(recent[0] + 1000 - performance.now());
      if (waitMs > 0) await sleep(waitMs);
      recent.shift();
    }
    recent.push(performance.now());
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

/** `from` and `to` are epoch milliseconds, both included. */
export interface CortexWindow {
  from: number;
  to: number;
  field: CortexTimeField;
  api: CortexAlertsApi;
}

export type CortexAlertReader = Pick<CortexClient, 'searchAlerts'>;

const hasStatus = (err: unknown, ...statuses: number[]): boolean =>
  err instanceof CortexApiError && statuses.includes(err.statusCode);

/** The first page's count, by the given alerts API version, or by the other one when it answers 404. */
async function answeringApi(client: CortexAlertReader, q: CortexWindow): Promise<{ window: CortexWindow; total: number }> {
  const request = { from: q.from, to: q.to, field: q.field, offset: 0 };
  try {
    return { window: q, total: (await client.searchAlerts(request, q.api)).total };
  } catch (err) {
    if (!hasStatus(err, 404)) throw err;
  }
  const api = q.api === 'v2' ? 'v1' : 'v2';
  try {
    return { window: { ...q, api }, total: (await client.searchAlerts(request, api)).total };
  } catch (err) {
    throw hasStatus(err, 404) ? new CortexApiError(NO_ALERTS_API, 404, '') : err;
  }
}

/**
 * The window with the time field and API version the tenant accepts, for the
 * sync and Test Connection alike. `creation_time` replaces
 * `server_creation_time` only when the same request works with it: a passing
 * server error fails both, and changes nothing.
 */
export async function acceptedWindow(client: CortexAlertReader, q: CortexWindow): Promise<{ window: CortexWindow; total: number }> {
  try {
    return await answeringApi(client, q);
  } catch (err) {
    if (q.field !== 'server_creation_time' || !hasStatus(err, 400, 500)) throw err;
    return answeringApi(client, { ...q, field: 'creation_time' });
  }
}

export class CortexClient {
  readonly baseUrl: string;
  readonly permissionMode: CortexPermissionMode;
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
    this.permissionMode = creds.permission_mode === 'response' ? 'response' : 'read_only';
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

  /** The text without anything this request sent as a credential. */
  private redact(text: string, auth: Record<string, string>): string {
    let out = text;
    for (const secret of [this.apiKey, auth.Authorization, auth['x-xdr-nonce']]) {
      if (!secret) continue;
      for (const variant of secretVariants(secret)) out = out.split(variant).join('[REDACTED]');
    }
    return out;
  }

  /**
   * POST `{ request_data }` to a path of that kind and return `reply` (an object
   * or an array), `{}` without one. `maySend` is asked directly before the send,
   * after the wait for a slot.
   */
  private async request(
    path: string,
    requestData: Record<string, unknown>,
    kind: 'read' | 'write' = 'read',
    maySend: () => boolean = () => true,
  ): Promise<unknown> {
    const isWrite = kind === 'write';
    if (!(isWrite ? WRITE_PATHS : READ_PATHS).has(path)) {
      throw new Error(`Refusing Cortex XDR request to a path that is not a ${kind} path: ${path}`);
    }
    if (isWrite && this.permissionMode !== 'response') {
      throw new CortexPermissionError('Cortex XDR integration is in read-only mode. Switch to Response mode in Settings to change alerts.');
    }
    const body = JSON.stringify({ request_data: requestData });
    let attempt = 0;

    while (true) {
      await acquireSlot(this.baseUrl);
      // Nothing may be awaited between this and fetch().
      if (!maySend()) throw new CortexWriteStoppedError();
      // Signed per attempt: the nonce and timestamp must be fresh.
      const auth = this.authHeaders();
      let res: Response;
      let text: string;
      try {
        res = await fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: { ...auth, Accept: 'application/json', 'Content-Type': 'application/json' },
          body,
          // Never follow redirects: a 3xx would replay the auth headers to a
          // host the allowlist never saw.
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        // The body can break off or time out too. Of an error, the status is enough.
        text = res.ok ? await res.text() : await res.text().catch(() => '');
      } catch (err) {
        // A write may have been applied, so it is not sent again.
        if (!isWrite && attempt < MAX_RETRIES) {
          await sleep(backOffMs(attempt));
          attempt++;
          continue;
        }
        const reason = err instanceof Error && err.name === 'TimeoutError'
          ? `no complete answer within ${REQUEST_TIMEOUT_MS / 1000} seconds`
          : describeError(err);
        // A new error without `cause`: the original could carry the headers.
        throw new Error(`Cortex XDR POST ${path} failed: ${this.redact(reason, auth)}`);
      }

      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        // The Location value is not echoed: it is attacker-influenced and could carry secrets.
        throw new CortexApiError(
          `Cortex XDR POST ${path} answered with a redirect (HTTP ${res.status}); refusing to follow it`,
          res.status,
          '',
        );
      }

      // 429 / 5xx — back off (Retry-After or exponential) up to MAX_RETRIES; reads only.
      if (!isWrite && (res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        await sleep(backOffMs(attempt, res.headers.get('Retry-After')));
        attempt++;
        continue;
      }

      if (!res.ok) {
        // Redact the whole body first, then truncate, so a secret straddling the cut can't leak a prefix.
        const bodySnippet = this.redact(text, auth).slice(0, 300);
        const hint = isWrite && res.status === 403 ? WRITE_FORBIDDEN_HINT : STATUS_HINTS[res.status] ?? '';
        throw new CortexApiError(
          `Cortex XDR POST ${path} failed: HTTP ${res.status}.${hint} ${bodySnippet}`.trim(),
          res.status,
          bodySnippet,
        );
      }

      let json: { reply?: unknown } | null;
      try {
        json = JSON.parse(text) as { reply?: unknown } | null;
      } catch {
        // The parser's message quotes the body, so it is not passed on.
        throw new CortexApiError(`Cortex XDR POST ${path} answered with a body that is not JSON`, 502, '');
      }
      return json?.reply ?? {};
    }
  }

  private unexpectedReply(path: string, missing: string): CortexApiError {
    return new CortexApiError(`Cortex XDR POST ${path} gave an unexpected reply (${missing})`, 502, '');
  }

  /**
   * The list and its count out of one page's reply. A reply of another shape is
   * an error: read as empty, it would let a sync move past alerts it never saw.
   */
  private listIn(
    path: string,
    reply: unknown,
    key: string,
    totalKey = 'total_count',
  ): { items: Record<string, unknown>[]; total: number } {
    const fields = (reply ?? {}) as Record<string, unknown>;
    const items = fields[key];
    const total = fields[totalKey];
    if (!Array.isArray(items) || typeof total !== 'number') {
      throw this.unexpectedReply(path, `no ${key} list or ${totalKey}`);
    }
    return { items: items as Record<string, unknown>[], total };
  }

  private async requestList(
    path: string,
    key: 'alerts' | 'endpoints' | 'data',
    requestData: Record<string, unknown>,
  ): Promise<{ items: Record<string, unknown>[]; total: number }> {
    return this.listIn(path, await this.request(path, requestData), key);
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

  /** The alerts with these ids that the tenant has. An answer that holds fewer than it counts is an error. */
  async getAlertsByIds(ids: string[], api: CortexAlertsApi = 'v2'): Promise<CortexRawAlert[]> {
    if (ids.length > PAGE_SIZE) throw new Error(`getAlertsByIds: at most ${PAGE_SIZE} ids per call`);
    if (ids.length === 0) return [];
    const res = await this.alertPage(api, [{ field: 'alert_id_list', operator: 'in', value: ids }], 0);
    if (res.total > res.alerts.length) {
      throw this.unexpectedReply(ALERT_PATHS[api], `${res.alerts.length} of ${res.total} alerts`);
    }
    return res.alerts;
  }

  /**
   * One page of the endpoint inventory, in a fixed order so that pages don't
   * shift. The sort field and keyword come from the documentation; not
   * validated live.
   */
  async listEndpoints(offset: number): Promise<{ endpoints: Record<string, unknown>[]; total: number }> {
    const { items, total } = await this.requestList(ENDPOINTS_PATH, 'endpoints', {
      search_from: offset,
      search_to: offset + PAGE_SIZE,
      sort: { field: 'endpoint_id', keyword: 'ASC' },
    });
    return { endpoints: items, total };
  }

  // The three reads below follow the public documentation; not validated live.

  /** Every prevention profile: this reply is the list itself, without pages. */
  async listPreventionProfiles(): Promise<Record<string, unknown>[]> {
    const reply = await this.request(PROFILES_PATH, { type: 'prevention' });
    if (!Array.isArray(reply)) throw this.unexpectedReply(PROFILES_PATH, 'reply is not a list');
    return reply as Record<string, unknown>[];
  }

  /** One page of the disabled prevention rules. */
  async listDisabledPreventionRules(offset: number): Promise<{ rules: Record<string, unknown>[]; total: number }> {
    const { items, total } = await this.requestList(DISABLED_RULES_PATH, 'data', {
      search_from: offset,
      search_to: offset + PAGE_SIZE,
    });
    return { rules: items, total };
  }

  /** One page of the legacy exceptions. */
  async listLegacyExceptions(offset: number): Promise<{ exceptions: Record<string, unknown>[]; total: number }> {
    const reply = await this.request(EXCEPTIONS_PATH, { search_from: offset, search_to: offset + PAGE_SIZE });
    // Documented as DATA and TOTAL_COUNT; the lower-case spelling is read too.
    const lower = Array.isArray((reply as { data?: unknown } | null)?.data);
    const { items, total } = this.listIn(EXCEPTIONS_PATH, reply, lower ? 'data' : 'DATA', lower ? 'total_count' : 'TOTAL_COUNT');
    return { exceptions: items, total };
  }

  // ---------------------------------------------------------------------------
  // Write API
  // ---------------------------------------------------------------------------

  /**
   * Resolve alerts as security testing, with a comment: the only change this
   * client makes. Returns the ids Cortex says it updated, which may be fewer.
   * `mayWrite` is asked directly before the send; on no, nothing is sent and a
   * CortexWriteStoppedError is thrown. Never sent twice.
   *
   * The documentation shows `reply` as the list of ids, Palo Alto's own XSOAR
   * connector reads `reply.alerts_ids`: both are accepted, neither is validated live.
   */
  async resolveAlertsAsSecurityTesting(ids: string[], comment: string, mayWrite?: () => boolean): Promise<string[]> {
    if (ids.length < 1 || ids.length > PAGE_SIZE || !ids.every((id) => CORTEX_ALERT_ID_RE.test(id))) {
      throw new Error(`Refusing the Cortex XDR alert update: it takes 1 to ${PAGE_SIZE} numeric alert ids`);
    }
    const reply = await this.request(
      UPDATE_ALERTS_PATH,
      { alert_id_list: ids, update_data: { status: RESOLVED_STATUS, comment } },
      'write',
      mayWrite,
    );
    const updated = Array.isArray(reply) ? reply : (reply as { alerts_ids?: unknown }).alerts_ids;
    if (!Array.isArray(updated) || !updated.every((id) => typeof id === 'string' || typeof id === 'number')) {
      throw this.unexpectedReply(UPDATE_ALERTS_PATH, 'reply is not a list of alert ids');
    }
    return updated.map(String);
  }

  // ---------------------------------------------------------------------------
  // Test Connection
  // ---------------------------------------------------------------------------

  private async probeAlerts(): Promise<CortexProbe> {
    const to = Date.now();
    try {
      const { window, total } = await acceptedWindow(this, {
        from: to - 24 * 60 * 60 * 1000, to, field: 'server_creation_time', api: 'v2',
      });
      const limit = window.field === 'creation_time' ? ' (read by creation_time: the tenant refuses server_creation_time)' : '';
      return { ok: true, detail: `Alerts API ${window.api}: ${total} alert(s) in the last 24 hours${limit}` };
    } catch (err) {
      return { ok: false, detail: describeError(err) };
    }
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
    // Together: with an unreachable host each takes all its retries.
    const [alerts, endpoints] = await Promise.all([this.probeAlerts(), this.probeEndpoints()]);
    let message = alerts.detail;
    if (alerts.ok) {
      message = `Connected to Cortex XDR. ${alerts.detail}`;
      if (!endpoints.ok) message += `. Endpoints could not be read: ${endpoints.detail}`;
    }
    return { success: alerts.ok, message, alerts, endpoints };
  }
}
