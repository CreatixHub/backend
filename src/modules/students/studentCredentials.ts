import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { refreshTokens, auditLog } from '../../db/schema';
import { isUniqueViolation } from '../../lib/pgErrors';
import type {
  UpdateCredentialUsernameInput,
  ResetCredentialPasswordInput,
} from './studentCredentials.schemas';

import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../db';
import {
  users,
  students,
  guardians,
  studentGuardians,
  memberships,
  membershipRoles,
  roles,
} from '../../db/schema';
import { HttpError } from '../../lib/errors';
import type { TenantContext } from '../../lib/tenant';

function assertAdministrator(tenant: TenantContext) {
  if (!tenant.roles.some(
    role => role === 'admin' || role === 'owner'
  )) {
    throw new HttpError(403, 'Administrator access required');
  }
}

async function loadCredentialAccount(
  tenant: TenantContext,
  userId: bigint | null,
  expectedType: 'student' | 'guardian',
) {
  if (userId === null) return null;

  const [account] = await db
    .select({
      userId: users.id,
      username: users.username,
      fullName: users.fullName,
      userType: users.userType,
      status: users.status,
      mustChangePassword: users.mustChangePassword,
      passwordChangedAt: users.passwordChangedAt,
    })
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .where(and(
      eq(users.id, userId),
      eq(users.userType, expectedType),
      eq(memberships.tenantId, tenant.id),
      eq(memberships.status, 'active'),
      isNull(users.deletedAt),
    ))
    .limit(1);

  if (!account) return null;

  const allMemberships = await db
    .select({
      id: memberships.id,
      tenantId: memberships.tenantId,
    })
    .from(memberships)
    .where(eq(memberships.userId, userId));

  const accountRoles = await db
    .select({ code: roles.code })
    .from(membershipRoles)
    .innerJoin(
      memberships,
      eq(membershipRoles.membershipId, memberships.id),
    )
    .innerJoin(roles, eq(membershipRoles.roleId, roles.id))
    .where(and(
      eq(memberships.userId, userId),
      eq(memberships.tenantId, tenant.id),
      eq(membershipRoles.tenantId, tenant.id),
      eq(roles.tenantId, tenant.id),
    ));

  const expectedRole =
    expectedType === 'student' ? 'student' : 'parent';

  const roleSafe =
    accountRoles.length > 0 &&
    accountRoles.every(role => role.code === expectedRole);

  const sharedAcrossSchools = allMemberships.some(
    membership => membership.tenantId !== tenant.id,
  );

  return {
    ...account,
    sharedAcrossSchools,
    canManageCredentials:
      account.status === 'active' &&
      !sharedAcrossSchools &&
      roleSafe,
  };
}

 // SHARED_PARENT_ACCOUNT_LOOKUP

async function loadParentAccountImpact(
  tenant: TenantContext,
  userId: bigint,
) {
  const linkedRows = await db
    .select({
      studentId: students.id,
      fullName: students.fullName,
      admissionNo: students.admissionNo,
      status: students.status,
    })
    .from(guardians)
    .innerJoin(
      studentGuardians,
      eq(studentGuardians.guardianId, guardians.id),
    )
    .innerJoin(
      students,
      eq(students.id, studentGuardians.studentId),
    )
    .where(and(
      eq(guardians.userId, userId),
      eq(guardians.tenantId, tenant.id),
      eq(studentGuardians.tenantId, tenant.id),
      eq(students.tenantId, tenant.id),
      isNull(guardians.deletedAt),
      isNull(students.deletedAt),
    ))
    .orderBy(students.id);

  // A parent may have multiple guardian records.
  // Return each affected student only once.

  const uniqueChildren = new Map(
    linkedRows.map(child => [
      child.studentId.toString(),
      {
        ...child,
        studentId: child.studentId.toString(),
      },
    ]),
  );

  const affectedChildren = [
    ...uniqueChildren.values(),
  ];

  return {
    affectedChildren,
    affectedStudentIds: affectedChildren.map(
      child => child.studentId,
    ),
    affectedChildrenCount: affectedChildren.length,
    isSharedParentAccount: affectedChildren.length > 1,
    requiresSharedAccountConfirmation:
      affectedChildren.length > 1,
  };
}

