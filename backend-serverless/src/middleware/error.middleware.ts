import type { Request, Response, NextFunction } from 'express';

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
const UPSTREAM_AUTH_MESSAGE = "A connected service refused the console's request.";

/**
 * The console's own errors: an AppError, an error made by Express's own
 * middleware in the http-errors style (boolean `expose`: body-parser's 413
 * and 400). Their status is the answer.
 */
function isConsoleError(err: object): boolean {
  if (err instanceof AppError) return true;
  return typeof (err as { expose?: unknown }).expose === 'boolean';
}

/**
 * The status to answer with for a status that another service reported
 * (Elasticsearch, an EDR API, Clerk). A status counts only when it is a whole
 * number from 400 to 599, else 500. 401, 403 and 407 are the refusal of a
 * dependency, not of the caller's sign-in or role: they become 502, so a
 * client never takes them for its own credentials being refused. Never build
 * an AppError from another service's status without passing it through here.
 */
export function upstreamStatus(status: unknown): number {
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) return 500;
  return UPSTREAM_AUTH_STATUSES.has(status) ? 502 : status;
}

/**
 * The status a failed request is answered with: the status of the console's
 * own errors as it is (when a whole number from 400 to 599, else 500), and
 * `upstreamStatus` of the `statusCode` of any other error.
 */
export function responseStatus(err: unknown): { status: number; upstreamAuth: boolean } {
  if (typeof err !== 'object' || err === null) return { status: 500, upstreamAuth: false };
  const code = (err as { statusCode?: unknown }).statusCode;
  if (isConsoleError(err)) {
    const valid = typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599;
    return { status: valid ? code : 500, upstreamAuth: false };
  }
  const status = upstreamStatus(code);
  return { status, upstreamAuth: status === 502 && UPSTREAM_AUTH_STATUSES.has(code as number) };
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
