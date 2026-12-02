import { useEffect } from 'react';
import axios, { AxiosHeaders } from 'axios';
import type { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { apiBaseUrl } from '@/lib/apiBaseUrl';
import { useAuthHeaders } from '@/lib/auth';
import type { AuthHeaders } from '@/lib/auth';
import { notifyForbidden, notifyUnauthorized, refreshCsrf } from '@/lib/auth/implementation';

// Create axios instance
export const apiClient = axios.create({
  baseURL: `${apiBaseUrl}/api`,
  withCredentials: true,
});

// Module-level auth headers getter reference — updated synchronously during render
// so it's available before any child useEffect fires (eliminates the race
// condition where child effects called the API before the parent's useEffect
// registered the interceptor).
let headerGetter: AuthHeaders | null = null;

// Register the request interceptor once at module load. It always exists, but
// only attaches the auth headers when headerGetter has been set by useAuthenticatedApi().
apiClient.interceptors.request.use(async (config) => {
  if (headerGetter) {
    const headers = await headerGetter();
    for (const [name, value] of Object.entries(headers)) {
      config.headers.set(name, value);
    }
  }
  return config;
});

// The two refusals of the OIDC CSRF guard, each with a fixed sentence: the
// backend's own text is not shown for them.
const REFUSAL_SENTENCES: Readonly<Record<string, string>> = {
  csrf_token: 'Your session changed. Reload the page and try again.',
  cross_site: "The request was refused because it did not come from the console's own address.",
};

/** The fixed sentence for a 403 whose body names a known refusal code, else null. */
function refusalSentence(status: unknown, data: unknown): string | null {
  if (status !== 403 || typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(REFUSAL_SENTENCES, code)
    ? REFUSAL_SENTENCES[code]
    : null;
}

// Response error interceptor: surface the backend's error message so catch
// blocks that read err.message get the real detail instead of "Request failed
// with status code 400". A CSRF-guard refusal gets its fixed sentence instead.
apiClient.interceptors.response.use(undefined, (error) => {
  const sentence = refusalSentence(error?.response?.status, error?.response?.data);
  const serverMsg = error?.response?.data?.error;
  if (sentence) {
    error.message = sentence;
  } else if (serverMsg && typeof serverMsg === 'string') {
    error.message = serverMsg;
  }
  return Promise.reject(error);
});

const AUTH_REDIRECT_CODE = 'ERR_AUTH_REDIRECT';

/**
 * The sentence this client put in place of the error's own text, or null:
 * the fixed sentence of a CSRF-guard refusal, or the one for an answer that
 * is not JSON (an auth redirect). A page that shows errors prefers it to the
 * backend's text.
 */
export function clientErrorSentence(error: unknown): string | null {
  if (!axios.isAxiosError(error)) return null;
  if (error.code === AUTH_REDIRECT_CODE) return error.message;
  return refusalSentence(error.response?.status, error.response?.data);
}

// Response interceptor: catch auth redirects (302) that axios follows silently.
// When Clerk returns a redirect, the final response is often HTML — detect this
// and throw a clear error instead of letting callers parse undefined fields.
apiClient.interceptors.response.use((response) => {
  // axios 1.16+ widened header value types to `string | number | true |
  // string[] | AxiosHeaders` to reflect HTTP semantics, so .includes() is
  // no longer guaranteed. Content-Type is always a string in practice, but
  // narrow defensively so .includes() is callable without `any`.
  const ctHeader = response.headers['content-type'];
  const ct = typeof ctHeader === 'string' ? ctHeader : '';
  if (response.config.responseType !== 'blob' && !ct.includes('application/json') && response.config.url) {
    throw new axios.AxiosError(
      'Session expired or authentication failed',
      AUTH_REDIRECT_CODE,
      response.config,
      response.request,
      response,
    );
  }
  return response;
});

// A request sent again after a CSRF refusal carries this flag in its config,
// so it is never sent a third time. Axios keeps unknown config keys and sends
// none of them: it is neither a header nor a parameter.
type RepeatableConfig = InternalAxiosRequestConfig & { csrfRepeated?: boolean };

/** True for the backend's refusal of a stale or missing CSRF token. */
function isCsrfRefusal(error: AxiosError): boolean {
  if (error.response?.status !== 403) return false;
  const body: unknown = error.response.data;
  return typeof body === 'object' && body !== null && (body as { code?: unknown }).code === 'csrf_token';
}

/** True for a 403 whose body is not an object with a string code: a refused permission, not a guard's refusal. */
function isPermissionRefusal(error: AxiosError): boolean {
  if (error.response?.status !== 403) return false;
  const body: unknown = error.response.data;
  return typeof body !== 'object' || body === null || typeof (body as { code?: unknown }).code !== 'string';
}

/**
 * True when the request can be sent a second time: not aborted, and its body
 * can be read again. A string, FormData, Blob or ArrayBuffer can; a stream is
 * used up by the first attempt.
 */
function canRepeat(config: RepeatableConfig): boolean {
  if (config.signal?.aborted) return false;
  return !(typeof ReadableStream !== 'undefined' && config.data instanceof ReadableStream);
}

// Response error interceptor for the sign-in modes that need it (OIDC; Clerk
// has neither method, so nothing changes there). Registered after the two
// above, so the error it sees already carries the backend's message.
// - A 401 may mean the session ended: the mode is told (OIDC reads the
//   session route again), and the error is rejected as before.
// - A 403 without a code means a permission was refused: the role the
//   console shows may be out of date (OIDC re-reads the session), and the
//   error is rejected as before. Never repeated.
// - A 403 with code 'csrf_token' means the CSRF token went stale: the mode
//   fetches a new one, and when it says so the same request is sent once more,
//   without the old token. The request interceptor runs again and sets the
//   new one, or none.
apiClient.interceptors.response.use(undefined, async (error: unknown) => {
  if (!axios.isAxiosError(error) || !error.response) return Promise.reject(error);
  if (error.response.status === 401) {
    try {
      notifyUnauthorized();
    } catch {
      // The caller must still get the 401, whatever the mode did with it.
    }
    return Promise.reject(error);
  }
  if (isPermissionRefusal(error)) {
    notifyForbidden();
    return Promise.reject(error);
  }
  const config = error.config as RepeatableConfig | undefined;
  if (!config || config.csrfRepeated || !isCsrfRefusal(error) || !canRepeat(config)) {
    return Promise.reject(error);
  }
  const refreshed = await refreshCsrf().catch(() => false);
  // The caller may have aborted while the token was fetched.
  if (!refreshed || !canRepeat(config)) return Promise.reject(error);
  // A copy: the refused request's own headers stay as they were sent.
  const headers = new AxiosHeaders(config.headers);
  headers.delete('X-CSRF-Token');
  const again: RepeatableConfig = { ...config, headers, csrfRepeated: true };
  return apiClient.request(again);
});

export function useAuthenticatedApi() {
  const getHeaders = useAuthHeaders();

  // Set synchronously during render — runs in AppContent's render pass,
  // which completes before any child useEffect fires.
  headerGetter = getHeaders;

  // Register again in the effect's set-up: React StrictMode runs effects as
  // set-up, clean-up, set-up, and the clean-up below would otherwise leave the
  // getter empty after mount. The clean-up clears the getter only while it is
  // still this effect's own, so a newer render's getter is never removed, and
  // a stale one is not called after unmount.
  useEffect(() => {
    headerGetter = getHeaders;
    return () => {
      if (headerGetter === getHeaders) headerGetter = null;
    };
  }, [getHeaders]);
}
