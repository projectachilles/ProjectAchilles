import { describe, it, expect } from 'vitest';
import type { Request, Response } from 'express';
import { agentDeviceKey, agentFailedAuthKey, uiLimiterKey, uiLimiterSkip } from '../rateLimitKeys.js';

function makeReq(opts: { ip?: string; headers?: Record<string, unknown>; auth?: unknown }): Request {
  const req: Record<string, unknown> = {
    ip: opts.ip,
    headers: opts.headers ?? {},
  };
  if (Object.prototype.hasOwnProperty.call(opts, 'auth')) {
    req.auth = opts.auth;
  }
  return req as unknown as Request;
}

describe('agentDeviceKey()', () => {
  it('combines the client IP and the X-Agent-ID header', () => {
    const key = agentDeviceKey(makeReq({ ip: '203.0.113.7', headers: { 'x-agent-id': 'agent-abc' } }));
    expect(key).toBe('203.0.113.7:agent-abc');
  });

  it('uses a "none" agent suffix when no X-Agent-ID header is present', () => {
    expect(agentDeviceKey(makeReq({ ip: '203.0.113.7' }))).toBe('203.0.113.7:none');
  });

  it('gives two agents behind the same NAT IP independent buckets', () => {
    const a = agentDeviceKey(makeReq({ ip: '198.51.100.1', headers: { 'x-agent-id': 'agent-1' } }));
    const b = agentDeviceKey(makeReq({ ip: '198.51.100.1', headers: { 'x-agent-id': 'agent-2' } }));
    expect(a).not.toBe(b);
  });

  it('normalizes IPv6 so address rotation within a /56 block cannot mint fresh buckets', () => {
    // PR #285 hardening: two distinct IPv6 addresses in the same allocated
    // block must collapse to one key for the same agent — otherwise an
    // attacker rotates the low bits to bypass the limiter entirely.
    const a = agentDeviceKey(makeReq({ ip: '2001:db8:abcd:0012::1', headers: { 'x-agent-id': 'agent-x' } }));
    const b = agentDeviceKey(makeReq({ ip: '2001:db8:abcd:0012::ffff', headers: { 'x-agent-id': 'agent-x' } }));
    expect(a).toBe(b);
  });

  it('handles a missing req.ip without throwing', () => {
    expect(agentDeviceKey(makeReq({ headers: { 'x-agent-id': 'agent-z' } }))).toBe('unknown:agent-z');
  });

  it('collapses an array-valued X-Agent-ID header to its first entry', () => {
    const key = agentDeviceKey(makeReq({ ip: '203.0.113.7', headers: { 'x-agent-id': ['agent-a', 'agent-b'] } }));
    expect(key).toBe('203.0.113.7:agent-a');
  });
});

describe('agentFailedAuthKey()', () => {
  it('keys on the IP alone, so rotating X-Agent-ID cannot mint fresh buckets', () => {
    const a = agentFailedAuthKey(makeReq({ ip: '203.0.113.7', headers: { 'x-agent-id': 'agent-1' } }));
    const b = agentFailedAuthKey(makeReq({ ip: '203.0.113.7', headers: { 'x-agent-id': 'agent-2' } }));
    expect(a).toBe('ip:203.0.113.7');
    expect(b).toBe(a);
  });

  it('normalizes IPv6 to its /56 block', () => {
    expect(agentFailedAuthKey(makeReq({ ip: '2001:db8:abcd:0012::1' })))
      .toBe(agentFailedAuthKey(makeReq({ ip: '2001:db8:abcd:0012::ffff' })));
  });
});

describe('uiLimiterKey()', () => {
  it('keys on the Clerk user id when the request is authenticated', () => {
    const auth = () => ({ userId: 'user_2NxX' });
    expect(uiLimiterKey(makeReq({ ip: '203.0.113.7', auth }))).toBe('user:user_2NxX');
  });

  it('gives two analysts behind the same NAT IP independent buckets', () => {
    const a = uiLimiterKey(makeReq({ ip: '198.51.100.1', auth: () => ({ userId: 'user_a' }) }));
    const b = uiLimiterKey(makeReq({ ip: '198.51.100.1', auth: () => ({ userId: 'user_b' }) }));
    expect(a).not.toBe(b);
  });

  it('falls back to the normalized IP for unauthenticated requests', () => {
    expect(uiLimiterKey(makeReq({ ip: '203.0.113.7' }))).toBe('ip:203.0.113.7');
  });

  it('falls back to the IP (does not throw) when Clerk auth parsing throws', () => {
    const auth = () => { throw new Error('Unexpected end of data'); };
    const req = makeReq({ ip: '203.0.113.7', auth });
    expect(() => uiLimiterKey(req)).not.toThrow();
    expect(uiLimiterKey(req)).toBe('ip:203.0.113.7');
  });

  it('normalizes IPv6 in the unauthenticated fallback', () => {
    const a = uiLimiterKey(makeReq({ ip: '2001:db8:abcd:0012::1' }));
    const b = uiLimiterKey(makeReq({ ip: '2001:db8:abcd:0012::ffff' }));
    expect(a).toBe(b);
  });
});

