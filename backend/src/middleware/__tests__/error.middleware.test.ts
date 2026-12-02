import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import express from 'express';
import request from 'supertest';
import { errors } from '@elastic/elasticsearch';
import { AppError, asyncHandler, errorHandler, notFoundHandler, responseStatus, upstreamStatus } from '../error.middleware.js';
import { GraphPatchError } from '../../services/defender/graph-client.js';
import { FalconApiError } from '../../services/crowdstrike/falcon-client.js';
import { SentinelOneApiError, SentinelOnePermissionError } from '../../services/sentinelone/s1-client.js';
import { SophosApiError, SophosPermissionError } from '../../services/sophos/sophos-client.js';


// Helper to build a mock Express response
function mockRes(): Response {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
  return res;
}

describe('AppError', () => {
  it('creates an error with message and default 500 status', () => {
    const err = new AppError('Something broke');
    expect(err.message).toBe('Something broke');
    expect(err.statusCode).toBe(500);
    expect(err.isOperational).toBe(true);
    expect(err).toBeInstanceOf(Error);
  });

  it('creates an error with custom status code', () => {
    const err = new AppError('Not found', 404);
    expect(err.statusCode).toBe(404);
  });

  it('captures a stack trace', () => {
    const err = new AppError('test');
    expect(err.stack).toBeDefined();
    expect(err.stack).toContain('error.middleware.test');
  });
});

describe('notFoundHandler', () => {
  it('returns 404 with method and URL in message', () => {
    const req = { method: 'GET', originalUrl: '/api/missing' } as Request;
    const res = mockRes();

    notFoundHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      error: 'Not Found',
      message: 'Cannot GET /api/missing',
    });
  });

  it('handles POST method correctly', () => {
    const req = { method: 'POST', originalUrl: '/api/data' } as Request;
    const res = mockRes();

    notFoundHandler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Cannot POST /api/data' })
    );
  });
});

describe('errorHandler', () => {
  it('returns statusCode from AppError', () => {
    const err = new AppError('Forbidden', 403);
    const res = mockRes();

    errorHandler(err, {} as Request, res, vi.fn() as NextFunction);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: 'Forbidden' })
    );
  });

  it('defaults to 500 for plain Error objects', () => {
    const err = new Error('unexpected');
    const res = mockRes();

    errorHandler(err, {} as Request, res, vi.fn() as NextFunction);

    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('includes stack trace in non-production', () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    const err = new AppError('debug error', 400);
    const res = mockRes();

    errorHandler(err, {} as Request, res, vi.fn() as NextFunction);

    const body = (res.json as any).mock.calls[0][0];
    expect(body.stack).toBeDefined();

    process.env.NODE_ENV = originalEnv;
  });

  it('excludes stack trace in production', () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    const err = new AppError('prod error', 400);
    const res = mockRes();

    errorHandler(err, {} as Request, res, vi.fn() as NextFunction);

    const body = (res.json as any).mock.calls[0][0];
    expect(body.stack).toBeUndefined();

    process.env.NODE_ENV = originalEnv;
  });
});

describe('asyncHandler', () => {
  it('calls the handler and resolves normally', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    const wrapped = asyncHandler(handler);

    const req = {} as Request;
    const res = mockRes();
    const next = vi.fn();

    await wrapped(req, res, next);

    expect(handler).toHaveBeenCalledWith(req, res, next);
    expect(next).not.toHaveBeenCalled();
  });

  it('forwards thrown errors to next()', async () => {
    const error = new AppError('async failure', 500);
    const handler = vi.fn().mockRejectedValue(error);
    const wrapped = asyncHandler(handler);

    const next = vi.fn();
    await wrapped({} as Request, mockRes(), next);

    // Wait for the microtask (Promise.resolve().catch)
    await new Promise((r) => setTimeout(r, 0));

    expect(next).toHaveBeenCalledWith(error);
  });
});

// --- Status decision: a connected service's refusal is not the console's own ---

const FIXED = "A connected service refused the console's request.";

function esError(statusCode: number, reason = 'security_exception'): errors.ResponseError {
  return new errors.ResponseError({
    statusCode,
    body: { error: { type: reason, reason: 'action is unauthorized' } },
    headers: {},
    warnings: null,
    meta: {} as ConstructorParameters<typeof errors.ResponseError>[0]['meta'],
  });
}

