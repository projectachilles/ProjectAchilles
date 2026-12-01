import { useEffect } from 'react';
import axios from 'axios';
import { useAuthHeaders } from '@/lib/auth';
import type { AuthHeaders } from '@/lib/auth';

// Resolve API base URL: runtime env (Docker/PaaS entrypoint) → build-time env → relative path
const apiBaseUrl = window.__env__?.VITE_API_URL || import.meta.env.VITE_API_URL || '';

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

// Response error interceptor: surface the backend's error message so catch
// blocks that read err.message get the real detail instead of "Request failed
// with status code 400".
apiClient.interceptors.response.use(undefined, (error) => {
  const serverMsg = error?.response?.data?.error;
  if (serverMsg && typeof serverMsg === 'string') {
    error.message = serverMsg;
  }
  return Promise.reject(error);
});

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
      'ERR_AUTH_REDIRECT',
      response.config,
      response.request,
      response,
    );
  }
  return response;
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
