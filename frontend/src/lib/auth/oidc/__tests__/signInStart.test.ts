import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The API base comes from the environment; pin it so a local VITE_API_URL
// cannot change the addresses these tests expect.
vi.mock('@/lib/apiBaseUrl', () => ({ apiBaseUrl: '' }));

import {
  SIGNED_OUT_KEY,
  SIGN_IN_START_KEY,
  claimSignInStart,
  clearDeliberateSignOut,
  deliberateSignOutAt,
  hasDeliberateSignOut,
  markDeliberateSignOut,
  noteSignInClick,
  recordSignInStart,
  resetSignInClickForTests,
  safeReturnTo,
  signInUrl,
  takeSignInClick,
} from '@/lib/auth/oidc/signInStart';

beforeEach(() => {
  localStorage.clear();
  resetSignInClickForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('safeReturnTo', () => {
  it.each([
    ['/tests?x=1', '/tests?x=1'],
    [null, '/dashboard'],
    ['', '/dashboard'],
    ['tests', '/dashboard'],
    ['//evil.example', '/dashboard'],
    ['/\\evil.example', '/dashboard'],
    ['https://evil.example', '/dashboard'],
    ['/sign-in', '/dashboard'],
    ['/sign-in?returnTo=/x', '/dashboard'],
    ['/signed-out', '/dashboard'],
    ['/no-access', '/dashboard'],
    ['/api/auth/session', '/dashboard'],
    ['/' + 'a'.repeat(600), '/dashboard'],
  ])('safeReturnTo(%j) is %j', (value, expected) => {
    expect(safeReturnTo(value)).toBe(expected);
  });

  it.each([
    ['/sign-up', 'the sign-up page'],
    ['/sign-in/factor-one', 'a path under the sign-in page'],
    ['/Sign-In', 'the sign-in page in other letter case'],
    ['/signed-out?reason=expired', 'the signed-out page with a query'],
    ['/no-access/x', 'a path under the no-access page'],
    ['/API/agent', '/api in capitals'],
    ['/api', '/api alone'],
    ['/api?x=1', '/api with a query'],
    ['/./api/x', '/api behind a dot segment'],
    ['/tests\u0000', 'a control character'],
    ['/tests\nx', 'a line break'],
    ['/tests\u007f', 'a delete character'],
  ])('refuses %j (%s)', (value) => {
    expect(safeReturnTo(value)).toBe('/dashboard');
  });

  it.each([
    ['/dashboard', '/dashboard'],
    ['/agents?tag=x', '/agents?tag=x'],
    ['/tests/abc#stage-1', '/tests/abc#stage-1'],
    ['/apiary', '/apiary'],
    ['/sign-inside', '/sign-inside'],
  ])('keeps %j', (value, expected) => {
    expect(safeReturnTo(value)).toBe(expected);
  });

  it('counts the length in UTF-8 bytes, up to 512', () => {
    // 'é' is two bytes in UTF-8: 1 + 2 * 255 = 511 bytes, then 513.
    const fits = '/' + 'é'.repeat(255);
    expect(safeReturnTo(fits)).toBe(fits);
    expect(safeReturnTo(fits + 'é')).toBe('/dashboard');
    const exact = '/' + 'a'.repeat(511);
    expect(safeReturnTo(exact)).toBe(exact);
    expect(safeReturnTo(exact + 'a')).toBe('/dashboard');
  });
});

describe('signInUrl', () => {
  it('builds the backend sign-in address', () =>
    expect(signInUrl('/tests?x=1')).toBe('/api/auth/oidc/login?returnTo=%2Ftests%3Fx%3D1'));
});

describe('claimSignInStart', () => {
  it('one tab at a time: lets the first claim through and holds the next for 15 seconds', () => {
    expect(claimSignInStart(1000)).toBe(true);
    expect(claimSignInStart(1000 + 14_999)).toBe(false);
    expect(claimSignInStart(1000 + 15_000)).toBe(true);
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toMatch(/^\d+$/);          // a timestamp, nothing else
  });

  it('records the time of the claim it lets through, and not of one it holds', () => {
    claimSignInStart(1000);
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toBe('1000');
    claimSignInStart(5000);
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toBe('1000');
  });

  it('ignores a value that is not a timestamp', () => {
    localStorage.setItem(SIGN_IN_START_KEY, 'not a time');
    expect(claimSignInStart(1000)).toBe(true);
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toBe('1000');
  });

  it('ignores a start recorded in the future', () => {
    localStorage.setItem(SIGN_IN_START_KEY, String(1000 + 60_000));
    expect(claimSignInStart(1000)).toBe(true);
  });

  it('allows the start when localStorage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
    expect(claimSignInStart(1000)).toBe(true);
    expect(claimSignInStart(1001)).toBe(true);
  });

  it('allows the start when localStorage cannot be written', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    expect(claimSignInStart(1000)).toBe(true);
  });
});

describe('recordSignInStart', () => {
  it('records the time even while another start holds', () => {
    expect(claimSignInStart(1000)).toBe(true);
    recordSignInStart(5000);
    expect(localStorage.getItem(SIGN_IN_START_KEY)).toBe('5000');
    // The hold now runs from the recorded start.
    expect(claimSignInStart(5000 + 14_999)).toBe(false);
    expect(claimSignInStart(5000 + 15_000)).toBe(true);
  });

  it('ignores storage that cannot be written', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    expect(() => recordSignInStart(1000)).not.toThrow();
  });
});

describe('the sign-in click flag', () => {
  it('is one-shot: true once after a click, then false', () => {
    expect(takeSignInClick()).toBe(false);
    noteSignInClick();
    expect(takeSignInClick()).toBe(true);
    expect(takeSignInClick()).toBe(false);
  });

  it('is kept in memory only, never in storage', () => {
    noteSignInClick();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('is cleared by the test reset, as a fresh document has it', () => {
    noteSignInClick();
    resetSignInClickForTests();
    expect(takeSignInClick()).toBe(false);
  });
});

describe('the deliberate sign-out marker', () => {
  it('holds a timestamp only, under its own key', () => {
    expect(SIGNED_OUT_KEY).toBe('achilles-signed-out');
    expect(hasDeliberateSignOut()).toBe(false);
    markDeliberateSignOut(1234.7);
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBe('1234');
    expect(hasDeliberateSignOut()).toBe(true);
    clearDeliberateSignOut();
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBeNull();
    expect(hasDeliberateSignOut()).toBe(false);
  });

  it('clearing removes the key only when it is there, so other tabs hear of real changes only', () => {
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    clearDeliberateSignOut();
    expect(remove).not.toHaveBeenCalled();
    markDeliberateSignOut(1000);
    clearDeliberateSignOut();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('storage that cannot be read counts as not set, and no helper throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('SecurityError'); });
    expect(() => markDeliberateSignOut(1000)).not.toThrow();
    expect(hasDeliberateSignOut()).toBe(false);
    expect(() => clearDeliberateSignOut()).not.toThrow();
  });

  it('gives the time of the sign-out, or null when none is recorded, the value is not a number or storage cannot be read', () => {
    expect(deliberateSignOutAt()).toBeNull();
    markDeliberateSignOut(1234.7);
    expect(deliberateSignOutAt()).toBe(1234);
    localStorage.setItem(SIGNED_OUT_KEY, 'soon');
    expect(deliberateSignOutAt()).toBeNull();
    localStorage.setItem(SIGNED_OUT_KEY, '');
    expect(deliberateSignOutAt()).toBeNull();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
    expect(deliberateSignOutAt()).toBeNull();
  });
});
