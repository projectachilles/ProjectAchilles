import type { Request, Response, NextFunction } from 'express';
import { SentinelOnePermissionError } from '../services/sentinelone/s1-client.js';
import { SophosPermissionError } from '../services/sophos/sophos-client.js';

// Custom error class
export class AppError extends Error {
  statusCode: number;
  isOperational: boolean;

  constructor(message: string, statusCode: number = 500) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = true;

    Error.captureStackTrace(this, this.constructor);
  }
}

// Not found handler
export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({
    success: false,
    error: 'Not Found',
    message: `Cannot ${req.method} ${req.originalUrl}`,
  });
}

const UPSTREAM_AUTH_STATUSES: ReadonlySet<number> = new Set([401, 403, 407]);
const UPSTREAM_AUTH_MESSAGE = "A connected service refused the console's credentials or permissions.";

/**
 * The console's own errors: an AppError, an error made by Express's own
 * middleware in the http-errors style (boolean `expose`: body-parser's 413
 * and 400), one of the permission errors of the SentinelOne and
 * Sophos clients (the console refusing a request itself, status 403). Their status is the answer.
 */
function isConsoleError(err: object): boolean {
  if (err instanceof AppError) return true;
  return typeof (err as { expose?: unknown }).expose === 'boolean' ||
    err instanceof SentinelOnePermissionError ||
    err instanceof SophosPermissionError;
}

/**
 * The status a failed request is answered with. A status counts only when it
 * is a whole number from 400 to 599, else 500. An error of another service
 * (Elasticsearch, an EDR API) that carries 401, 403 or 407 is the failure of a
 * dependency, not of the caller's sign-in: it is answered as 502, so a client
 * never takes it for its own credentials being refused.
 */
export function responseStatus(err: unknown): { status: number; upstreamAuth: boolean } {
  if (typeof err !== 'object' || err === null) return { status: 500, upstreamAuth: false };
  const code = (err as { statusCode?: unknown }).statusCode;
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 400 || code > 599) {
    return { status: 500, upstreamAuth: false };
  }
  if (!isConsoleError(err) && UPSTREAM_AUTH_STATUSES.has(code)) {
    return { status: 502, upstreamAuth: true };
  }
  return { status: code, upstreamAuth: false };
}

// Global error handler
export function errorHandler(
  err: Error | AppError,
  _req: Request,
  res: Response,
  _next: NextFunction
) {
  console.error('Error:', err.message);
  if (process.env.NODE_ENV === 'development') {
    console.error(err.stack);
  }

  const { status, upstreamAuth } = responseStatus(err);
  const original = err.message || 'Internal Server Error';
  let message = original;
  if (upstreamAuth) {
    console.error(`Upstream status ${(err as { statusCode: number }).statusCode} answered as ${status}`);
    message = err.message ? `${UPSTREAM_AUTH_MESSAGE} ${err.message}` : UPSTREAM_AUTH_MESSAGE;
  }

  res.status(status).json({
    success: false,
    error: message,
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
  });
}

// Async handler wrapper
export function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<any>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
