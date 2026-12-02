import { describe, it, expect } from 'vitest';
import express from 'express';
import helmet from 'helmet';
import request from 'supertest';
import { cspDirectives } from '../securityHeaders.js';

// A literal copy of the block as server.ts had it before the directives moved.
const CLERK_DIRECTIVES_BEFORE = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", "'unsafe-inline'"],
  styleSrc: ["'self'", "'unsafe-inline'"],
  imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
  connectSrc: ["'self'", 'https://*.clerk.com', 'https://*.clerk.accounts.dev'],
  frameSrc: ["'self'", 'blob:'],
  fontSrc: ["'self'", 'data:'],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
  frameAncestors: ["'self'"],
  workerSrc: ["'self'", 'blob:'],
  upgradeInsecureRequests: [],
};

async function header(directives: Parameters<typeof helmet>[0] extends infer O
  ? O extends { contentSecurityPolicy?: infer C } ? C : never : never): Promise<string> {
  const app = express();
  app.use(helmet({ contentSecurityPolicy: directives, crossOriginEmbedderPolicy: false }));
  app.get('/x', (_req, res) => { res.json({}); });
  const res = await request(app).get('/x');
  return String(res.headers['content-security-policy']);
}

describe('cspDirectives', () => {
  it('Clerk mode is exactly the directives server.ts had', () => {
    expect(cspDirectives('clerk')).toEqual(CLERK_DIRECTIVES_BEFORE);
  });

  it('Clerk mode sends the same header, byte for byte', async () => {
    const before = await header({ directives: CLERK_DIRECTIVES_BEFORE });
    const after = await header({ directives: cspDirectives('clerk') });
    expect(after).toBe(before);
    expect(after).toContain("script-src 'self' 'unsafe-inline'");
  });

  it('OIDC mode has no unsafe-inline and no Clerk host', async () => {
    const json = JSON.stringify(cspDirectives('oidc'));
    expect(json).not.toContain('unsafe-inline');
    expect(json.toLowerCase()).not.toContain('clerk');
    const sent = await header({ directives: cspDirectives('oidc') });
    expect(sent).not.toContain('unsafe-inline');
    expect(sent.toLowerCase()).not.toContain('clerk');
    expect(sent).toContain("script-src 'self';");
    expect(sent).toContain("style-src 'self';");
    expect(sent).toContain("connect-src 'self';");
  });

  it('OIDC mode differs from Clerk mode only in script, style and connect sources', () => {
    const { scriptSrc, styleSrc, connectSrc, ...oidcRest } = cspDirectives('oidc');
    const { scriptSrc: s2, styleSrc: t2, connectSrc: c2, ...clerkRest } = cspDirectives('clerk');
    void s2; void t2; void c2;
    expect(oidcRest).toEqual(clerkRest);
    expect(scriptSrc).toEqual(["'self'"]);
    expect(styleSrc).toEqual(["'self'"]);
    expect(connectSrc).toEqual(["'self'"]);
  });
});