export async function getStudentCredentials(
  tenant: TenantContext,
  studentId: bigint,
) {
  assertAdministrator(tenant);

  const [student] = await db
    .select({
      id: students.id,
      userId: students.userId,
      status: students.status,
    })
    .from(students)
    .where(and(
      eq(students.id, studentId),
      eq(students.tenantId, tenant.id),
      isNull(students.deletedAt),
    ))
    .limit(1);

  if (!student) {
    throw new HttpError(404, 'Student not found');
  }

  const linkedGuardians = await db
    .select({
      guardianId: guardians.id,
      userId: guardians.userId,
      fullName: guardians.fullName,
      relation: guardians.relation,
    })
    .from(studentGuardians)
    .innerJoin(
      guardians,
      eq(studentGuardians.guardianId, guardians.id),
    )
    .where(and(
      eq(studentGuardians.studentId, studentId),
      eq(studentGuardians.tenantId, tenant.id),
      eq(guardians.tenantId, tenant.id),
      isNull(guardians.deletedAt),
    ));

  const studentAccount = await loadCredentialAccount(
    tenant,
    student.userId,
    'student',
  );

  const parentAccounts = await Promise.all(
    linkedGuardians.map(async guardian => {
      const account = await loadCredentialAccount(
        tenant,
        guardian.userId,
        'guardian',
      );

      const impact =
        account &&
        guardian.userId !== null &&
        !account.sharedAcrossSchools
          ? await loadParentAccountImpact(
              tenant,
              guardian.userId,
            )
          : null;

      return {
        guardianId: guardian.guardianId,
        fullName: guardian.fullName,
        relation: guardian.relation,
        account,
        impact,
      };
    }),
  );

  return {
    studentId: student.id,
    studentStatus: student.status,
    studentAccount,
    parentAccounts,
  };
}

type CredentialTx = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

type CredentialTarget =
  UpdateCredentialUsernameInput['target'];

// SHARED_PARENT_TRANSACTION_PROTECTION

async function assertParentAccountImpact(
  tx: CredentialTx,
  tenant: TenantContext,
  studentId: bigint,
  target: Extract<CredentialTarget, { type: 'parent' }>,
) {
  const guardianRows = await tx
    .select({
      id: guardians.id,
      tenantId: guardians.tenantId,
    })
    .from(guardians)
    .where(and(
      eq(guardians.userId, target.expectedUserId),
      isNull(guardians.deletedAt),
    ));

  if (
    guardianRows.length === 0 ||
    guardianRows.some(row => row.tenantId !== tenant.id)
  ) {
    throw new HttpError(
      403,
      'Parent account has unavailable or cross-school relationships',
    );
  }

  const linkedRows = await tx
    .select({
      studentId: students.id,
      studentTenantId: students.tenantId,
      linkTenantId: studentGuardians.tenantId,
      guardianTenantId: guardians.tenantId,
      studentDeletedAt: students.deletedAt,
    })
    .from(guardians)
    .innerJoin(
      studentGuardians,
      eq(studentGuardians.guardianId, guardians.id),
    )
    .innerJoin(
      students,
      eq(students.id, studentGuardians.studentId),
    )
    .where(and(
      eq(guardians.userId, target.expectedUserId),
      isNull(guardians.deletedAt),
    ));

  if (linkedRows.some(row =>
    row.studentTenantId !== tenant.id ||
    row.linkTenantId !== tenant.id ||
    row.guardianTenantId !== tenant.id
  )) {
    throw new HttpError(
      403,
      'Cross-school parent relationships are not eligible',
    );
  }

  const actualIds = new Set(
    linkedRows
      .filter(row => row.studentDeletedAt === null)
      .map(row => row.studentId.toString()),
  );

  if (!actualIds.has(studentId.toString())) {
    throw new HttpError(
      409,
      'Parent relationship has changed. Reload the profile.',
    );
  }

  const confirmation = target.impactConfirmation;

  if (!confirmation) {
    throw new HttpError(
      400,
      'Parent account confirmation is required',
    );
  }

  const expectedIds = new Set(
    confirmation.expectedAffectedStudentIds.map(String),
  );

  if (
    expectedIds.size !==
      confirmation.expectedAffectedStudentIds.length ||
    expectedIds.size !== actualIds.size ||
    [...actualIds].some(id => !expectedIds.has(id))
  ) {
    throw new HttpError(
      409,
      'Affected children have changed. Reload and confirm again.',
    );
  }

  if (
    actualIds.size > 1 &&
    confirmation.confirmSharedAccount !== true
  ) {
    throw new HttpError(
      409,
      'Shared parent account confirmation is required',
    );
  }
}

