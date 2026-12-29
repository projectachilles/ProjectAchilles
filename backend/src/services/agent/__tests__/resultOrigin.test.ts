import { describe, it, expect } from 'vitest';
import { RESULT_TIME_SLACK_MS, resultCompletedAt, resultHostname } from '../resultOrigin.js';

describe('the host a result is recorded under', () => {
  const others = ['VICTIM', 'other.example.local'];
  it.each([
    ['its own name', 'HOST-A', 'HOST-A'],
    ['its own name in another case, with a domain', 'host-a.example.local', 'host-a.example.local'],
    ['a new name nobody has: a renamed machine', 'HOST-NEW', 'HOST-NEW'],
    ['another agent\'s name', 'VICTIM', 'HOST-A'],
    ['another agent\'s name in another case', 'victim', 'HOST-A'],
    ['another agent\'s name with a domain, which alert matching ignores', 'victim.anything', 'HOST-A'],
    ['another agent\'s name without its domain', 'OTHER', 'HOST-A'],
    ['no name', '', 'HOST-A'],
    ['no name at all', undefined, 'HOST-A'],
  ])('%s', (_name, reported, recorded) => {
    expect(resultHostname(reported, 'HOST-A', others)).toBe(recorded);
  });

  it('two machines with one name each keep it', () => {
    expect(resultHostname('HOST-A', 'HOST-A', ['host-a'])).toBe('HOST-A');
  });
});

describe('the end of a run', () => {
  const NOW = Date.parse('2026-12-29T12:00:00.000Z');
  const RECEIPT = new Date(NOW).toISOString();
  const HANDED_OUT = '2026-12-29 11:00:00'; // as SQLite's datetime('now') writes it
  const at = (ms: number) => new Date(ms).toISOString();
  const from = Date.parse('2026-12-29T11:00:00.000Z');

  it.each([
    ['while the task was held', '2026-12-29T11:30:00.123456789Z'],
    ['with an offset', '2026-12-29T06:30:00-05:00'],
    ['just before the hand-out, by a clock that is behind', at(from - RESULT_TIME_SLACK_MS)],
    ['just after now, by a clock that is ahead', at(NOW + RESULT_TIME_SLACK_MS)],
  ])('stays as reported: %s', (_name, end) => {
    expect(resultCompletedAt(end, HANDED_OUT, NOW)).toBe(end);
  });

  it.each([
    ['before the hand-out', at(from - RESULT_TIME_SLACK_MS - 1)],
    ['in the future', at(NOW + RESULT_TIME_SLACK_MS + 1)],
    ['not a date', 'yesterday'],
    ['a date in another form', 'Dec 29 2026 11:30'],
    ['missing', undefined],
  ])('is the time of receipt: %s', (_name, end) => {
    expect(resultCompletedAt(end, HANDED_OUT, NOW)).toBe(RECEIPT);
  });

  it('a result sent days later keeps its time', () => {
    expect(resultCompletedAt('2026-12-20T10:05:00Z', '2026-12-20 10:00:00', NOW)).toBe('2026-12-20T10:05:00Z');
  });

  it('reads a hand-out time in ISO form too, and only bounds by now without one', () => {
    expect(resultCompletedAt('2026-12-29T10:00:00Z', '2026-12-29T11:00:00.000Z', NOW)).toBe(RECEIPT);
    expect(resultCompletedAt('2026-12-01T10:00:00Z', null, NOW)).toBe('2026-12-01T10:00:00Z');
  });
});
