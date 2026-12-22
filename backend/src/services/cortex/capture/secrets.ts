// Keeps credentials out of what the capture script prints.

export interface CaptureSecrets {
  /** The API key and the tenant's host: removed wherever they stand. */
  plain: string[];
  /** Can be as short as one digit, so it is removed only as a whole word. */
  keyId: string;
}

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function stripSecrets(text: string, secrets: CaptureSecrets): string {
  const plain = secrets.plain.flatMap((s) => [s, encodeURIComponent(s)]).filter(Boolean).sort((a, b) => b.length - a.length);
  const stripped = plain.reduce((t, secret) => t.replace(new RegExp(literal(secret), 'gi'), '[redacted]'), text);
  if (!secrets.keyId) return stripped;
  return stripped.replace(new RegExp(`(?<![a-z0-9])${literal(secrets.keyId)}(?![a-z0-9])`, 'gi'), '[redacted]');
}
