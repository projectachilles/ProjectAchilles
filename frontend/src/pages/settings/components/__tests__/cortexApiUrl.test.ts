import { describe, it, expect } from 'vitest';
import { correctCortexApiUrl } from '../cortexApiUrl';

const API = 'https://api-acme.xdr.eu.paloaltonetworks.com';

describe('correctCortexApiUrl', () => {
  it.each([
    ['a console host', 'https://acme.xdr.eu.paloaltonetworks.com', /added “api-”/],
    ['a path and query', `${API}/dashboard?tab=1#x`, /removed what followed the host/],
    ['a trailing slash', `${API}/`, /removed what followed the host/],
    ['a missing https://', 'api-acme.xdr.eu.paloaltonetworks.com', /added “https:\/\/”/],
    ['capital letters', 'https://API-Acme.xdr.eu.paloaltonetworks.com', /lower case/],
  ])('corrects %s and says so', (_name, input, note) => {
    const result = correctCortexApiUrl(input);
    expect(result.url).toBe(API);
    expect(result.note).toMatch(note);
  });

  it('names every correction of a pasted console page', () => {
    const { url, note } = correctCortexApiUrl(' https://acme.xdr.eu.paloaltonetworks.com/alerts ');
    expect(url).toBe(API);
    expect(note).toMatch(/added “api-”.*removed what followed the host/);
  });

  it('leaves a correct URL without a note', () => {
    expect(correctCortexApiUrl(API)).toEqual({ url: API, note: null });
  });

  it.each([
    '', 'not a url', 'https://example.com/path', 'http://acme.xdr.eu.paloaltonetworks.com',
    'https://user:pw@acme.xdr.eu.paloaltonetworks.com', 'https://acme.xdr.eu.paloaltonetworks.com:8443',
    'https://paloaltonetworks.com.example.com', 'https://paloaltonetworks.com',
  ])('leaves %j as typed, for the backend to refuse', (input) => {
    expect(correctCortexApiUrl(input)).toEqual({ url: input, note: null });
  });
});
