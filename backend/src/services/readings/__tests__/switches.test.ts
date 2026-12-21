import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmationAvailable, manualOverridesAvailable, overridesHonoured } from '../config.js';
import { CONFIRMED_SOURCE, EDR_VENDOR_KEYS, evidenceSourceKeys, setAsideFields } from '../../outcomes/vendors.js';

afterEach(() => vi.unstubAllEnvs());

describe('the two switches', () => {
  it('are off with nothing set: no override is read anywhere', () => {
    expect(process.env.RUN_READINGS_CONFIRM).toBeUndefined();
    expect(process.env.MANUAL_VERDICT_OVERRIDES).toBeUndefined();
    expect([confirmationAvailable(), manualOverridesAvailable(), overridesHonoured()]).toEqual([false, false, false]);
    // The same list object, so every clause and _source list is what it was before overrides existed.
    expect(evidenceSourceKeys()).toBe(EDR_VENDOR_KEYS);
    expect(setAsideFields()).toEqual([]);
  });

  it('turn on only with the exact value "true"', () => {
    for (const value of ['1', 'yes', 'TRUE', ' true', 'true ', 'on', '']) {
      vi.stubEnv('MANUAL_VERDICT_OVERRIDES', value);
      expect(manualOverridesAvailable()).toBe(false);
    }
    vi.stubEnv('MANUAL_VERDICT_OVERRIDES', 'true');
    expect(manualOverridesAvailable()).toBe(true);
  });

  it('a manual change alone makes the rules read overrides, without letting anyone confirm a proposal', () => {
    vi.stubEnv('MANUAL_VERDICT_OVERRIDES', 'true');
    expect(confirmationAvailable()).toBe(false);
    expect(overridesHonoured()).toBe(true);
    expect(evidenceSourceKeys()).toEqual([...EDR_VENDOR_KEYS, CONFIRMED_SOURCE]);
    expect(setAsideFields()).not.toEqual([]);
  });

  it('confirming alone makes the rules read overrides too, as before', () => {
    vi.stubEnv('RUN_READINGS_CONFIRM', 'true');
    expect(manualOverridesAvailable()).toBe(false);
    expect(overridesHonoured()).toBe(true);
    expect(evidenceSourceKeys()).toEqual([...EDR_VENDOR_KEYS, CONFIRMED_SOURCE]);
  });
});
