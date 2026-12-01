// Where sign-in starts and where it returns to, and the rule that one tab at a
// time starts it by itself. Each start makes the backend set a transaction
// cookie, and those cookies share a 4 KB budget, so a browser that reopens ten
// tabs of the console must not send ten sign-ins at once.
import { apiBaseUrl } from '@/lib/apiBaseUrl';

/** localStorage key of the last start by any tab of this console. Holds a timestamp only. */
export const SIGN_IN_START_KEY = 'achilles-sign-in-started';

/** localStorage key set by a confirmed sign-out in any tab of this console. Holds a timestamp only. */
export const SIGNED_OUT_KEY = 'achilles-signed-out';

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
  } catch {
    // Storage is off: starting is better than never starting.
    return true;
  }
  recordSignInStart(now);
  return true;
}

/**
 * Records a start whatever the other tabs did, so that the hold runs from
 * now. A click starts sign-in even inside another tab's hold, and records it
 * this way. Storage errors are ignored.
 */
export function recordSignInStart(now: number = Date.now()): void {
  try {
    localStorage.setItem(SIGN_IN_START_KEY, String(Math.floor(now)));
  } catch {
    // Storage is off or full: nothing to hold the other tabs back with.
  }
}

/**
 * Records that the person signed out on purpose. Until a sign-in is started
 * by a click, or a session is seen again, no tab starts sign-in by itself.
 * Storage errors are ignored.
 */
export function markDeliberateSignOut(now: number = Date.now()): void {
  try {
    localStorage.setItem(SIGNED_OUT_KEY, String(Math.floor(now)));
  } catch {
    // Storage is off or full: the other tabs hear nothing now. They learn
    // that the session ended on their next read, and may then start sign-in
    // by themselves, as after any session that ended.
  }
}

/**
 * When the recorded deliberate sign-out happened, or null when none is
 * recorded. A value that is not a number, or storage that cannot be read,
 * counts as none.
 */
export function deliberateSignOutAt(): number | null {
  try {
    const value = localStorage.getItem(SIGNED_OUT_KEY);
    if (value === null || value.trim() === '') return null;
    const at = Number(value);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/** True while a deliberate sign-out is recorded. Storage that cannot be read counts as not recorded. */
export function hasDeliberateSignOut(): boolean {
  try {
    return localStorage.getItem(SIGNED_OUT_KEY) !== null;
  } catch {
    return false;
  }
}

/**
 * Forgets a deliberate sign-out. Removes the key only when it is there, so
 * that other tabs get a storage event only for a real change. Storage errors
 * are ignored.
 */
export function clearDeliberateSignOut(): void {
  try {
    if (localStorage.getItem(SIGNED_OUT_KEY) !== null) localStorage.removeItem(SIGNED_OUT_KEY);
  } catch {
    // Storage is off: there is nothing to forget.
  }
}

// Set when the person clicks a "Sign in" button on another page of this
// console, read once by the sign-in screen. It lives in module memory on
// purpose: a reload, Back or Forward into /sign-in, or a restored tab loads a
// fresh document without it, so none of them counts as a click. Router state
// would survive all three in the browser's history.
let signInClicked = false;

/** Notes that the person clicked to sign in; the sign-in screen then starts at once. */
export function noteSignInClick(): void {
  signInClicked = true;
}

/** True once after noteSignInClick(), then false until the next click. */
export function takeSignInClick(): boolean {
  const clicked = signInClicked;
  signInClicked = false;
  return clicked;
}

/** Forgets a click, as a fresh document has it. Tests only. */
export function resetSignInClickForTests(): void {
  signInClicked = false;
}