function withStatus(statusCode: unknown, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error('foreign failure'), { statusCode, ...extra });
}

/** A small app: the real errorHandler behind a route that throws what it is given. */
function appThrowing(err: unknown): express.Express {
  const app = express();
  app.get('/boom', (_req, _res, next) => next(err));
  app.use(errorHandler);
  return app;
}

describe('responseStatus', () => {
  it('uses the status of an AppError as it is, 401 and 403 included', () => {
    for (const code of [401, 403, 404, 409, 500]) {
      expect(responseStatus(new AppError('x', code))).toEqual({ status: code, upstreamAuth: false });
    }
  });

  it('turns 401, 403 and 407 of any other error into 502', () => {
    for (const code of [401, 403, 407]) {
      expect(responseStatus(withStatus(code))).toEqual({ status: 502, upstreamAuth: true });
    }
  });

  it('keeps every other foreign status', () => {
    for (const code of [400, 404, 429, 500, 503]) {
      expect(responseStatus(withStatus(code))).toEqual({ status: code, upstreamAuth: false });
    }
  });

  it('keeps the status of an http-errors style error, 401 and 403 included', () => {
    for (const code of [400, 401, 403, 413]) {
      expect(responseStatus(withStatus(code, { expose: true }))).toEqual({ status: code, upstreamAuth: false });
      expect(responseStatus(withStatus(code, { expose: false }))).toEqual({ status: code, upstreamAuth: false });
    }
  });

  it('answers 500 when the status is missing or not a whole number from 400 to 599', () => {
    expect(responseStatus(new Error('plain'))).toEqual({ status: 500, upstreamAuth: false });
    for (const bad of ['abc', '404', 99, 399, 600, 404.5, NaN, Infinity, null, undefined, {}]) {
      expect(responseStatus(withStatus(bad))).toEqual({ status: 500, upstreamAuth: false });
    }
    expect(responseStatus(new AppError('x', 700))).toEqual({ status: 500, upstreamAuth: false });
    expect(responseStatus('not an error')).toEqual({ status: 500, upstreamAuth: false });
    expect(responseStatus(null)).toEqual({ status: 500, upstreamAuth: false });
  });
});

describe('upstreamStatus', () => {
  it('turns 401, 403 and 407 into 502', () => {
    for (const code of [401, 403, 407]) expect(upstreamStatus(code)).toBe(502);
  });
  it('keeps every other status from 400 to 599', () => {
    for (const code of [400, 404, 422, 429, 500, 503, 599]) expect(upstreamStatus(code)).toBe(code);
  });
  it('answers 500 for anything that is not a whole number from 400 to 599', () => {
    for (const bad of [undefined, null, 'abc', '404', 99, 399, 600, 404.5, NaN, Infinity, {}]) {
      expect(upstreamStatus(bad)).toBe(500);
    }
  });
});

