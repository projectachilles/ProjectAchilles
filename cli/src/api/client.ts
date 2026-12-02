/**
 * Base HTTP client for the ProjectAchilles API.
 *
 * Uses Bun's native fetch. Handles:
 * - Auth header injection from token store
 * - Token refresh on 401
 * - { success, data } envelope unwrapping
 * - Typed error propagation
 * - Query parameter serialization
 * - AbortController support
 */

import { existsSync } from 'fs';
import { getServerUrl, getAuthFilePath } from '../config/store.js';
import { loadTokens, saveTokens, isTokenExpired, isSignInEnded, type StoredTokens } from '../auth/token-store.js';
import { USER_AGENT } from '../config/constants.js';

export class ApiError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public responseBody?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class AuthError extends ApiError {
  /**
   * @param suggestLogin false when signing in again would not help (the
   *   server's refusal says what to do instead); the CLI then prints no
   *   "Run achilles login" line after the message.
   */
  constructor(
    message = 'Not authenticated. Run `achilles login` first.',
    public suggestLogin = true,
  ) {
    super(message, 401);
    this.name = 'AuthError';
  }
}

/** The sign-in reached its end (it lasts 7 days); only a new login helps. */
export class SignInEndedError extends AuthError {
  constructor() {
    super('Your CLI sign-in has ended (it lasts 7 days).');
    this.name = 'SignInEndedError';
  }
}

/**
 * The server could not confirm the sign-in (a 5xx or no answer on refresh).
 * The stored tokens are untouched; running `achilles login` would not help.
 */
export class SignInUnconfirmedError extends Error {
  constructor(message = 'The server could not confirm your sign-in. Try again.') {
    super(message);
    this.name = 'SignInUnconfirmedError';
  }
}

/** The server renewed the sign-in but the answer could not be used or stored. */
export class RenewedUnusableError extends AuthError {
  constructor() {
    super('The server renewed your sign-in, but the answer could not be used.');
  }
}

const REFRESH_RACE_WAIT_MS = 300;
/** A token file that cannot be read after a refresh is read once more after this. */
const UNREADABLE_RETRY_MS = 100;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The `error` text of a JSON answer, if it has one. */
async function errorText(resp: Response): Promise<string | null> {
  try {
    const body = (await resp.json()) as { error?: unknown } | null;
    return body && typeof body.error === 'string' && body.error ? body.error : null;
  } catch {
    return null;
  }
}

function sameSignIn(a: StoredTokens, b: StoredTokens): boolean {
  return a.user_id === b.user_id && a.org_id === b.org_id;
}

export class NetworkError extends Error {
  constructor(
    message: string,
    public cause?: Error,
  ) {
    super(message);
    this.name = 'NetworkError';
  }
}

interface RequestOptions {
  params?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Skip auth header (for public endpoints) */
  noAuth?: boolean;
  /** Return raw Response (for binary downloads) */
  raw?: boolean;
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

class HttpClient {
  private get baseUrl(): string {
    return getServerUrl();
  }