describe('uiLimiterKey() for an OIDC session the provider could not confirm', () => {
  const withLocals = (locals: Record<string, unknown>) => ({ locals }) as unknown as Response;
  const unverified = (userId: unknown) => withLocals({ authUnavailable: true, oidcUnverified: { cookieValue: 'c', csrfToken: 't', userId } });

  it('keys on the user the session belongs to, not the address', () => {
    expect(uiLimiterKey(makeReq({ ip: '203.0.113.7' }), unverified('ou_ana'))).toBe('user:ou_ana');
  });

  it('gives two colleagues behind one address their own buckets, and the same bucket as once confirmed', () => {
    const a = uiLimiterKey(makeReq({ ip: '198.51.100.1' }), unverified('ou_a'));
    const b = uiLimiterKey(makeReq({ ip: '198.51.100.1' }), unverified('ou_b'));
    expect(a).not.toBe(b);
    expect(a).toBe(uiLimiterKey(makeReq({ ip: '198.51.100.1', auth: () => ({ userId: 'ou_a' }) })));
  });

  it('a principal set after the session (an API key) keys on that principal', () => {
    const req = makeReq({ ip: '203.0.113.7', auth: () => ({ userId: 'apikey:1' }) });
    expect(uiLimiterKey(req, unverified('ou_ana'))).toBe('user:apikey:1');
  });

  it('every request without the flag keys as before', () => {
    const req = makeReq({ ip: '203.0.113.7' });
    expect(uiLimiterKey(req)).toBe('ip:203.0.113.7');
    expect(uiLimiterKey(req, withLocals({}))).toBe('ip:203.0.113.7');
    expect(uiLimiterKey(req, withLocals({ oidcUnverified: { cookieValue: 'c', csrfToken: 't' } }))).toBe('ip:203.0.113.7');
    expect(uiLimiterKey(req, unverified(''))).toBe('ip:203.0.113.7');
    expect(uiLimiterKey(req, unverified(42))).toBe('ip:203.0.113.7');
  });
});

describe('uiLimiterKey() for a CLI token whose user the provider could not confirm', () => {
  const withLocals = (locals: Record<string, unknown>) => ({ locals }) as unknown as Response;
  const cli = (userId: unknown) => withLocals({ authUnavailable: true, cliUnverified: { userId } });

  it('keys on the token\'s user, not the address, and the same bucket as once confirmed', () => {
    const key = uiLimiterKey(makeReq({ ip: '203.0.113.7' }), cli('ou_ana'));
    expect(key).toBe('user:ou_ana');
    expect(key).toBe(uiLimiterKey(makeReq({ ip: '198.51.100.1', auth: () => ({ userId: 'ou_ana' }) })));
  });

  it('a principal set after the CLI check (an API key) keys on that principal', () => {
    const req = makeReq({ ip: '203.0.113.7', auth: () => ({ userId: 'apikey:1' }) });
    expect(uiLimiterKey(req, cli('ou_ana'))).toBe('user:apikey:1');
  });

  it('an unconfirmed cookie session is keyed first', () => {
    const res = withLocals({ oidcUnverified: { cookieValue: 'c', csrfToken: 't', userId: 'ou_a' }, cliUnverified: { userId: 'ou_b' } });
    expect(uiLimiterKey(makeReq({ ip: '203.0.113.7' }), res)).toBe('user:ou_a');
  });

  it('an empty or non-text user id keys on the address', () => {
    const req = makeReq({ ip: '203.0.113.7' });
    expect(uiLimiterKey(req, cli(''))).toBe('ip:203.0.113.7');
    expect(uiLimiterKey(req, cli(42))).toBe('ip:203.0.113.7');
    expect(uiLimiterKey(req, withLocals({ cliUnverified: {} }))).toBe('ip:203.0.113.7');
  });
});

describe('uiLimiterSkip()', () => {
  const at = (url: string) => ({ originalUrl: url, headers: {} }) as unknown as Request;

  it('skips agent device routes (they have their own limiters)', () => {
    expect(uiLimiterSkip(at('/api/agent/tasks'))).toBe(true);
    expect(uiLimiterSkip(at('/api/agent/heartbeat'))).toBe(true);
  });

  it('counts the admin routes, whatever their case (Express routing is case-insensitive)', () => {
    expect(uiLimiterSkip(at('/api/agent/admin/agents'))).toBe(false);
    expect(uiLimiterSkip(at('/api/agent/ADMIN/agents'))).toBe(false);
    expect(uiLimiterSkip(at('/api/agent/Admin/tasks'))).toBe(false);
    expect(uiLimiterSkip(at('/API/AGENT/ADMIN/agents'))).toBe(false);
  });

  it('counts the bare admin path and admin paths with a query string', () => {
    expect(uiLimiterSkip(at('/api/agent/admin'))).toBe(false);
    expect(uiLimiterSkip(at('/api/agent/admin?x=1'))).toBe(false);
  });

  it('counts everything outside /api/agent/', () => {
    expect(uiLimiterSkip(at('/api/analytics/defense-score'))).toBe(false);
  });
});
