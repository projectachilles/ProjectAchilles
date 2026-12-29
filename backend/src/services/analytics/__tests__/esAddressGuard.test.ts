import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import type { AnalyticsSettings } from '../../../types/analytics.js';

// The real Elasticsearch client against a real socket; only name resolution is scripted.
type Answer = Array<{ address: string; family: number }>;
let answers: Answer[] = [];
const lookup = vi.fn((_host: string, _options: unknown, cb: (err: Error | null, found: Answer) => void) => {
  cb(null, answers.length > 1 ? answers.shift()! : answers[0]);
});
vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns')>();
  return { ...actual, lookup, default: { ...actual, lookup } };
});

const { createEsClient } = await import('../client.js');
const { assertNodeAddressAllowed, isRefusedAddress } = await import('../esAddressGuard.js');

const LOCAL: Answer = [{ address: '127.0.0.1', family: 4 }];
const METADATA: Answer = [{ address: '169.254.169.254', family: 4 }];
const REFUSED = /link-local or cloud metadata address/;

let server: http.Server;
let requests: number;
const settings = (node: string): AnalyticsSettings => ({ connectionType: 'direct', node, indexPattern: 'x-*', configured: true });
const clientFor = (host: string) => createEsClient(settings(`http://${host}:${(server.address() as AddressInfo).port}`));
const info = (client: ReturnType<typeof createEsClient>) => client.info({}, { maxRetries: 0, requestTimeout: 2000 });

beforeEach(async () => {
  requests = 0;
  lookup.mockClear();
  server = http.createServer((_req, res) => {
    requests++;
    // The connection is not kept, so the next request resolves the name again.
    res.writeHead(200, { 'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch', connection: 'close' });
    res.end('{"version":{"number":"8.17.0"}}');
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
});
afterEach(() => new Promise((resolve) => { server.close(resolve); }));

describe('the address the Elasticsearch client connects to', () => {
  it('a name that resolves to a private address connects: an Elasticsearch on the same network is a documented setup', async () => {
    answers = [LOCAL];
    await expect(info(clientFor('elasticsearch'))).resolves.toMatchObject({ version: { number: '8.17.0' } });
    expect(requests).toBe(1);
  });

  it('a name that resolves to the metadata service is refused before any connection', async () => {
    answers = [METADATA];
    await expect(info(clientFor('es.example.com'))).rejects.toThrow(REFUSED);
  });

  it('one refused address among several is enough', async () => {
    answers = [[...LOCAL, ...METADATA]];
    await expect(info(clientFor('es.example.com'))).rejects.toThrow(REFUSED);
    expect(requests).toBe(0);
  });

  it('a name that changes its answer after a good connection is checked again (DNS rebinding)', async () => {
    answers = [LOCAL, METADATA];
    const client = clientFor('es.example.com');
    await info(client);
    await expect(info(client)).rejects.toThrow(REFUSED);
    expect(requests).toBe(1);
  });

  it('the host a Cloud ID names is checked too', async () => {
    answers = [METADATA];
    const cloudId = `x:${Buffer.from('es.example.com$abc$def').toString('base64')}`;
    const client = createEsClient({ connectionType: 'cloud', cloudId, apiKey: 'k', indexPattern: 'x-*', configured: true });
    await expect(info(client)).rejects.toThrow(REFUSED);
  });

  it.each([
    'http://169.254.169.254', 'http://2852039166:9200', 'http://[::ffff:169.254.169.254]:9200', 'http://[fe80::1]', 'http://[fd00:ec2::254]',
    'http://0.0.0.0:9200', 'http://[::]:9200', 'http://100.100.100.200',
  ])('an address in the URL itself is refused, as no lookup sees it: %s', (node) => {
    expect(() => assertNodeAddressAllowed(node)).toThrow(REFUSED);
    expect(() => createEsClient(settings(node))).toThrow(REFUSED);
  });

  it.each(['http://127.0.0.1:9200', 'http://10.0.0.5:9200', 'http://[::1]:9200', 'http://[fd12::1]:9200', 'https://203.0.113.9', 'http://elasticsearch:9200'])(
    'allowed: %s', (node) => { expect(() => assertNodeAddressAllowed(node)).not.toThrow(); },
  );

  it('a zone index does not hide a link-local address', () => {
    expect(isRefusedAddress('fe80::1%eth0')).toBe(true);
  });
});
