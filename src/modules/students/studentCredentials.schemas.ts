import { z } from 'zod';

const accountId = z.string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine(
    value =>
      /^[1-9]\d{0,18}$/.test(value) &&
      BigInt(value) <= 9223372036854775807n,
    'Invalid account ID',
  )
  .transform(value => BigInt(value));

const username = z.string()
  .trim()
  .min(3)
  .max(50)
  .regex(
    /^[a-zA-Z0-9._-]+$/,
    'Invalid username format',
  )
  .toLowerCase();

const password = z.string()
  .min(12, 'Password must contain at least 12 characters')
  .max(128)
  .refine(
    value => value.trim().length >= 12,
    'Password must not contain only whitespace',
  );

// SHARED_PARENT_CONFIRMATION_SCHEMA

const parentImpactConfirmation = z.object({
  expectedAffectedStudentIds: z.array(accountId)
    .min(1, 'At least one affected student is required')
    .max(100)
    .refine(
      ids => new Set(ids.map(String)).size === ids.length,
      'Duplicate affected student IDs are not allowed',
    ),

  confirmSharedAccount: z.boolean(),
}).strict().superRefine((value, ctx) => {
  if (
    value.expectedAffectedStudentIds.length > 1 &&
    value.confirmSharedAccount !== true
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['confirmSharedAccount'],
      message: 'Shared parent account confirmation is required',
    });
  }
});

const target = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('student'),
    expectedUserId: accountId,
  }).strict(),

  z.object({
    type: z.literal('parent'),
    guardianId: accountId,
    expectedUserId: accountId,
    impactConfirmation: parentImpactConfirmation,
  }).strict(),
]);

export const updateCredentialUsernameSchema = z.object({
  target,
  expectedUsername: z.string().max(50).nullable(),
  username,
}).strict();

export const resetCredentialPasswordSchema = z.object({
  target,

  expectedUsername: z.string().max(50).nullable(),

  expectedPasswordChangedAt: z.string()
    .datetime({ offset: true })
    .nullable(),

  reset: z.discriminatedUnion('mode', [
    z.object({
      mode: z.literal('manual'),
      password,
    }).strict(),

    z.object({
      mode: z.literal('generate'),
    }).strict(),
  ]),
}).strict();

export type UpdateCredentialUsernameInput =
  z.infer<typeof updateCredentialUsernameSchema>;

export type ResetCredentialPasswordInput =
  z.infer<typeof resetCredentialPasswordSchema>;
