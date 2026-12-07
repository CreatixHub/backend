import { and, eq, isNull, gte } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { db } from '../db';
import { users, refreshTokens } from '../db/schema';
import { HttpError } from '../lib/errors';
import { loadTenantContext } from '../lib/tenant';
import type { TenantContext } from '../lib/tenant';

// WHO is calling: a person (not a person-in-a-school; req.tenant adds that).
export interface AuthUser {
  id: bigint;
  username: string | null;
  email: string | null;
  fullName: string;
  phone: string | null;
  avatarUrl: string | null;
  avatarFileId: bigint | null;
  languageId: bigint | null;
  timezone: string | null;
  preferences: Record<string, unknown>;
  userType: string;
  status: string;
  mustChangePassword: boolean;
  mfaEnabled: boolean;
  version?: number;
}

// Use inside route handlers: the signed-in person, or 401.
export function currentUser(req: Request): AuthUser {
  if (!req.user) throw new HttpError(401, 'Unauthorized');
  return req.user;
}

// Use inside route handlers: the school this request acts in, or 403 if the token carries none.
export function currentTenant(req: Request): TenantContext {
  if (!req.tenant) throw new HttpError(403, 'Create or select a school first');
  return req.tenant;
}

// Turns a Bearer token into req.user (and req.tenant). Everything mounted AFTER it in app.ts needs a signed-in person.
export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  // 1. the header must be exactly:  Authorization: Bearer <token>
  const [scheme, token] = (req.headers.authorization ?? '').split(' ');
  if (scheme !== 'Bearer' || !token) throw new HttpError(401, 'Unauthorized');

  // 2. verify the token; any problem (bad signature, expired, wrong shape) gives the same generic 401
  let sub: string;
  let tid: string | undefined;
  let issuedAt: number;
  let credentialVersion: number | undefined;
  try {
    const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, { algorithms: ['HS256'] });
    if (typeof payload === 'string' || typeof payload.sub !== 'string') throw new Error('bad payload');
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
      throw new Error('Missing token issuance time');
    }
    issuedAt = payload.iat;

    if (payload.cv !== undefined) {
      if (
        typeof payload.cv !== 'number' ||
        !Number.isSafeInteger(payload.cv) ||
        payload.cv < 1
      ) {
        throw new Error('Invalid credential version');
      }

      credentialVersion = payload.cv;
    }
    sub = payload.sub;
    tid = typeof payload.tid === 'string' ? payload.tid : undefined;
  } catch {
    throw new HttpError(401, 'Unauthorized');
  }

  // 3. load the person on EVERY request, so disabling an account takes effect immediately
  const [user] = await db
    .select({
      id: users.id,
      username: users.username,
      email: users.email,
      fullName: users.fullName,
      phone: users.phone,
      avatarUrl: users.avatarUrl,
      avatarFileId: users.avatarFileId,
      languageId: users.languageId,
      timezone: users.timezone,
      preferences: users.preferences,
      userType: users.userType,
      status: users.status,
      mustChangePassword: users.mustChangePassword,
      mfaEnabled: users.mfaEnabled,
      version: users.version,
    })
    .from(users)
    .where(and(eq(users.id, BigInt(sub)), eq(users.status, 'active'), isNull(users.deletedAt)))
    .limit(1);
  if (!user) throw new HttpError(401, 'Unauthorized');

  // JWT_CREDENTIAL_VERSION_GUARD
  if (
    credentialVersion === undefined
      ? user.version !== 1
      : credentialVersion !== user.version
  ) {
    throw new HttpError(
      401,
      'Session expired. Please sign in again',
    );
  }

  // 4. if the token names a school, the membership and the school must still be active
  if (tid) {
    const tenant = await loadTenantContext(user.id, BigInt(tid));
    if (!tenant) throw new HttpError(401, 'Unauthorized');
    // STAFF_TOKEN_REVOCATION_GUARD
    const [revocation] = await db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(and(
        eq(refreshTokens.userId, user.id),
        eq(refreshTokens.tenantId, tenant.id),
        eq(refreshTokens.revokedReason, 'staff_status_changed'),
        gte(refreshTokens.revokedAt, new Date(issuedAt * 1000)),
      ))
      .limit(1);

    if (revocation) {
      throw new HttpError(401, 'Session expired. Please sign in again');
    }

    req.tenant = tenant;
  }

  req.user = user;
  next();
}
