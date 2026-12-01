/**
 * Express type extensions for request auth
 */

import type { AuthLike } from './auth.js';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthLike;
    }
  }
}
