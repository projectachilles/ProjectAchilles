// Where sign-in starts and where it returns to, and the rule that one tab at a
// time starts it by itself. Each start makes the backend set a transaction
// cookie, and those cookies share a 4 KB budget, so a browser that reopens ten
// tabs of the console must not send ten sign-ins at once.
import { apiBaseUrl } from '../boot';

/** localStorage key of the last start by any tab of this console. Holds a timestamp only. */
export const SIGN_IN_START_KEY = 'achilles-sign-in-started';

// How long a recorded start holds back the other tabs.
const HOLD_MS = 15_000;
// The backend keeps a return address of at most this many bytes.
const MAX_RETURN_TO_BYTES = 512;
const FALLBACK = '/dashboard';
// The console's own sign-in and result pages: returning to one of them after
// sign-in would start sign-in again or show a result that no longer holds.
const AUTH_PAGES = ['/sign-in', '/sign-up', '/signed-out', '/no-access'];

/**
 * The address to return to after sign-in: the value when it is a path of this
 * site that the backend keeps as it is, else '/dashboard'. It follows the
 * backend's rule (a single leading slash, no backslash or control character,
 * at most 512 bytes, not under /api) and also refuses the sign-in pages.
 */
export function safeReturnTo(value: string | null): string {
  if (typeof value !== 'string') return FALLBACK;
  if (!value.startsWith('/') || value.startsWith('//')) return FALLBACK;
  if (value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return FALLBACK;
  // Measured as the backend measures it: the UTF-8 bytes of its JSON text,
  // without the quotes.
  if (new TextEncoder().encode(JSON.stringify(value)).length - 2 > MAX_RETURN_TO_BYTES) return FALLBACK;
  const base = 'http://return-to.invalid';
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return FALLBACK;
  }
  if (url.origin !== base) return FALLBACK;
  // The router matches paths in any letter case, so the check does too.
  const path = url.pathname.toLowerCase();
  if (path === '/api' || path.startsWith('/api/')) return FALLBACK;
  if (AUTH_PAGES.some((page) => path === page || path.startsWith(`${page}/`))) return FALLBACK;
  return value;
}

/** The backend address that starts sign-in and comes back to `returnTo`. */
export function signInUrl(returnTo: string): string {
  return `${apiBaseUrl}/api/auth/oidc/login?returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * True when this tab may start sign-in now: no tab recorded a start in the
 * last 15 seconds. Records this tab's start when it says yes. When the browser
 * keeps no localStorage (or refuses it) every tab may start.
 */
export function claimSignInStart(now: number = Date.now()): boolean {
  try {
    const last = Number(localStorage.getItem(SIGN_IN_START_KEY));
    // A missing or unreadable value is 0. A time ahead of this one, from a
    // clock that was turned back, holds nothing.
    if (last > 0 && last <= now && now - last < HOLD_MS) return false;
    localStorage.setItem(SIGN_IN_START_KEY, String(Math.floor(now)));
  } catch {
    // Storage is off or full: starting is better than never starting.
  }
  return true;
}
