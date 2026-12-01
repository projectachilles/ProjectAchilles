// backend/src/__tests__/serverInstallProxyHops.test.ts
import { describe, it, expect } from 'vitest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

const compose = readFileSync(
  fileURLToPath(new URL('../../../docker-compose.server.yml', import.meta.url)), 'utf8');

async function ipSeen(hops: number, forwardedFor: string): Promise<string> {
  const app = express();
  app.set('trust proxy', hops);
  app.get('/', (req, res) => { res.send(req.ip); });
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-forwarded-for': forwardedFor } });
    return await res.text();
  } finally {
    server.close();
  }
}

describe('server install: client address behind Caddy and nginx', () => {
  it('the server compose file tells the backend there are two proxies', () => {
    expect(compose).toMatch(/^\s*- TRUST_PROXY_HOPS=2\s*$/m);
  });
  it('with two hops the backend sees the client, with one it sees Caddy', async () => {
    expect(await ipSeen(2, '203.0.113.7, 172.18.0.5')).toBe('203.0.113.7');
    expect(await ipSeen(1, '203.0.113.7, 172.18.0.5')).toBe('172.18.0.5');
  });
  it('an address the client put in the header itself is never used', async () => {
    // Caddy replaces the header, so a forged value can only arrive further left.
    expect(await ipSeen(2, '198.51.100.9, 203.0.113.7, 172.18.0.5')).toBe('203.0.113.7');
  });
});