  private buildUrl(path: string, params?: Record<string, string | number | boolean | undefined>): string {
    const url = new URL(path.startsWith('/') ? path : `/${path}`, this.baseUrl);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private async getAuthHeaders(): Promise<Record<string, string>> {
    // Read once: every read and write of a refresh uses this file, even if
    // another terminal switches profile meanwhile.
    const authFile = getAuthFilePath();
    const stored = loadTokens(authFile);
    if (stored && !isTokenExpired(stored)) return { Authorization: `Bearer ${stored.access_token}` };
    if (stored && stored.refresh_token) {
      return { Authorization: `Bearer ${await this.refreshToken(stored, authFile)}` };
    }
    throw new AuthError();
  }

  /**
   * Swap the stored refresh token for a new pair and save it before the new
   * access token is used. Throws AuthError when the server refused the token
   * (with the server's own text when it gave one), SignInEndedError when the
   * sign-in has ended, SignInUnconfirmedError when the server could not answer
   * or its answer proves nothing (stored tokens untouched), and
   * RenewedUnusableError when the server renewed the sign-in but the answer
   * could not be used or saved (the old refresh token is spent, so retrying
   * cannot work).
   */
  private async refreshToken(stored: StoredTokens, authFile: string): Promise<string> {
    // The server would answer 401, or issue a token already too short to use.
    if (isSignInEnded(stored)) throw new SignInEndedError();

    let resp: Response;
    try {
      resp = await fetch(this.buildUrl('/api/cli/auth/refresh'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body: JSON.stringify({ refresh_token: stored.refresh_token }),
      });
    } catch {
      throw new SignInUnconfirmedError();
    }
    if (resp.status >= 500 || resp.status === 429) throw new SignInUnconfirmedError();

    if (resp.status === 401) {
      const text = await errorText(resp);
      const adopted = await this.adoptOtherProcessTokens(stored, authFile);
      if (adopted) return adopted;
      // A refusal that says to try again (a locked account) keeps the sign-in:
      // a new login would not help.
      throw text ? new AuthError(text, !/try again/i.test(text)) : new AuthError();
    }
    if (!resp.ok) throw new AuthError();

    type Answer = {
      success?: boolean;
      data?: { access_token?: unknown; refresh_token?: string; expires_at?: unknown; session_expires_at?: string };
    } | null;
    let answer: Answer;
    try {
      answer = (await resp.json()) as Answer;
    } catch {
      // Not JSON (a captive portal, a proxy page): it proves nothing.
      throw new SignInUnconfirmedError();
    }
    if (answer && answer.success === false) throw new AuthError();
    const fresh = answer?.data;
    if (
      !fresh ||
      typeof fresh.access_token !== 'string' || !fresh.access_token ||
      typeof fresh.expires_at !== 'string' || Number.isNaN(Date.parse(fresh.expires_at))
    ) {
      throw new RenewedUnusableError();
    }
    const accessToken = fresh.access_token;

    // Only the file this process started from may be rewritten: if another
    // sign-in (or a logout) replaced it meanwhile it is not ours any more, and
    // the new access token serves this request from memory only.
    if (await this.stillOurs(stored, authFile)) {
      try {
        saveTokens({
          ...stored,
          access_token: accessToken,
          refresh_token: fresh.refresh_token ?? stored.refresh_token,
          expires_at: fresh.expires_at,
          ...(fresh.session_expires_at ? { session_expires_at: fresh.session_expires_at } : {}),
        }, authFile);
      } catch {
        throw new RenewedUnusableError();
      }
    }
    return accessToken;
  }

  /**
   * May the refreshed tokens be written over the file? Not when it is gone (a
   * logout) or holds another sign-in. A file that is there but cannot be read
   * is read once more; if it still cannot be read it is overwritten, because
   * dropping the new tokens would lose the sign-in. The cost: an unreadable
   * file could be another sign-in, which is then overwritten; it is useless to
   * this user while unreadable, and with atomic renames a file that stays
   * unreadable is corruption or a permission problem.
   */
  private async stillOurs(stored: StoredTokens, authFile: string): Promise<boolean> {
    if (!existsSync(authFile)) return false;
    let current = loadTokens(authFile);
    if (!current) {
      await wait(UNREADABLE_RETRY_MS);
      if (!existsSync(authFile)) return false;
      current = loadTokens(authFile);
      if (!current) return true;
    }
    return sameSignIn(current, stored) && current.refresh_token === stored.refresh_token;
  }

  /**
   * A 401 on refresh: another terminal may have won the race for this refresh
   * token and be about to save (or have saved) its new pair. Adopt it only if
   * it is the same sign-in (same user and organization).
   */
  private async adoptOtherProcessTokens(stored: StoredTokens, authFile: string): Promise<string | null> {
    const adopt = (): StoredTokens | 'other' | null => {
      const current = loadTokens(authFile);
      if (!current || !sameSignIn(current, stored)) return 'other';
      const changed =
        current.refresh_token !== stored.refresh_token ||
        new Date(current.expires_at).getTime() > new Date(stored.expires_at).getTime();
      return changed && !isTokenExpired(current) ? current : null;
    };
    let found = adopt();
    if (found === null) {
      // The winner may not have written yet.
      await wait(REFRESH_RACE_WAIT_MS);
      found = adopt();
    }
    return found && found !== 'other' ? found.access_token : null;
  }

  private async request<T>(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, opts.params);

    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      ...opts.headers,
    };

    if (!opts.noAuth) {
      Object.assign(headers, await this.getAuthHeaders());
    }

    if (opts.body !== undefined && !(opts.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: opts.body instanceof FormData
          ? opts.body
          : opts.body !== undefined
            ? JSON.stringify(opts.body)
            : undefined,
        signal: opts.signal,
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (error.name === 'AbortError') throw error;
      throw new NetworkError(
        `Cannot connect to ${this.baseUrl}. Is the backend running?`,
        error,
      );
    }

    // Binary/raw response
    if (opts.raw) return response as unknown as T;

    // Parse JSON body
    let body: unknown;
    const contentType = response.headers.get('content-type');
    if (contentType?.includes('application/json')) {
      body = await response.json();
    } else {
      body = await response.text();
    }

    // Handle HTTP errors
    if (!response.ok) {
      const errMsg = typeof body === 'object' && body !== null && 'error' in body
        ? String((body as { error: string }).error)
        : `HTTP ${response.status}: ${response.statusText}`;

      if (response.status === 401) throw new AuthError(errMsg);
      throw new ApiError(errMsg, response.status, body);
    }

    // Unwrap { success: true, data: T } envelope
    if (typeof body === 'object' && body !== null && 'success' in body) {
      const envelope = body as { success: boolean; data?: T; error?: string };
      if (!envelope.success) {
        throw new ApiError(envelope.error ?? 'Unknown error', response.status, body);
      }
      // Some endpoints return { success: true } with no data field
      if ('data' in envelope) return envelope.data as T;
      return body as T;
    }

    return body as T;
  }

  async get<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>('GET', path, opts);
  }

  async post<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>('POST', path, opts);
  }

  async put<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>('PUT', path, opts);
  }

  async patch<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>('PATCH', path, opts);
  }

  async delete<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>('DELETE', path, opts);
  }
}

/** Singleton API client */
export const client = new HttpClient();
