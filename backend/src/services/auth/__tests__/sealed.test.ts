import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { seal, unseal } from '../sealed.js';

const original = process.env.ENCRYPTION_SECRET;

describe('sealed values', () => {
  beforeEach(() => { process.env.ENCRYPTION_SECRET = 'k'.repeat(40); });
  afterEach(() => {
    if (original === undefined) delete process.env.ENCRYPTION_SECRET;
    else process.env.ENCRYPTION_SECRET = original;
  });

  it('round-trips', () => expect(unseal('oidc-tx-v1', seal('oidc-tx-v1', '{"a":1}'))).toBe('{"a":1}'));
  it('round-trips an empty text', () => expect(unseal('p', seal('p', ''))).toBe(''));
  it('round-trips non-ASCII text', () => expect(unseal('p', seal('p', 'héllo ✓'))).toBe('héllo ✓'));
  it('is different every time', () => expect(seal('p', 'x')).not.toBe(seal('p', 'x')));
  it('is cookie-safe', () => expect(seal('p', 'x'.repeat(500))).toMatch(/^[A-Za-z0-9_-]+$/));

  it('returns null for another purpose, a changed byte, garbage, or another secret', () => {
    const s = seal('p', 'x');
    expect(unseal('q', s)).toBeNull();
    expect(unseal('p', s.slice(0, -2) + (s.endsWith('AA') ? 'BB' : 'AA'))).toBeNull();
    for (const g of ['', 'abc', '....', 'a'.repeat(10_000)]) expect(unseal('p', g)).toBeNull();
    process.env.ENCRYPTION_SECRET = 'z'.repeat(40);
    expect(unseal('p', s)).toBeNull();
  });

  it('seal throws without a usable secret', () => {
    delete process.env.ENCRYPTION_SECRET;
    expect(() => seal('p', 'x')).toThrow();
    process.env.ENCRYPTION_SECRET = 'short';
    expect(() => seal('p', 'x')).toThrow();
  });

  it('unseal returns null without a usable secret', () => {
    const s = seal('p', 'x');
    delete process.env.ENCRYPTION_SECRET;
    expect(unseal('p', s)).toBeNull();
    process.env.ENCRYPTION_SECRET = 'short';
    expect(unseal('p', s)).toBeNull();
  });

  it('returns null when the IV, the tag or the ciphertext is truncated', () => {
    const raw = Buffer.from(seal('p', 'hello world'), 'base64url');
    const cut = (from: number, to: number) =>
      Buffer.concat([raw.subarray(0, from), raw.subarray(to)]).toString('base64url');
    expect(unseal('p', cut(0, 1))).toBeNull(); // IV loses its first byte
    expect(unseal('p', cut(11, 12))).toBeNull(); // IV loses its last byte
    expect(unseal('p', cut(12, 13))).toBeNull(); // tag loses a byte
    expect(unseal('p', cut(27, 28))).toBeNull(); // tag loses its last byte
    expect(unseal('p', raw.subarray(0, raw.length - 1).toString('base64url'))).toBeNull(); // ciphertext
    expect(unseal('p', raw.subarray(0, 28).toString('base64url'))).toBeNull(); // no ciphertext
    expect(unseal('p', raw.subarray(0, 20).toString('base64url'))).toBeNull(); // under 28 bytes
  });
});
