import { Router } from 'express';
import { asyncHandler, AppError } from '../middleware/error.middleware.js';
import { requireClerkAuth, requirePermission, getUserId } from '../middleware/clerk.middleware.js';
import { requireUserSession } from '../middleware/userSession.middleware.js';
import { validate } from '../middleware/validation.js';
import { InviteUserSchema, SetRoleSchema } from '../schemas/users.schemas.js';
import { revokeCliSessions } from '../services/cliSessions.js';
import { getIdentityDirectory } from '../services/identity/directory.js';
import type { AppRole } from '../types/roles.js';
import type { UserAdmin } from '../services/identity/directory.js';

const router = Router();

/** The directory's user administration; 409 when users are managed in the identity provider. */
function requireUserAdmin(): UserAdmin {
  const admin = getIdentityDirectory().userAdmin;
  if (!admin) throw new AppError('Users are managed in your identity provider', 409);
  return admin;
}

router.use(requireClerkAuth());
router.use(requirePermission('settings:users:manage'));

// Every change here needs a signed-in browser session. A CLI token is a
// bearer credential too: with it an attacker could invite or promote an
// admin, and revoking the token would no longer end the incident. Reads stay
// open to an admin's CLI session (`achilles users list`). The guard is on the
// method, not on each route, so a new write can't be added without it.
const sessionOnly = requireUserSession();
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  sessionOnly(req, res, next);
});

/**
 * GET /api/users
 * List all Clerk users with their roles.
 */
router.get('/', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await getIdentityDirectory().listUsers() });
}));

/**
 * POST /api/users/invite
 * Send an invitation email and pre-assign a role.
 */
router.post('/invite', validate(InviteUserSchema), asyncHandler(async (req, res) => {
  const admin = requireUserAdmin();
  const { email, role } = req.body as { email: string; role: AppRole };

  const redirectUrl = `${process.env.PUBLIC_APP_URL || process.env.CORS_ORIGIN || 'http://localhost:5173'}/sign-up`;

  const invitation = await admin.invite(email, role, redirectUrl);

  res.json({ success: true, data: invitation });
}));

/**
 * GET /api/users/invitations
 * List pending invitations.
 */
router.get('/invitations', asyncHandler(async (_req, res) => {
  const admin = getIdentityDirectory().userAdmin;
  res.json({ success: true, data: admin ? await admin.listInvitations() : [] });
}));

/**
 * POST /api/users/invitations/:invitationId/revoke
 * Revoke a pending invitation.
 */
router.post('/invitations/:invitationId/revoke', asyncHandler(async (req, res) => {
  const admin = requireUserAdmin();
  const { invitationId } = req.params;
  await admin.revokeInvitation(invitationId);
  res.json({ success: true });
}));

/**
 * PUT /api/users/:userId/role
 * Set a user's role. Body: { role: AppRole }
 */
router.put('/:userId/role', validate(SetRoleSchema), asyncHandler(async (req, res) => {
  const admin = requireUserAdmin();
  const { userId } = req.params;
  const { role } = req.body as { role: AppRole };

  await admin.setRole(userId, role);
  // CLI sessions carry the role they were issued with: end them so the new
  // role applies at once (the user signs the CLI in again).
  revokeCliSessions(userId);

  res.json({ success: true, data: { userId, role } });
}));

/**
 * DELETE /api/users/:userId/role
 * Remove a user's role. Without one the user is read-only (explorer).
 */
router.delete('/:userId/role', asyncHandler(async (req, res) => {
  const admin = requireUserAdmin();
  const { userId } = req.params;

  await admin.setRole(userId, null);
  revokeCliSessions(userId);

  res.json({ success: true, data: { userId, role: null } });
}));

/**
 * DELETE /api/users/:userId
 * Permanently remove a user from Clerk.
 */
router.delete('/:userId', asyncHandler(async (req, res) => {
  const admin = requireUserAdmin();
  const { userId } = req.params;

  if (getUserId(req.auth) === userId) {
    throw new AppError('You cannot delete your own account', 400);
  }

  await admin.deleteUser(userId);
  // Clerk ends the browser sessions; the CLI sessions are ours to end.
  revokeCliSessions(userId);
  res.json({ success: true });
}));

export default router;
