import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer, globalAgent } from 'node:https';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import forge from 'node-forge';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { configFor, startFakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import type { FakeProvider } from '../../../__tests__/helpers/fakeOidcProvider.js';
import { createOidcClient } from '../oidcClient.js';
import { MAX_PROVIDER_RESPONSE_BYTES, providerFetch, providerTlsOptions } from '../providerFetch.js';

interface Ca { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey; pem: string }
interface ServerTls { key: string; cert: string }

function rsaKey() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  return { pem: privateKey, priv: forge.pki.privateKeyFromPem(privateKey), pub: forge.pki.publicKeyFromPem(publicKey) };
}

function newCert(pub: forge.pki.rsa.PublicKey): forge.pki.Certificate {
  const cert = forge.pki.createCertificate();
  cert.publicKey = pub;
  cert.serialNumber = `01${randomBytes(8).toString('hex')}`;
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 24 * 3600_000);
  return cert;
}

function makeCa(name: string): Ca {
  const k = rsaKey();
  const cert = newCert(k.pub);
  const subject = [{ name: 'commonName', value: name }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(k.priv, forge.md.sha256.create());
  return { cert, key: k.priv, pem: forge.pki.certificateToPem(cert) };
}

// A certificate for localhost and 127.0.0.1, signed by the CA.
function serverCert(ca: Ca): ServerTls {
  const k = rsaKey();
  const cert = newCert(k.pub);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] },
    { name: 'authorityKeyIdentifier', keyIdentifier: ca.cert.generateSubjectKeyIdentifier().getBytes() },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  return { key: k.pem, cert: forge.pki.certificateToPem(cert) };
}

const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

