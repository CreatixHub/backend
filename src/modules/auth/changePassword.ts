import * as argon2 from 'argon2';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { refreshTokens, users } from '../../db/schema';
import { HttpError } from '../../lib/errors';

import type { AuthUser } from '../../middleware/authenticate';

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(200),
    newPassword: z.string().min(8).max(128),
  })
  .strict();

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/**
 * Changes the signed-in user's password.
 * - the current password must be correct
 * - clears the "must change password" flag
 * - revokes all existing sessions, including the current device
 */
export async function changePassword(
  user: AuthUser,
  input: ChangePasswordInput,
): Promise<void> {
  // SELF_PASSWORD_VERSION_GUARD
  const expectedCredentialVersion = user.version;

  if (
    typeof expectedCredentialVersion !== 'number' ||
    !Number.isSafeInteger(expectedCredentialVersion) ||
    expectedCredentialVersion < 1
  ) {
    throw new HttpError(401, 'Session expired. Please sign in again');
  }

  const [row] = await db
    .select({
      passwordHash: users.passwordHash,
      version: users.version,
    })
    .from(users)
    .where(and(
      eq(users.id, user.id),
      eq(users.status, 'active'),
      isNull(users.deletedAt),
    ))
    .limit(1);

  if (!row || row.version !== expectedCredentialVersion) {
    throw new HttpError(401, 'Session expired. Please sign in again');
  }
  if (!row || !row.passwordHash) throw new HttpError(404, 'User not found');

  const matches = await argon2.verify(row.passwordHash, input.currentPassword);
  if (!matches) throw new HttpError(400, 'Current password is incorrect');

  if (input.currentPassword === input.newPassword) {
    throw new HttpError(400, 'New password must be different from the current password');
  }

  const newHash = await argon2.hash(input.newPassword);

  await db.transaction(async (tx) => {
    // PASSWORD_CONCURRENCY_GUARD
    const [lockedUser] = await tx
      .select({
        passwordHash: users.passwordHash,
        status: users.status,
        version: users.version,
      })
      .from(users)
      .where(and(
        eq(users.id, user.id),
        isNull(users.deletedAt),
      ))
      .for('update')
      .limit(1);

    if (!lockedUser || lockedUser.status !== 'active') {
      throw new HttpError(401, 'Account is unavailable');
    }

    if (lockedUser.version !== expectedCredentialVersion) {
      throw new HttpError(
        401,
        'Session expired. Please sign in again',
      );
    }

    if (lockedUser.passwordHash !== row.passwordHash) {
      throw new HttpError(
        409,
        'Password has changed. Please sign in again',
      );
    }

    await tx
      .update(users)
      .set({
        passwordHash: newHash,
        version: sql`${users.version} + 1`,
        mustChangePassword: false,
        passwordChangedAt: new Date(),
        failedLoginCount: 0,
        lockedUntil: null,
      })
      .where(eq(users.id, user.id));

    // COMPLETE_PASSWORD_SESSION_REVOCATION
    // Revoke every existing refresh-token family for this account.
    // This runs inside the same locked password update transaction.
    await tx
      .update(refreshTokens)
      .set({
        revokedAt: new Date(),
        revokedReason: 'password_changed',
      })
      .where(and(
        eq(refreshTokens.userId, user.id),
        isNull(refreshTokens.revokedAt),
      ));
  });
}