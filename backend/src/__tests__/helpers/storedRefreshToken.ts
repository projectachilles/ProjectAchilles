// Tests only: the refresh token stored on a user row, unsealed, read straight
// from the database. Null when none is stored or the value does not open.
// Changes nothing. The purpose is the one authUsers.ts seals each user's
// token under.
import type Database from 'better-sqlite3';
import { unseal } from '../../services/auth/sealed.js';

export function storedRefreshToken(db: Database.Database, userId: string): string | null {
  const row = db.prepare('SELECT refresh_token_enc FROM auth_users WHERE id = ?')
    .get(userId) as { refresh_token_enc: string | null } | undefined;
  if (!row || row.refresh_token_enc === null) return null;
  return unseal(`oidc-refresh-v1:${userId}`, row.refresh_token_enc);
}