describe('errorHandler through Express', () => {
  const originalEnv = process.env.NODE_ENV;
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    vi.restoreAllMocks();
  });

  it('keeps status and message of an AppError, 401 and 403 included', async () => {
    for (const code of [401, 403, 404, 409]) {
      const res = await request(appThrowing(new AppError(`own ${code}`, code))).get('/boom');
      expect(res.status).toBe(code);
      expect(res.body).toEqual({ success: false, error: `own ${code}` });
    }
  });

  it('answers 502 for an Elasticsearch ResponseError of 401, with the fixed sentence before the message', async () => {
    const err = esError(401);
    const res = await request(appThrowing(err)).get('/boom');
    expect(res.status).toBe(502);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe(`${FIXED} ${err.message}`);
  });

  it('answers 502 for an Elasticsearch ResponseError of 403', async () => {
    const res = await request(appThrowing(esError(403))).get('/boom');
    expect(res.status).toBe(502);
    expect(res.body.error.startsWith(`${FIXED} `)).toBe(true);
  });

  it('answers 502 for 407', async () => {
    const res = await request(appThrowing(withStatus(407))).get('/boom');
    expect(res.status).toBe(502);
  });

  it('uses the fixed sentence alone when the original message is empty', async () => {
    const res = await request(appThrowing(Object.assign(new Error(''), { statusCode: 401 }))).get('/boom');
    expect(res.status).toBe(502);
    expect(res.body.error).toBe(FIXED);
  });

  it('logs which status was replaced', async () => {
    await request(appThrowing(withStatus(401))).get('/boom');
    expect(console.error).toHaveBeenCalledWith('Upstream status 401 answered as 502');
  });

  it('keeps a foreign 404, 400, 429, 500 and 503', async () => {
    for (const code of [404, 400, 429, 500, 503]) {
      const res = await request(appThrowing(withStatus(code))).get('/boom');
      expect(res.status).toBe(code);
      expect(res.body.error).toBe('foreign failure');
    }
  });

  it('keeps an http-errors style 413, 401 and 403', async () => {
    for (const code of [413, 401, 403]) {
      const res = await request(appThrowing(withStatus(code, { expose: true }))).get('/boom');
      expect(res.status).toBe(code);
      expect(res.body.error).toBe('foreign failure');
    }
  });

  it('keeps the statuses of express.json(): 413 for a body over the limit, 400 for invalid JSON', async () => {
    const app = express();
    app.use(express.json({ limit: '1kb' }));
    app.post('/echo', (_req, res) => { res.json({ ok: true }); });
    app.use(errorHandler);

    const big = await request(app).post('/echo').set('Content-Type', 'application/json').send(JSON.stringify({ a: 'x'.repeat(5000) }));
    expect(big.status).toBe(413);

    const bad = await request(app).post('/echo').set('Content-Type', 'application/json').send('{"a":');
    expect(bad.status).toBe(400);
  });

  it('answers 500 and does not throw when the status is not usable', async () => {
    for (const bad of ['abc', 99, 600, 404.5, NaN]) {
      const res = await request(appThrowing(withStatus(bad))).get('/boom');
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('foreign failure');
    }
    const res = await request(appThrowing(new Error('no status'))).get('/boom');
    expect(res.status).toBe(500);
  });

  it('never sends a stack outside development, and does in development', async () => {
    for (const env of ['production', 'test', undefined]) {
      if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env;
      const res = await request(appThrowing(esError(401))).get('/boom');
      expect(res.body).not.toHaveProperty('stack');
    }
    process.env.NODE_ENV = 'development';
    const res = await request(appThrowing(esError(401))).get('/boom');
    expect(res.body.stack).toBeDefined();
  });
});

describe('errorHandler: the vendor API errors', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  const makers: Array<[string, (code: number) => Error]> = [
    ['GraphPatchError', (c) => new GraphPatchError('graph said no', c, '')],
    ['FalconApiError', (c) => new FalconApiError('falcon said no', c, '')],
    ['SentinelOneApiError', (c) => new SentinelOneApiError('s1 said no', c, '')],
    ['SophosApiError', (c) => new SophosApiError('sophos said no', c, '')],
  ];

  for (const [name, make] of makers) {
    for (const code of [401, 403]) {
      it(`${name} ${code} is answered as 502`, async () => {
        const res = await request(appThrowing(make(code))).get('/boom');
        expect(res.status).toBe(502);
        expect(res.body.error).toMatch(new RegExp(`^${FIXED.replace(/[.']/g, '.')} .+ said no$`));
      });
    }
    it(`${name} 404 keeps its status`, async () => {
      const res = await request(appThrowing(make(404))).get('/boom');
      expect(res.status).toBe(404);
    });
  }

  it('the two permission errors are AppErrors with status 403 and their own name', () => {
    const s1 = new SentinelOnePermissionError('read only');
    const sophos = new SophosPermissionError('not allowed');
    expect(s1).toBeInstanceOf(AppError);
    expect(sophos).toBeInstanceOf(AppError);
    expect([s1.statusCode, sophos.statusCode]).toEqual([403, 403]);
    expect([s1.name, sophos.name]).toEqual(['SentinelOnePermissionError', 'SophosPermissionError']);
  });

  it("the console's own permission refusals (403) are not answered as 502", async () => {
    for (const err of [new SentinelOnePermissionError('read only'), new SophosPermissionError('not allowed')]) {
      const res = await request(appThrowing(err)).get('/boom');
      expect(res.status).toBe(403);
      expect(res.body.error).toBe(err.message);
    }
  });
});