let dir: string;
let caA: Ca;
let caB: Ca;
let tlsA: ServerTls;
let caAFile: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'achilles-provider-ca-'));
  caA = makeCa('Achilles test CA A');
  caB = makeCa('Achilles test CA B');
  tlsA = serverCert(caA);
  caAFile = join(dir, 'ca-a.pem');
  writeFileSync(caAFile, caA.pem);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a provider whose certificate a private CA signed', () => {
  let pA: FakeProvider;
  let pB: FakeProvider;
  beforeAll(async () => {
    pA = await startFakeProvider({ tls: { ...tlsA, ca: caA.pem } });
    pB = await startFakeProvider({ tls: serverCert(caB) });
  });
  afterAll(async () => {
    await pA.close();
    await pB.close();
  });

  it('serves the provider over https on localhost', () => {
    expect(pA.issuer).toMatch(/^https:\/\/localhost:\d+$/);
  });

  it('reaches a provider whose certificate the private CA signed, through a whole sign-in', async () => {
    const tokensBefore = pA.tokenRequests();
    const client = createOidcClient({ ...configFor(pA), caCertFile: caAFile });
    const { url, tx } = await client.beginSignIn('/tests');
    expect(url.startsWith(`${pA.issuer}/authorize?`)).toBe(true);
    const identity = await client.completeSignIn(new URL(await pA.authorize(url)), tx);
    expect(identity).toMatchObject({ issuer: pA.issuer, subject: 'sub-1' });
    expect(pA.tokenRequests()).toBe(tokensBefore + 1);
  });

  it('does not reach it without the CA file', async () => {
    const warn = quiet();
    await expect(createOidcClient(configFor(pA)).beginSignIn('/')).rejects.toMatchObject({ category: 'provider_unreachable' });
    expect(warn).toHaveBeenCalled();
  });

  it('does not reach a provider signed by some other CA', async () => {
    quiet();
    const discoveries = pB.discoveryRequests();
    await expect(createOidcClient({ ...configFor(pB), caCertFile: caAFile }).beginSignIn('/'))
      .rejects.toMatchObject({ category: 'provider_unreachable' });
    // Refused at the TLS handshake: no request reached the provider.
    expect(pB.discoveryRequests()).toBe(discoveries);
  });

  it('reads the CA file on first use, and a file gone by then means the provider is unreachable', async () => {
    const gone = join(dir, 'gone.pem');
    writeFileSync(gone, caA.pem);
    const client = createOidcClient({ ...configFor(pA), caCertFile: gone });
    rmSync(gone);
    const warn = quiet();
    await expect(client.beginSignIn('/')).rejects.toMatchObject({ category: 'provider_unreachable' });
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain('OIDC_CA_CERT_FILE');
    expect(logged).not.toContain('BEGIN CERTIFICATE');

    // The file is read again on the next sign-in, not remembered as missing.
    writeFileSync(gone, caA.pem);
    await expect(client.beginSignIn('/')).resolves.toBeDefined();
    rmSync(gone);
  });

  it('refuses a CA file that holds a private key by the time it is read', async () => {
    const keyFile = join(dir, 'with-key.pem');
    writeFileSync(keyFile, caA.pem);
    const client = createOidcClient({ ...configFor(pA), caCertFile: keyFile });
    writeFileSync(keyFile, `${caA.pem}${tlsA.key}`);
    const warn = quiet();
    await expect(client.beginSignIn('/')).rejects.toMatchObject({ category: 'provider_unreachable' });
    expect(warn.mock.calls.flat().join(' ')).not.toContain('PRIVATE KEY-----');
  });

  it('refuses a plain-http localhost endpoint named by an https issuer, without contacting it', async () => {
    const warn = quiet();
    const tokens = pA.tokenRequests();
    pA.tamper({ discoveryTokenEndpoint: 'http://localhost:1/token' });
    await expect(createOidcClient({ ...configFor(pA), caCertFile: caAFile }).beginSignIn('/'))
      .rejects.toMatchObject({ category: 'sign_in_failed' });
    expect(warn.mock.calls.flat().join(' ')).toContain('token_endpoint');
    expect(pA.tokenRequests()).toBe(tokens);
  });

  it('still trusts the public roots', () => {
    const { ca } = providerTlsOptions(caA.pem);
    expect(ca).toHaveLength(rootCertificates.length + 1);
    for (const root of rootCertificates) expect(ca).toContain(root);
    expect(ca).toContain(caA.pem);
  });

  it('does not change certificate checking for anything else', async () => {
    const client = createOidcClient({ ...configFor(pA), caCertFile: caAFile });
    await client.beginSignIn('/');
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
    expect(globalAgent.options.ca).toBeUndefined();
    // The global fetch still refuses the provider's certificate.
    await expect(fetch(`${pA.issuer}/.well-known/openid-configuration`)).rejects.toThrow();
  });
});