async function lockCredentialAccount(
  tx: CredentialTx,
  tenant: TenantContext,
  actorId: bigint,
  studentId: bigint,
  target: CredentialTarget,
) {
  assertAdministrator(tenant);

  if (target.expectedUserId === actorId) {
    throw new HttpError(
      403,
      'You cannot reset your own account here',
    );
  }

  if (target.type === 'parent') {
    // Bound lock waiting to avoid indefinite request blocking.
    await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);

    // Prevent concurrent relationship writes during validation
    // and credential mutation.
    await tx.execute(sql`
      LOCK TABLE ${guardians}, ${studentGuardians}, ${students}
      IN SHARE ROW EXCLUSIVE MODE
    `);
  }

  const [account] = await tx
    .select({
      id: users.id,
      username: users.username,
      userType: users.userType,
      status: users.status,
      passwordChangedAt: users.passwordChangedAt,
    })
    .from(users)
    .where(and(
      eq(users.id, target.expectedUserId),
      isNull(users.deletedAt),
    ))
    .for('update')
    .limit(1);

  if (!account || account.status !== 'active') {
    throw new HttpError(
      409,
      'Account is unavailable or inactive',
    );
  }

  const [student] = await tx
    .select({
      id: students.id,
      userId: students.userId,
      status: students.status,
    })
    .from(students)
    .where(and(
      eq(students.id, studentId),
      eq(students.tenantId, tenant.id),
      isNull(students.deletedAt),
    ))
    .for('update')
    .limit(1);

  if (!student) {
    throw new HttpError(404, 'Student not found');
  }

  if (student.status !== 'active') {
    throw new HttpError(409, 'Student is not active');
  }

  if (target.type === 'student') {
    if (
      student.userId !== account.id ||
      account.userType !== 'student'
    ) {
      throw new HttpError(
        409,
        'Student account relationship has changed',
      );
    }
  } else {
    const [guardian] = await tx
      .select({
        id: guardians.id,
        userId: guardians.userId,
      })
      .from(studentGuardians)
      .innerJoin(
        guardians,
        eq(studentGuardians.guardianId, guardians.id),
      )
      .where(and(
        eq(studentGuardians.studentId, studentId),
        eq(studentGuardians.guardianId, target.guardianId),
        eq(studentGuardians.tenantId, tenant.id),
        eq(guardians.tenantId, tenant.id),
        isNull(guardians.deletedAt),
      ))
      .for('update')
      .limit(1);

    if (
      !guardian ||
      guardian.userId !== account.id ||
      account.userType !== 'guardian'
    ) {
      throw new HttpError(
        409,
        'Parent account relationship has changed',
      );
    }
  }

  const accountMemberships = await tx
    .select({
      id: memberships.id,
      tenantId: memberships.tenantId,
      status: memberships.status,
    })
    .from(memberships)
    .where(eq(memberships.userId, account.id))
    .for('update');

  if (
    accountMemberships.length !== 1 ||
    accountMemberships[0].tenantId !== tenant.id ||
    accountMemberships[0].status !== 'active'
  ) {
    throw new HttpError(
      403,
      'Shared or unavailable school account',
    );
  }

  const accountRoles = await tx
    .select({
      code: roles.code,
      roleTenantId: roles.tenantId,
      linkTenantId: membershipRoles.tenantId,
    })
    .from(membershipRoles)
    .innerJoin(
      roles,
      eq(membershipRoles.roleId, roles.id),
    )
    .where(eq(
      membershipRoles.membershipId,
      accountMemberships[0].id,
    ))
    .for('update');

  const expectedRole =
    target.type === 'student' ? 'student' : 'parent';

  if (
    accountRoles.length === 0 ||
    accountRoles.some(role =>
      role.code !== expectedRole ||
      role.roleTenantId !== tenant.id ||
      role.linkTenantId !== tenant.id
    )
  ) {
    throw new HttpError(
      403,
      'Account role is not eligible for credential changes',
    );
  }

  if (target.type === 'parent') {
    await assertParentAccountImpact(
      tx,
      tenant,
      studentId,
      target,
    );
  }

  return account;
}

