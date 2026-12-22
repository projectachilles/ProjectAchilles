import { describe, it, expect } from 'vitest';
import { stripSecrets } from '../secrets.js';

const secrets = { plain: ['EXAMPLE-KEY+1', 'api-example.xdr.us.paloaltonetworks.com'], keyId: '7' };

describe('stripSecrets', () => {
  it('removes the key wherever it stands, also next to other characters or encoded', () => {
    for (const text of ['Bearer%20EXAMPLE-KEY+1', 'xEXAMPLE-KEY+12', 'key=EXAMPLE-KEY%2B1&a', 'example-key+1']) {
      expect(stripSecrets(text, secrets)).toContain('[redacted]');
      expect(stripSecrets(text, secrets).toLowerCase()).not.toContain('example-key');
    }
  });

  it('removes the host in any case', () => {
    expect(stripSecrets('ENOTFOUND API-example.xdr.us.paloaltonetworks.com.', secrets)).toBe('ENOTFOUND [redacted].');
  });

  it('removes the key id only as a whole word', () => {
    expect(stripSecrets('id 7, HTTP 477, "7"', secrets)).toBe('id [redacted], HTTP 477, "[redacted]"');
  });
});
