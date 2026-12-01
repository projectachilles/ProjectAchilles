// Requests to the identity provider when OIDC_CA_CERT_FILE names a private CA.
//
// The CA is added to the public roots for these requests only: the fetch is
// handed to openid-client through its customFetch hook, so the global fetch,
// the default https agent and every other outbound request keep Node's normal
// certificate checks. Nothing here skips a check: a certificate that neither
// the public roots nor the private CA vouch for is refused.
import { X509Certificate } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';

// Discovery documents, key sets and token responses are a few kilobytes.
export const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
// Statuses whose Response may not carry a body.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Why the text of OIDC_CA_CERT_FILE cannot be used, or null when it holds
 * only certificates that parse. The reason never quotes the text.
 */
export function caCertProblem(text: string): string | null {
  if (text.includes('PRIVATE KEY')) {
    return 'holds a private key: it must hold the CA certificate only';
  }
  const blocks = text.match(CERTIFICATE_BLOCK);
  if (!blocks) return 'holds no certificate (no -----BEGIN CERTIFICATE----- block)';
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      return 'holds a certificate block that is not a valid certificate';
    }
  }
  return null;
}

/** The TLS trust for provider requests: every public root plus the private CA. */
export function providerTlsOptions(caPem: string): { ca: string[] } {
  return { ca: [...rootCertificates, caPem] };
}

// fetch() reports a network failure as a TypeError; openid-client and the
// sign-in code read it as "provider unreachable".
function networkError(reason: string, cause?: unknown): TypeError {
  return new TypeError(`fetch failed: ${reason}`, cause === undefined ? undefined : { cause });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

interface Outgoing {
  url: URL;
  method: string;
  headers: Headers;
  body: Buffer | undefined;
  signal: AbortSignal | undefined;
}

async function outgoing(input: string | URL | Request, init: RequestInit | undefined): Promise<Outgoing> {
  if (input instanceof Request) {
    return outgoing(input.url, {
      method: input.method,
      headers: input.headers,
      body: input.body === null ? undefined : await input.arrayBuffer(),
      signal: input.signal,
      ...init,
    });
  }
  const url = new URL(input instanceof URL ? input.href : input);
  const headers = new Headers(init?.headers);
  let body: Buffer | undefined;
  if (init?.body !== undefined && init.body !== null) {
    // Response reads every body type fetch accepts and names the content type
    // of a URLSearchParams or string body, as fetch would.
    const encoded = new Response(init.body);
    body = Buffer.from(await encoded.arrayBuffer());
    const type = encoded.headers.get('content-type');
    if (type !== null && !headers.has('content-type')) headers.set('content-type', type);
  }
  return { url, method: (init?.method ?? 'GET').toUpperCase(), headers, body, signal: init?.signal ?? undefined };
}

function toResponse(res: IncomingMessage, body: Buffer): Response {
  const status = res.statusCode ?? 0;
  if (status < 200 || status > 599) throw networkError(`the provider answered with status ${status}`);
  const headers = new Headers();
  for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
    headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
  }
  return new Response(NULL_BODY_STATUSES.has(status) || body.length === 0 ? null : new Uint8Array(body), {
    status,
    statusText: res.statusMessage ?? '',
    headers,
  });
}

function send(agent: HttpsAgent, req: Outgoing): Promise<Response> {
  const { url, signal } = req;
  const https = url.protocol === 'https:';
  if (!https && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    return Promise.reject(networkError(`refused a request to ${url.protocol}//${url.host}: only https is allowed`));
  }
  // As the default fetch does. The address is not quoted: it holds the credentials.
  if (url.username !== '' || url.password !== '') {
    return Promise.reject(networkError('refused an address with a user name or password'));
  }
  if (signal?.aborted) return Promise.reject(abortReason(signal));

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const headers: Record<string, string> = Object.fromEntries(req.headers.entries());
    if (req.body !== undefined) headers['content-length'] = String(req.body.length);
    const options = { method: req.method, headers };
    // Redirects are answered as they are: http.request never follows one.
    const request = https ? httpsRequest(url, { ...options, agent }) : httpRequest(url, options);

    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      outcome();
    };
    const fail = (err: unknown) => finish(() => {
      request.destroy();
      reject(err);
    });
    function onAbort() {
      fail(abortReason(signal as AbortSignal));
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    request.on('error', (err) => fail(networkError('the request to the provider failed', err)));
    request.on('response', (res) => {
      const stated = Number(res.headers['content-length']);
      if (Number.isFinite(stated) && stated > MAX_PROVIDER_RESPONSE_BYTES) {
        fail(networkError('the provider\'s response is larger than the limit'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_PROVIDER_RESPONSE_BYTES) {
          fail(networkError('the provider\'s response is larger than the limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', (err) => fail(networkError('reading the provider\'s response failed', err)));
      res.on('close', () => {
        if (!res.complete) fail(networkError('the provider closed the connection before the response ended'));
      });
      res.on('end', () => {
        try {
          const response = toResponse(res, Buffer.concat(chunks));
          finish(() => resolve(response));
        } catch (err) {
          fail(err instanceof TypeError ? err : networkError('the provider\'s response could not be read', err));
        }
      });
    });
    request.end(req.body);
  });
}

/**
 * A fetch for requests to the identity provider that trusts the public roots
 * and the private CA in `caPem`. Undefined when there is no private CA: the
 * library then uses the global fetch, unchanged.
 *
 * It never follows a redirect, stops when the init's signal aborts (rejecting
 * with the signal's reason), refuses a response body over
 * MAX_PROVIDER_RESPONSE_BYTES, and refuses any address that is not https or
 * plain http to this machine, or that holds a user name or password.
 */
export function providerFetch(caPem: string | undefined): typeof fetch | undefined {
  if (caPem === undefined) return undefined;
  const agent = new HttpsAgent(providerTlsOptions(caPem));
  return async (input, init) => send(agent, await outgoing(input, init));
}