// CREDENTIAL_TRANSACTION_AUDIT

async function recordCredentialAudit(
  tx: CredentialTx,
  tenant: TenantContext,
  actorId: bigint,
  accountId: bigint,
  targetType: CredentialTarget['type'],
  operation: 'username_changed' | 'password_reset',
) {
  await tx.insert(auditLog).values({
    tenantId: tenant.id,
    actorId,
    action: `${targetType}.credentials.${operation}`,
    entityType: 'user',
    entityId: accountId.toString(),
  });
}

export async function updateCredentialUsername(
  tenant: TenantContext,
  actorId: bigint,
  studentId: bigint,
  input: UpdateCredentialUsernameInput,
) {
  assertAdministrator(tenant);

  try {
    return await db.transaction(async tx => {
      const account = await lockCredentialAccount(
        tx,
        tenant,
        actorId,
        studentId,
        input.target,
      );

      if (account.username !== input.expectedUsername) {
        throw new HttpError(
          409,
          'Username has changed. Reload the profile.',
        );
      }

      if (account.username === input.username) {
        throw new HttpError(
          400,
          'New username must be different',
        );
      }

      const [duplicate] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          sql`lower(${users.username}) = ${input.username}
              and ${users.id} <> ${account.id}`,
        )
        .limit(1);

      if (duplicate) {
        throw new HttpError(
          409,
          'Username is already in use',
        );
      }

      const [updated] = await tx
        .update(users)
        .set({
          username: input.username,
          updatedAt: new Date(),
        })
        .where(eq(users.id, account.id))
        .returning({
          userId: users.id,
          username: users.username,
          mustChangePassword: users.mustChangePassword,
        });

      if (!updated) {
        throw new HttpError(409, 'Account update failed');
      }

      await recordCredentialAudit(
        tx,
        tenant,
        actorId,
        account.id,
        input.target.type,
        'username_changed',
      );

      return updated;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new HttpError(
        409,
        'Username is already in use',
      );
    }

    throw error;
  }
}

export async function resetCredentialPassword(
  tenant: TenantContext,
  actorId: bigint,
  studentId: bigint,
  input: ResetCredentialPasswordInput,
) {
  assertAdministrator(tenant);

  const temporaryPassword =
    input.reset.mode === 'generate'
      ? randomBytes(18).toString('base64url') + '!A7'
      : input.reset.password;

  const passwordHash = await argon2.hash(
    temporaryPassword,
    { type: argon2.argon2id },
  );

  return await db.transaction(async tx => {
    const account = await lockCredentialAccount(
      tx,
      tenant,
      actorId,
      studentId,
      input.target,
    );

    if (account.username !== input.expectedUsername) {
      throw new HttpError(
        409,
        'Username has changed. Reload the profile.',
      );
    }

    const expectedTime =
      input.expectedPasswordChangedAt === null
        ? null
        : new Date(input.expectedPasswordChangedAt).getTime();

    const actualTime =
      account.passwordChangedAt?.getTime() ?? null;

    if (actualTime !== expectedTime) {
      throw new HttpError(
        409,
        'Password was changed. Reload the profile.',
      );
    }

    const now = new Date();

    const [updated] = await tx
      .update(users)
      .set({
        passwordHash,
        version: sql`${users.version} + 1`,
        passwordChangedAt: now,
        mustChangePassword: true,
        failedLoginCount: 0,
        lockedUntil: null,
        updatedAt: now,
      })
      .where(eq(users.id, account.id))
      .returning({
        userId: users.id,
        username: users.username,
        mustChangePassword: users.mustChangePassword,
        passwordChangedAt: users.passwordChangedAt,
      });

    if (!updated) {
      throw new HttpError(409, 'Password reset failed');
    }

    await tx
      .update(refreshTokens)
      .set({
        revokedAt: now,
        revokedReason: 'admin_password_reset',
      })
      .where(and(
        eq(refreshTokens.userId, account.id),
        isNull(refreshTokens.revokedAt),
      ));

    await recordCredentialAudit(
      tx,
      tenant,
      actorId,
      account.id,
      input.target.type,
      'password_reset',
    );

    return {
      ...updated,
      temporaryPassword,
      refreshTokensRevoked: true,
    };
  });
}