// A small https server signed by CA A, on https://localhost:<port>.
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void, tls: ServerTls | null = tlsA) {
  const server: Server = tls ? createHttpsServer(tls, handler) : createHttpServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `${tls ? 'https' : 'http'}://localhost:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

describe('providerFetch', () => {
  it('is the default fetch when there is no CA', () => {
    expect(providerFetch(undefined)).toBeUndefined();
  });

  it('passes the method, headers and body through, and returns a standard Response', async () => {
    const s = await serve((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json', 'x-reply': 'yes' });
        res.end(JSON.stringify({
          method: req.method,
          path: req.url,
          test: req.headers['x-test'],
          type: req.headers['content-type'],
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
    });
    try {
      const f = providerFetch(caA.pem)!;
      const res = await f(`${s.url}/token?x=1`, {
        method: 'POST',
        headers: { 'x-test': 'a', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c' }),
      });
      expect(res).toBeInstanceOf(Response);
      expect(res.status).toBe(201);
      expect(res.headers.get('x-reply')).toBe('yes');
      expect(await res.json()).toEqual({
        method: 'POST',
        path: '/token?x=1',
        test: 'a',
        type: 'application/x-www-form-urlencoded',
        body: 'grant_type=authorization_code&code=c',
      });
    } finally {
      await s.close();
    }
  });

  it('returns a redirect as it is, without following it', async () => {
    let followed = 0;
    const s = await serve((req, res) => {
      if (req.url === '/elsewhere') followed += 1;
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    });
    try {
      const res = await providerFetch(caA.pem)!(`${s.url}/start`, { redirect: 'follow' });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/elsewhere');
      expect(followed).toBe(0);
    } finally {
      await s.close();
    }
  });

  it('ends a stalled request when the signal aborts, with the signal\'s reason', async () => {
    let requestClosed!: () => void;
    const closedOnServer = new Promise<void>((resolve) => { requestClosed = resolve; });
    const s = await serve((req) => {
      // Never answers.
      req.socket.on('close', () => requestClosed());
    });
    try {
      const controller = new AbortController();
      const reason = new Error('stop waiting');
      const pending = providerFetch(caA.pem)!(`${s.url}/slow`, { signal: controller.signal });
      setTimeout(() => controller.abort(reason), 50);
      await expect(pending).rejects.toBe(reason);
      await closedOnServer;

      await expect(providerFetch(caA.pem)!(`${s.url}/slow`, { signal: AbortSignal.timeout(50) }))
        .rejects.toMatchObject({ name: 'TimeoutError' });
      await expect(providerFetch(caA.pem)!(`${s.url}/slow`, { signal: AbortSignal.abort(reason) }))
        .rejects.toBe(reason);
    } finally {
      await s.close();
    }
  });

  it('refuses a body over the cap, and accepts one at it', async () => {
    const s = await serve((req, res) => {
      const size = req.url === '/big' ? MAX_PROVIDER_RESPONSE_BYTES + 1 : MAX_PROVIDER_RESPONSE_BYTES;
      // No content-length, so the cap is enforced while reading.
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      let left = size;
      while (left > 0) {
        res.write(left >= chunk.length ? chunk : chunk.subarray(0, left));
        left -= chunk.length;
      }
      res.end();
    });
    try {
      const f = providerFetch(caA.pem)!;
      await expect(f(`${s.url}/big`)).rejects.toThrow(TypeError);
      const ok = await f(`${s.url}/fits`);
      expect((await ok.arrayBuffer()).byteLength).toBe(MAX_PROVIDER_RESPONSE_BYTES);
    } finally {
      await s.close();
    }
  });

  it('refuses a body whose stated length is over the cap', async () => {
    const s = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': String(MAX_PROVIDER_RESPONSE_BYTES + 1) });
      res.end(Buffer.alloc(MAX_PROVIDER_RESPONSE_BYTES + 1));
    });
    try {
      await expect(providerFetch(caA.pem)!(`${s.url}/big`)).rejects.toThrow(TypeError);
    } finally {
      await s.close();
    }
  });

  it('allows plain http to a loopback host only, and no address with a user name or password', async () => {
    let served = 0;
    const s = await serve((_req, res) => {
      served += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    }, null);
    const tlsServer = await serve((_req, res) => {
      served += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const f = providerFetch(caA.pem)!;
    try {
      const res = await f(`${s.url}/x`);
      expect(await res.text()).toBe('ok');
      expect(served).toBe(1);
      // Refused before any connection is made: a user name or password in the address.
      const withCredentials = (base: string, userinfo: string) => base.replace('://', `://${userinfo}@`);
      for (const base of [s.url, tlsServer.url]) {
        for (const userinfo of ['user:pass', 'user', ':pass']) {
          await expect(f(`${withCredentials(base, userinfo)}/x`)).rejects.toThrow(TypeError);
        }
      }
      expect(served).toBe(1);
    } finally {
      await s.close();
      await tlsServer.close();
    }
    // Refused before any connection is made.
    await expect(f('http://idp.example.org/.well-known/openid-configuration')).rejects.toThrow(TypeError);
    await expect(f('ftp://localhost/x')).rejects.toThrow(TypeError);
    await expect(f('file:///etc/passwd')).rejects.toThrow(TypeError);
  });
});
