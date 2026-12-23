import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { computeCortexProtectionScore } from '../protection-score.js';
import type { CortexProtectionCheckId } from '../../../types/cortex.js';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const endpoint = (over: Record<string, unknown> = {}) => ({
  endpoint_id: 'e1', endpoint_status: 'CONNECTED', last_seen: NOW - DAY, operational_status: 'PROTECTED',
  content_status: 'UP_TO_DATE', assigned_prevention_policy: 'Example policy', ...over,
});
const score = (...endpoints: Record<string, unknown>[]) => computeCortexProtectionScore(endpoints, NOW);
const check = (id: CortexProtectionCheckId, ...endpoints: Record<string, unknown>[]) => {
  const { evaluated, passed } = score(...endpoints).checks.find((c) => c.id === id)!;
  return { evaluated, passed };
};
const PASS = { evaluated: 1, passed: 1 };
const FAIL = { evaluated: 1, passed: 0 };
const SKIPPED = { evaluated: 0, passed: 0 };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

describe('computeCortexProtectionScore', () => {
  it('is the share of endpoints passing every evaluated check, with one decimal', () => {
    expect(score(endpoint(), endpoint(), endpoint({ operational_status: 'UNPROTECTED' }))).toMatchObject({
      score: 66.7, protected: 2, scored: 3, total: 3,
    });
    expect(score(endpoint()).checks.map((c) => c.id)).toEqual(['reporting', 'operational', 'content_up_to_date', 'prevention_policy']);
  });

  it('is null when no endpoint could be scored', () => {
    expect(score()).toMatchObject({ score: null, protected: 0, scored: 0, total: 0 });
    expect(score({ endpoint_id: 'e1' })).toMatchObject({ score: null, scored: 0, total: 1 });
  });

  it('uninstalled endpoints are left out', () => {
    expect(score(endpoint(), endpoint({ endpoint_status: 'Uninstalled', operational_status: 'UNPROTECTED' }))).toMatchObject({
      score: 100, scored: 1, total: 1,
    });
  });

  it('an endpoint seen 8 days ago fails reporting, one seen 7 days ago passes', () => {
    expect(check('reporting', endpoint({ last_seen: NOW - 8 * DAY }))).toEqual(FAIL);
    expect(check('reporting', endpoint({ last_seen: NOW - 7 * DAY }))).toEqual(PASS);
  });

  it.each([undefined, null, 0, 'soon', {}])('a last_seen of %j is not a date: reporting is skipped', (last_seen) => {
    expect(check('reporting', endpoint({ last_seen }))).toEqual(SKIPPED);
  });

  it.each([
    ['operational', 'operational_status', 'protected', PASS],
    ['operational', 'operational_status', 'PARTIALLY_PROTECTED', FAIL],
    ['operational', 'operational_status', 'Partially protected', FAIL],
    ['operational', 'operational_status', 'unprotected', FAIL],
    ['content_up_to_date', 'content_status', 'Up-to-date', PASS],
    ['content_up_to_date', 'content_status', 'OUTDATED', FAIL],
    ['content_up_to_date', 'content_status', 'out of date', FAIL],
    ['prevention_policy', 'assigned_prevention_policy', 'Example policy', PASS],
    ['prevention_policy', 'assigned_prevention_policy', '', FAIL],
    ['prevention_policy', 'assigned_prevention_policy', undefined, SKIPPED],
    ['prevention_policy', 'assigned_prevention_policy', null, SKIPPED],
  ] as const)('%s: %s %j', (id, field, value, expected) => {
    expect(check(id, endpoint({ [field]: value }))).toEqual(expected);
  });

  it('an unknown operational status is skipped, not failed, and logged once', () => {
    const odd = endpoint({ operational_status: 'EXAMPLE_NEW_STATE' });
    expect(check('operational', odd, odd)).toEqual(SKIPPED);
    expect(score(odd).score).toBe(100);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('example_new_state');
  });

  it('an absent status is skipped without a warning', () => {
    expect(score(endpoint({ operational_status: undefined, content_status: null })).score).toBe(100);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an isolated endpoint can be protected', () => {
    expect(score(endpoint({ is_isolated: 'AGENT_ISOLATED' })).score).toBe(100);
  });
});
