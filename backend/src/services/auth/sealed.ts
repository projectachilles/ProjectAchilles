/**
 * Seals a short text for one named purpose: AES-256-GCM, a key per purpose.
 * Used for the cookie that carries the sign-in transaction.
 *
 * Separate from services/shared/encryption.ts on purpose: its decrypt() falls
 * back to legacy keys (one derived from the host and user name), and nothing
 * like that may ever open a sealed value. unseal() has no fallback.
 */

import * as crypto from 'crypto';

const SALT = 'projectachilles-sealed-v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SEALED_CHARS = 8192;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The key for one purpose, from the secret as it is now. Throws when the secret is unusable. */
function keyFor(purpose: string): Buffer {
  const secret = process.env.ENCRYPTION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('ENCRYPTION_SECRET must be set and at least 32 characters to seal a value');
  }
  return Buffer.from(crypto.hkdfSync('sha256', secret, SALT, purpose, 32));
}

/** Encrypts and authenticates `plaintext` for `purpose`. Returns base64url of iv | tag | ciphertext. */
export function seal(purpose: string, plaintext: string): string {
  const key = keyFor(purpose);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(purpose, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

/** The text sealed for `purpose`, or null for anything else. Never throws. */
export function unseal(purpose: string, sealed: string): string | null {
  try {
    if (typeof sealed !== 'string' || sealed.length === 0 || sealed.length > MAX_SEALED_CHARS) return null;
    if (!BASE64URL.test(sealed)) return null;
    const raw = Buffer.from(sealed, 'base64url');
    if (raw.length < IV_BYTES + TAG_BYTES) return null;
    const key = keyFor(purpose);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(purpose, 'utf8'));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
