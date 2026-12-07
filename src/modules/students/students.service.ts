import { locateFile } from '../files/files.service';
import { and, asc, count, desc, eq, getTableColumns, gte, ilike, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import {
  admissions,
  classes,
  classrooms,
  files,
  guardians,
  memberships,
  sections,
  staff,
  studentDocuments,
  studentGuardians,
  studentHouses,
  students,
  subjects,
  timeSlots,
  timetableEntries,
  users,
} from '../../db/schema';
import { HttpError } from '../../lib/errors';
import { schoolToday } from '../../lib/schoolDate';
import { assertStudentReadable, resolveStudentScope, studentScopeCondition } from '../../lib/ownership';
import { isForeignKeyViolation, isUniqueViolation } from '../../lib/pgErrors';
import type { TenantContext } from '../../lib/tenant';
import type { AuthUser } from '../../middleware/authenticate';
import { resolveAcademicYearId } from '../academic-years/academicYears.service';
import type {
  CreateGuardianInput,
  CreateStudentDocumentInput,
  CreateStudentHouseInput,
  CreateStudentInput,
  LinkStudentGuardianInput,
  ListGuardiansInput,
  ListStudentHousesInput,
  ListStudentsInput,
  UpdateGuardianInput,
  UpdateStudentDocumentInput,
  UpdateStudentGuardianInput,
  UpdateStudentHouseInput,
  UpdateStudentInput,
  UpdateStudentStatusInput,
  VerifyStudentDocumentInput,
} from './students.schemas';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type StudentRow = typeof students.$inferSelect;
type StudentInsert = typeof students.$inferInsert;
type GuardianRow = typeof guardians.$inferSelect;
type GuardianInsert = typeof guardians.$inferInsert;
type HouseRow = typeof studentHouses.$inferSelect;

const HIDDEN = new Set<string>(['tenantId', 'deletedAt', 'deletedBy']);
const toRow = (row: object) => Object.fromEntries(Object.entries(row).filter(([k]) => !HIDDEN.has(k)));
const joinName = (first: string, last: string) => [first, last].filter(Boolean).join(' ');
const todayStr = () => new Date().toISOString().slice(0, 10);
const pageMeta = (page: number, limit: number, total: number) => ({
  page,
  limit,
  total,
  pages: Math.ceil(total / limit),
});

const LEFT_STATUSES = new Set(['alumni', 'transferred_out', 'expelled']);

// ---------------------------------------------------------------- loaders & assertions
async function loadStudent(tenantId: bigint, id: bigint, runner: Tx | typeof db = db): Promise<StudentRow> {
  const [row] = await runner
    .select()
    .from(students)
    .where(and(eq(students.id, id), eq(students.tenantId, tenantId), isNull(students.deletedAt)))
    .limit(1);
  if (!row) throw new HttpError(404, 'Student not found');
  return row;
}

async function loadGuardian(tenantId: bigint, id: bigint, runner: Tx | typeof db = db): Promise<GuardianRow> {
  const [row] = await runner
    .select()
    .from(guardians)
    .where(and(eq(guardians.id, id), eq(guardians.tenantId, tenantId), isNull(guardians.deletedAt)))
    .limit(1);
  if (!row) throw new HttpError(404, 'Guardian not found');
  return row;
}

async function loadHouse(tenantId: bigint, id: bigint): Promise<HouseRow> {
  const [row] = await db
    .select()
    .from(studentHouses)
    .where(and(eq(studentHouses.id, id), eq(studentHouses.tenantId, tenantId), isNull(studentHouses.deletedAt)))
    .limit(1);
  if (!row) throw new HttpError(404, 'Student house not found');
  return row;
}

async function assertHouseInTenant(tenantId: bigint, houseId: bigint) {
  const [row] = await db
    .select({ id: studentHouses.id })
    .from(studentHouses)
    .where(and(eq(studentHouses.id, houseId), eq(studentHouses.tenantId, tenantId), isNull(studentHouses.deletedAt)))
    .limit(1);
  if (!row) throw new HttpError(400, 'Student house not found in this school');
}

async function assertStaffInTenant(tenantId: bigint, staffId: bigint) {
  const [row] = await db
    .select({ id: staff.id })
    .from(staff)
    .where(and(eq(staff.id, staffId), eq(staff.tenantId, tenantId), isNull(staff.deletedAt)))
    .limit(1);
  if (!row) throw new HttpError(400, 'Staff member not found in this school');
}

async function assertUserRelation(tenantId: bigint, userId: bigint, selfId?: bigint) {
  const [member] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId), eq(memberships.status, 'active')))
    .limit(1);
  if (!member) throw new HttpError(400, 'That user is not an active member of this school');

  const [linked] = await db
    .select({ id: students.id })
    .from(students)
    .where(
      and(
        eq(students.tenantId, tenantId),
        eq(students.userId, userId),
        isNull(students.deletedAt),
        selfId === undefined ? undefined : ne(students.id, selfId),
      ),
    )
    .limit(1);
  if (linked) throw new HttpError(409, 'That user is already linked to another student');
}

async function assertGuardianUserRelation(tenantId: bigint, userId: bigint, selfId?: bigint) {
  const [member] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId), eq(memberships.status, 'active')))
    .limit(1);
  if (!member) throw new HttpError(400, 'That user is not an active member of this school');

  const [linked] = await db
    .select({ id: guardians.id })
    .from(guardians)
    .where(
      and(
        eq(guardians.tenantId, tenantId),
        eq(guardians.userId, userId),
        isNull(guardians.deletedAt),
        selfId === undefined ? undefined : ne(guardians.id, selfId),
      ),
    )
    .limit(1);
  if (linked) throw new HttpError(409, 'That user is already linked to another guardian');
}

async function assertAdmissionRelation(tenantId: bigint, admissionId: bigint, selfId?: bigint) {
  const [adm] = await db
    .select({ id: admissions.id, studentId: admissions.studentId })
    .from(admissions)
    .where(and(eq(admissions.id, admissionId), eq(admissions.tenantId, tenantId), isNull(admissions.deletedAt)))
    .limit(1);
  if (!adm) throw new HttpError(400, 'Admission not found in this school');
  if (adm.studentId !== null && adm.studentId !== selfId) {
    throw new HttpError(409, 'That admission is already linked to another student');
  }
}

async function nextAdmissionNo(tx: Tx, tenantId: bigint, year: string, offset: number): Promise<string> {
  const prefix = `STU-${year}-`;
  const [r] = await tx
    .select({ max: sql<number | null>`max(substring(${students.admissionNo} from ${prefix.length + 1}::int)::int)` })
    .from(students)
    .where(and(eq(students.tenantId, tenantId), sql`${students.admissionNo} ~ ${'^STU-' + year + '-[0-9]+$'}`));
  return `${prefix}${String(Number(r?.max ?? 0) + 1 + offset).padStart(4, '0')}`;
}

function guardianToColumns(input: Partial<CreateGuardianInput>): Partial<GuardianInsert> {
  const { annualIncome, ...plain } = input;
  const cols: Partial<GuardianInsert> = { ...plain };
  if (annualIncome !== undefined) {
    cols.annualIncome = annualIncome === null ? null : annualIncome.toFixed(2);
  }
  return cols;
}

// ================================================================ STUDENT HOUSES
const HOUSE_NAME_TAKEN = 'A student house with that name already exists in this school';

export async function listStudentHouses(tenant: TenantContext, q: ListStudentHousesInput) {
  const where = and(
    eq(studentHouses.tenantId, tenant.id),
    isNull(studentHouses.deletedAt),
    q.isActive !== undefined ? eq(studentHouses.isActive, q.isActive) : undefined,
  );

  const [rows, counts] = await Promise.all([
    db
      .select({
        ...getTableColumns(studentHouses),
        houseMasterName: staff.fullName,
      })
      .from(studentHouses)
      .leftJoin(staff, eq(studentHouses.houseMasterId, staff.id))
      .where(where)
      .orderBy(asc(studentHouses.name)),
    db
      .select({ studentHouseId: students.studentHouseId, total: count() })
      .from(students)
      .where(and(eq(students.tenantId, tenant.id), isNull(students.deletedAt)))
      .groupBy(students.studentHouseId),
  ]);

  const studentCount = new Map(counts.filter((c) => c.studentHouseId !== null).map((c) => [c.studentHouseId!, c.total]));
  return rows.map((r) => ({ ...toRow(r), studentCount: studentCount.get(r.id) ?? 0 }));
}

export async function getStudentHouse(tenant: TenantContext, id: bigint) {
  const house = await loadHouse(tenant.id, id);
  const [{ total }] = await db
    .select({ total: count() })
    .from(students)
    .where(and(eq(students.tenantId, tenant.id), eq(students.studentHouseId, id), isNull(students.deletedAt)));
  return { ...toRow(house), studentCount: total };
}

export async function createStudentHouse(tenant: TenantContext, _actor: AuthUser, input: CreateStudentHouseInput) {
  if (input.houseMasterId) await assertStaffInTenant(tenant.id, input.houseMasterId);
  try {
    const [row] = await db
      .insert(studentHouses)
      .values({
        tenantId: tenant.id,
        name: input.name,
        color: input.color ?? null,
        motto: input.motto ?? null,
        houseMasterId: input.houseMasterId ?? null,
        isActive: input.isActive ?? true,
      })
      .returning();
    return toRow(row);
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, HOUSE_NAME_TAKEN);
    throw e;
  }
}

export async function updateStudentHouse(
  tenant: TenantContext,
  _actor: AuthUser,
  id: bigint,
  input: UpdateStudentHouseInput,
) {
  await loadHouse(tenant.id, id);
  if (input.houseMasterId) await assertStaffInTenant(tenant.id, input.houseMasterId);
  try {
    const [row] = await db
      .update(studentHouses)
      .set(input)
      .where(and(eq(studentHouses.id, id), eq(studentHouses.tenantId, tenant.id), isNull(studentHouses.deletedAt)))
      .returning();
    return toRow(row);
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, HOUSE_NAME_TAKEN);
    throw e;
  }
}

export async function removeStudentHouse(tenant: TenantContext, actor: AuthUser, id: bigint): Promise<void> {
  await loadHouse(tenant.id, id);
  const [{ total }] = await db
    .select({ total: count() })
    .from(students)
    .where(and(eq(students.tenantId, tenant.id), eq(students.studentHouseId, id), isNull(students.deletedAt)));
  if (total > 0) throw new HttpError(409, 'Reassign students in this house first');
  await db
    .update(studentHouses)
    .set({ deletedAt: new Date(), deletedBy: actor.id })
    .where(and(eq(studentHouses.id, id), eq(studentHouses.tenantId, tenant.id)));
}

// ================================================================ GUARDIANS
export async function listGuardians(tenant: TenantContext, actor: AuthUser, q: ListGuardiansInput) {
  const scope = await resolveStudentScope(tenant, actor.id, 'students.view');
  let allowedGuardianIds: bigint[] | null = null;
  if (scope.scoped) {
    const idSet = new Set<bigint>(scope.guardianIds);
    if (scope.studentIds.length > 0) {
      const links = await db
        .select({ guardianId: studentGuardians.guardianId })
        .from(studentGuardians)
        .where(and(eq(studentGuardians.tenantId, tenant.id), inArray(studentGuardians.studentId, scope.studentIds)));
      for (const l of links) idSet.add(l.guardianId);
    }
    allowedGuardianIds = [...idSet];
    if (allowedGuardianIds.length === 0) return { rows: [], meta: pageMeta(q.page, q.limit, 0) };
  }

  const where = and(
    eq(guardians.tenantId, tenant.id),
    isNull(guardians.deletedAt),
    allowedGuardianIds ? inArray(guardians.id, allowedGuardianIds) : undefined,
    q.relation ? eq(guardians.relation, q.relation) : undefined,
    q.isEmergencyContact !== undefined ? eq(guardians.isEmergencyContact, q.isEmergencyContact) : undefined,
    q.q
      ? or(
          ilike(guardians.fullName, `%${q.q}%`),
          ilike(guardians.phone, `%${q.q}%`),
          ilike(guardians.email, `%${q.q}%`),
        )
      : undefined,
  );

  const [rows, [{ total }]] = await Promise.all([
    db.select().from(guardians).where(where).orderBy(asc(guardians.fullName), asc(guardians.id)).offset((q.page - 1) * q.limit).limit(q.limit),
    db.select({ total: count() }).from(guardians).where(where),
  ]);

  return { rows: rows.map(toRow), meta: pageMeta(q.page, q.limit, total) };
}

export async function getGuardian(tenant: TenantContext, actor: AuthUser, id: bigint) {
  const scope = await resolveStudentScope(tenant, actor.id, 'students.view');
  const guardian = await loadGuardian(tenant.id, id);
  const linkedStudents = await db
    .select({
      studentId: students.id,
      admissionNo: students.admissionNo,
      fullName: students.fullName,
      status: students.status,
      isPrimary: studentGuardians.isPrimary,
      canPickUp: studentGuardians.canPickUp,
    })
    .from(studentGuardians)
    .innerJoin(students, eq(studentGuardians.studentId, students.id))
    .where(and(eq(studentGuardians.tenantId, tenant.id), eq(studentGuardians.guardianId, id), isNull(students.deletedAt)))
    .orderBy(asc(students.fullName));

  if (scope.scoped) {
    const isSelfGuardian = scope.guardianIds.includes(id);
    const sharesStudent = linkedStudents.some((s) => scope.studentIds.includes(s.studentId));
    if (!isSelfGuardian && !sharesStudent) {
      throw new HttpError(404, 'Guardian not found');
    }
  }

  return { ...toRow(guardian), students: linkedStudents };
}

export async function createGuardian(tenant: TenantContext, _actor: AuthUser, input: CreateGuardianInput) {
  if (input.userId) await assertGuardianUserRelation(tenant.id, input.userId);
  try {
    const [row] = await db
      .insert(guardians)
      .values({
        ...guardianToColumns(input),
        tenantId: tenant.id,
        fullName: input.fullName,
        relation: input.relation,
        phone: input.phone,
        isEmergencyContact: input.isEmergencyContact ?? false,
      })
      .returning();
    return toRow(row);
  } catch (e) {
    if (isForeignKeyViolation(e)) throw new HttpError(400, 'Invalid reference ID provided');
    throw e;
  }
}

export async function updateGuardian(tenant: TenantContext, _actor: AuthUser, id: bigint, input: UpdateGuardianInput) {
  await loadGuardian(tenant.id, id);
  if (input.userId) await assertGuardianUserRelation(tenant.id, input.userId, id);
  try {
    const [row] = await db
      .update(guardians)
      .set(guardianToColumns(input))
      .where(and(eq(guardians.id, id), eq(guardians.tenantId, tenant.id), isNull(guardians.deletedAt)))
      .returning();
    return toRow(row);
  } catch (e) {
    if (isForeignKeyViolation(e)) throw new HttpError(400, 'Invalid reference ID provided');
    throw e;
  }
}

export async function removeGuardian(tenant: TenantContext, actor: AuthUser, id: bigint): Promise<void> {
  await loadGuardian(tenant.id, id);
  const [{ total }] = await db
    .select({ total: count() })
    .from(studentGuardians)
    .innerJoin(students, eq(studentGuardians.studentId, students.id))
    .where(and(eq(studentGuardians.tenantId, tenant.id), eq(studentGuardians.guardianId, id), isNull(students.deletedAt)));
  if (total > 0) throw new HttpError(409, 'Unlink this guardian from active students first');

  await db
    .update(guardians)
    .set({ deletedAt: new Date(), deletedBy: actor.id })
    .where(and(eq(guardians.id, id), eq(guardians.tenantId, tenant.id)));
}

// ================================================================ STUDENTS
async function loadStudentGuardiansList(tenantId: bigint, studentId: bigint, runner: Tx | typeof db = db) {
  return runner
    .select({
      ...getTableColumns(guardians),
      isPrimary: studentGuardians.isPrimary,
      canPickUp: studentGuardians.canPickUp,
      linkedAt: studentGuardians.createdAt,
    })
    .from(studentGuardians)
    .innerJoin(guardians, eq(studentGuardians.guardianId, guardians.id))
    .where(
      and(
        eq(studentGuardians.tenantId, tenantId),
        eq(studentGuardians.studentId, studentId),
        isNull(guardians.deletedAt),
      ),
    )
    .orderBy(desc(studentGuardians.isPrimary), asc(guardians.fullName));
}

async function loadStudentDocumentsList(tenantId: bigint, studentId: bigint, runner: Tx | typeof db = db) {
  return runner
    .select({
      ...getTableColumns(studentDocuments),
      verifiedByName: users.fullName,
    })
    .from(studentDocuments)
    .leftJoin(users, eq(studentDocuments.verifiedBy, users.id))
    .where(and(eq(studentDocuments.tenantId, tenantId), eq(studentDocuments.studentId, studentId)))
    .orderBy(desc(studentDocuments.createdAt), desc(studentDocuments.id));
}

export async function listStudents(tenant: TenantContext, actor: AuthUser, q: ListStudentsInput) {
  const scope = await resolveStudentScope(tenant, actor.id, 'students.view');
  const scopeCond = studentScopeCondition(students.id, scope);
  if (scopeCond === null) return { rows: [], meta: pageMeta(q.page, q.limit, 0) };

  const where = and(
    eq(students.tenantId, tenant.id),
    isNull(students.deletedAt),
    scopeCond,
    q.status ? eq(students.status, q.status) : undefined,
    q.studentHouseId ? eq(students.studentHouseId, q.studentHouseId) : undefined,
    q.gender ? eq(students.gender, q.gender) : undefined,
    q.q
      ? or(
          ilike(students.admissionNo, `%${q.q}%`),
          ilike(students.firstName, `%${q.q}%`),
          ilike(students.lastName, `%${q.q}%`),
          ilike(students.fullName, `%${q.q}%`),
        )
      : undefined,
  );

  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        ...getTableColumns(students),
        houseName: studentHouses.name,
        primaryGuardianName: guardians.fullName,
        primaryGuardianPhone: guardians.phone,
        className: classes.name,
        gradeLevel: classes.gradeLevel,
      })
      .from(students)
      .leftJoin(studentHouses, eq(students.studentHouseId, studentHouses.id))
      .leftJoin(guardians, eq(students.primaryGuardianId, guardians.id))
      .leftJoin(admissions, and(
        eq(admissions.studentId, students.id),
        eq(admissions.tenantId, tenant.id),
        isNull(admissions.deletedAt)
      ))
      .leftJoin(classes, and(
        eq(classes.tenantId, tenant.id),
        isNull(classes.deletedAt),
        sql`${classes.id}::text = coalesce(${admissions.classId}::text, "students"."import_data"->'__importContext'->>'classId')`
      ))
      .where(where)
      .orderBy(asc(students.admissionNo), asc(students.id))
      .offset((q.page - 1) * q.limit)
      .limit(q.limit),
    db.select({ total: count() }).from(students).where(where),
  ]);

  return { rows: rows.map(toRow), meta: pageMeta(q.page, q.limit, total) };
}

async function loadStudentCore(tenantId: bigint, whereCond: ReturnType<typeof and>) {
  const [row] = await db
    .select({
      ...getTableColumns(students),
      houseName: studentHouses.name,
      houseColor: studentHouses.color,
      className: classes.name,
      gradeLevel: classes.gradeLevel,
      previousSchool: admissions.previousSchool,
    })
    .from(students)
    .leftJoin(studentHouses, eq(students.studentHouseId, studentHouses.id))
    .leftJoin(
      admissions,
      and(
        eq(admissions.tenantId, tenantId),
        or(eq(admissions.id, students.admissionId), eq(admissions.studentId, students.id)),
        isNull(admissions.deletedAt),
      ),
    )
    .leftJoin(classes, eq(classes.id, admissions.classId))
    .where(whereCond)
    .limit(1);
  return row ?? null;
}

async function loadStudentAdmissionSummary(tenantId: bigint, admissionId: bigint | null) {
  if (!admissionId) return null;
  const rows = await db
    .select({
      id: admissions.id,
      applicationNo: admissions.applicationNo,
      status: admissions.status,
      appliedOn: admissions.appliedOn,
    })
    .from(admissions)
    .where(and(eq(admissions.id, admissionId), eq(admissions.tenantId, tenantId), isNull(admissions.deletedAt)))
    .limit(1);
  return rows[0] ?? null;
}

export async function getStudent(tenant: TenantContext, actor: AuthUser, id: bigint) {
  const scope = await resolveStudentScope(tenant, actor.id, 'students.view');
  assertStudentReadable(scope, id, 'Student not found');

  const row = await loadStudentCore(
    tenant.id,
    and(eq(students.id, id), eq(students.tenantId, tenant.id), isNull(students.deletedAt)),
  );
  if (!row) throw new HttpError(404, 'Student not found');

  const [guardianList, documentList, admission] = await Promise.all([
    loadStudentGuardiansList(tenant.id, id),
    loadStudentDocumentsList(tenant.id, id),
    loadStudentAdmissionSummary(tenant.id, row.admissionId),
  ]);

  return {
    ...toRow(row),
    admission,
    guardians: guardianList.map(toRow),
    documents: documentList.map(toRow),
  };
}

// The signed-in student's own record + guardians + house + class + documents.
// No permission check: the lookup is tied to the caller's own login (students.userId).
export async function getMyStudent(tenant: TenantContext, actor: AuthUser) {
  const row = await loadStudentCore(
    tenant.id,
    and(eq(students.tenantId, tenant.id), eq(students.userId, actor.id), isNull(students.deletedAt)),
  );
  if (!row) throw new HttpError(404, 'No student record is linked to this login');

  const [guardianRows, documentRows, admission] = await Promise.all([
    db
      .select({
        id: guardians.id,
        fullName: guardians.fullName,
        relation: guardians.relation,
        phone: guardians.phone,
        email: guardians.email,
        occupation: guardians.occupation,
        isPrimary: studentGuardians.isPrimary,
        canPickUp: studentGuardians.canPickUp,
      })
      .from(studentGuardians)
      .innerJoin(guardians, eq(studentGuardians.guardianId, guardians.id))
      .where(
        and(
          eq(studentGuardians.tenantId, tenant.id),
          eq(studentGuardians.studentId, row.id),
          isNull(guardians.deletedAt),
        ),
      )
      .orderBy(desc(studentGuardians.isPrimary), asc(guardians.fullName)),
    loadStudentDocumentsList(tenant.id, row.id),
    loadStudentAdmissionSummary(tenant.id, row.admissionId),
  ]);

  return {
    ...toRow(row),
    admission,
    guardians: guardianRows.map(toRow),
    documents: documentRows.map(toRow),
  };
}

// ================================================================ MY CLASS & TIMETABLE (signed-in student)
// The caller's own class, section and weekly timetable. Tied to their login (students.userId), no staff permission.
// Section: while a class has exactly one active section the student is in it; with several, a section must be assigned first.
export async function getMyTimetable(tenant: TenantContext, actor: AuthUser) {
  const [me] = await db
    .select({ id: students.id, classId: admissions.classId, className: classes.name })
    .from(students)
    .leftJoin(admissions, and(eq(admissions.studentId, students.id), isNull(admissions.deletedAt)))
    .leftJoin(classes, eq(classes.id, admissions.classId))
    .where(and(eq(students.tenantId, tenant.id), eq(students.userId, actor.id), isNull(students.deletedAt)))
    .limit(1);
  if (!me) throw new HttpError(404, 'No student record is linked to this login');

  const empty = (message: string, sectionId: bigint | null = null, sectionName: string | null = null) => ({
    classId: me.classId ?? null,
    className: me.className ?? null,
    sectionId,
    sectionName,
    message,
    slots: [] as unknown[],
    entries: [] as unknown[],
  });

  if (me.classId === null || me.classId === undefined) return empty('No class is assigned to you yet.');

  const classSections = await db
    .select({ id: sections.id, name: sections.name })
    .from(sections)
    .where(
      and(
        eq(sections.tenantId, tenant.id),
        eq(sections.classId, me.classId),
        isNull(sections.deletedAt),
        eq(sections.status, 'active'),
      ),
    )
    .orderBy(asc(sections.name));

  if (classSections.length === 0) return empty('Your class has no section yet.');
  if (classSections.length > 1) return empty('Your section has not been assigned yet. Please contact the school office.');

  const section = classSections[0];
  const [today, yearId] = await Promise.all([schoolToday(tenant), resolveAcademicYearId(tenant)]);

  const [slots, entries] = await Promise.all([
    db
      .select({
        id: timeSlots.id,
        name: timeSlots.name,
        sequence: timeSlots.sequence,
        dayType: timeSlots.dayType,
        days: timeSlots.days,
        startsAt: timeSlots.startsAt,
        endsAt: timeSlots.endsAt,
        isBreak: timeSlots.isBreak,
      })
      .from(timeSlots)
      .where(and(eq(timeSlots.tenantId, tenant.id), eq(timeSlots.isActive, true)))
      .orderBy(asc(timeSlots.sequence), asc(timeSlots.dayType)),
    db
      .select({
        id: timetableEntries.id,
        dayOfWeek: timetableEntries.dayOfWeek,
        timeSlotId: timetableEntries.timeSlotId,
        slotName: timeSlots.name,
        slotSequence: timeSlots.sequence,
        startsAt: timeSlots.startsAt,
        endsAt: timeSlots.endsAt,
        // planner rows may have no subject or teacher: the title stands in for the subject name
        subjectName: sql<string | null>`coalesce(${subjects.name}, ${timetableEntries.title})`,
        title: timetableEntries.title,
        source: timetableEntries.source,
        subjectCode: subjects.code,
        subjectColor: subjects.color,
        teacherName: staff.fullName,
        classroomCode: classrooms.code,
      })
      .from(timetableEntries)
      .leftJoin(subjects, eq(timetableEntries.subjectId, subjects.id))
      .leftJoin(staff, eq(timetableEntries.teacherId, staff.id))
      .innerJoin(timeSlots, eq(timetableEntries.timeSlotId, timeSlots.id))
      .leftJoin(classrooms, eq(timetableEntries.classroomId, classrooms.id))
      .where(
        and(
          eq(timetableEntries.tenantId, tenant.id),
          eq(timetableEntries.sectionId, section.id),
          eq(timetableEntries.status, 'active'),
          eq(timetableEntries.academicYearId, yearId),
          eq(timeSlots.isActive, true),
          sql`${timetableEntries.dayOfWeek} = ANY(${timeSlots.days})`,
          lte(timetableEntries.effectiveFrom, today),
          or(isNull(timetableEntries.effectiveTo), gte(timetableEntries.effectiveTo, today)),
        ),
      )
      .orderBy(asc(timetableEntries.dayOfWeek), asc(timeSlots.sequence)),
  ]);

  return {
    classId: me.classId,
    className: me.className ?? null,
    sectionId: section.id,
    sectionName: section.name,
    message: '',
    today,
    slots,
    entries,
  };
}

export async function createStudent(tenant: TenantContext, _actor: AuthUser, input: CreateStudentInput) {
  if (input.userId) await assertUserRelation(tenant.id, input.userId);
  if (input.admissionId) await assertAdmissionRelation(tenant.id, input.admissionId);
  if (input.studentHouseId) await assertHouseInTenant(tenant.id, input.studentHouseId);
  if (input.primaryGuardianId) await loadGuardian(tenant.id, input.primaryGuardianId);

  const status = input.status ?? 'active';
  if (LEFT_STATUSES.has(status) && !input.leftOn) {
    throw new HttpError(400, 'Validation failed', [
      { field: 'leftOn', message: `Required when status is ${status}` },
    ]);
  }

  const inlineGuardians = input.guardians ?? [];
  if (inlineGuardians.length > 0) {
    const gIds = inlineGuardians.map((g) => g.guardianId);
    if (new Set(gIds).size !== gIds.length) {
      throw new HttpError(400, 'Validation failed', [{ field: 'guardians', message: 'Duplicate guardianId in list' }]);
    }
    if (inlineGuardians.filter((g) => g.isPrimary).length > 1) {
      throw new HttpError(400, 'Validation failed', [{ field: 'guardians', message: 'Only one guardian can be primary' }]);
    }
    const found = await db
      .select({ id: guardians.id })
      .from(guardians)
      .where(and(eq(guardians.tenantId, tenant.id), isNull(guardians.deletedAt), inArray(guardians.id, gIds)));
    const missing = gIds.filter((gid) => !found.some((f) => f.id === gid));
    if (missing.length > 0) {
      throw new HttpError(400, `Guardian not found in this school: ${missing.join(', ')}`);
    }
  }

  const admittedOn = input.admittedOn ?? todayStr();
  const year = admittedOn.slice(0, 4);
  const { guardians: _g, ...studentData } = input;
  const primaryFromList = inlineGuardians.find((g) => g.isPrimary)?.guardianId;
  const primaryGuardianId = primaryFromList ?? input.primaryGuardianId ?? null;

  try {
    return await db.transaction(async (tx) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const admissionNo = input.admissionNo ?? (await nextAdmissionNo(tx, tenant.id, year, attempt));
        try {
          // Savepoint per attempt: a unique violation must not abort the whole transaction.
          return await tx.transaction(async (sp) => {
            const [createdRow] = await sp
              .insert(students)
              .values({
                ...(studentData as Partial<StudentInsert>),
                tenantId: tenant.id,
                admissionNo,
                firstName: input.firstName,
                lastName: input.lastName,
                fullName: input.fullName ?? joinName(input.firstName, input.lastName),
                dob: input.dob,
                primaryGuardianId,
                status,
                admittedOn,
              })
              .returning();

            if (inlineGuardians.length > 0) {
              await sp.insert(studentGuardians).values(
                inlineGuardians.map((g) => ({
                  studentId: createdRow.id,
                  guardianId: g.guardianId,
                  tenantId: tenant.id,
                  isPrimary: g.isPrimary,
                  canPickUp: g.canPickUp,
                })),
              );
            }

            if (primaryGuardianId && !inlineGuardians.some((g) => g.guardianId === primaryGuardianId)) {
              await sp.insert(studentGuardians).values({
                studentId: createdRow.id,
                guardianId: primaryGuardianId,
                tenantId: tenant.id,
                isPrimary: true,
                canPickUp: true,
              });
            }

            if (input.admissionId) {
              await sp
                .update(admissions)
                .set({ studentId: createdRow.id })
                .where(and(eq(admissions.id, input.admissionId), eq(admissions.tenantId, tenant.id), isNull(admissions.studentId)));
            }

            const linkedGuardians = await loadStudentGuardiansList(tenant.id, createdRow.id, sp);
            return { ...toRow(createdRow), guardians: linkedGuardians.map(toRow) };
          });
        } catch (e) {
          if (!isUniqueViolation(e) || input.admissionNo) throw e;
        }
      }
      throw new HttpError(409, 'Could not generate an admission number, please try again');
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, 'That admission number or admission link is already used in this school');
    if (isForeignKeyViolation(e)) throw new HttpError(400, 'Invalid reference ID provided');
    throw e;
  }
}

export async function updateStudent(
  tenant: TenantContext,
  _actor: AuthUser,
  id: bigint,
  input: UpdateStudentInput,
) {
  const existing = await loadStudent(tenant.id, id);
  if (input.userId) await assertUserRelation(tenant.id, input.userId, id);
  if (input.admissionId) await assertAdmissionRelation(tenant.id, input.admissionId, id);
  if (input.studentHouseId) await assertHouseInTenant(tenant.id, input.studentHouseId);
  if (input.primaryGuardianId) await loadGuardian(tenant.id, input.primaryGuardianId);

  const nextStatus = input.status ?? existing.status;
  const nextLeftOn = input.leftOn !== undefined ? input.leftOn : existing.leftOn;
  if (LEFT_STATUSES.has(nextStatus) && !nextLeftOn) {
    throw new HttpError(400, 'Validation failed', [
      { field: 'leftOn', message: `Required when status is ${nextStatus}` },
    ]);
  }

  const nextFirst = input.firstName ?? existing.firstName;
  const nextLast = input.lastName ?? existing.lastName;
  const computedFullName =
    input.fullName !== undefined
      ? input.fullName
      : input.firstName !== undefined || input.lastName !== undefined
        ? joinName(nextFirst, nextLast)
        : existing.fullName;

  try {
    return await db.transaction(async (tx) => {
      if (input.primaryGuardianId !== undefined) {
        await tx
          .update(studentGuardians)
          .set({ isPrimary: false })
          .where(and(eq(studentGuardians.tenantId, tenant.id), eq(studentGuardians.studentId, id)));

        if (input.primaryGuardianId !== null) {
          const [existingLink] = await tx
            .select()
            .from(studentGuardians)
            .where(and(eq(studentGuardians.studentId, id), eq(studentGuardians.guardianId, input.primaryGuardianId)))
            .limit(1);
          if (existingLink) {
            await tx
              .update(studentGuardians)
              .set({ isPrimary: true })
              .where(and(eq(studentGuardians.studentId, id), eq(studentGuardians.guardianId, input.primaryGuardianId)));
          } else {
            await tx.insert(studentGuardians).values({
              studentId: id,
              guardianId: input.primaryGuardianId,
              tenantId: tenant.id,
              isPrimary: true,
              canPickUp: true,
            });
          }
        }
      }

      const [row] = await tx
        .update(students)
        .set({
          ...(input as Partial<StudentInsert>),
          fullName: computedFullName,
        })
        .where(and(eq(students.id, id), eq(students.tenantId, tenant.id), isNull(students.deletedAt)))
        .returning();
      return toRow(row);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, 'That admission number or admission link is already used in this school');
    if (isForeignKeyViolation(e)) throw new HttpError(400, 'Invalid reference ID provided');
    throw e;
  }
}

export async function updateStudentStatus(
  tenant: TenantContext,
  actor: AuthUser,
  id: bigint,
  input: UpdateStudentStatusInput,
) {
  return updateStudent(tenant, actor, id, input);
}

export async function removeStudent(tenant: TenantContext, actor: AuthUser, id: bigint): Promise<void> {
  await loadStudent(tenant.id, id);
  await db
    .update(students)
    .set({ deletedAt: new Date(), deletedBy: actor.id })
    .where(and(eq(students.id, id), eq(students.tenantId, tenant.id)));
}

// ================================================================ STUDENT-GUARDIAN LINKS
export async function listStudentGuardians(tenant: TenantContext, actor: AuthUser, studentId: bigint) {
  const scope = await resolveStudentScope(tenant, actor.id, 'students.view');
  assertStudentReadable(scope, studentId, 'Student not found');
  await loadStudent(tenant.id, studentId);
  const rows = await loadStudentGuardiansList(tenant.id, studentId);
  return rows.map(toRow);
}

export async function linkStudentGuardian(
  tenant: TenantContext,
  _actor: AuthUser,
  studentId: bigint,
  input: LinkStudentGuardianInput,
) {
  await loadStudent(tenant.id, studentId);

  if (input.guardianId) {
    await loadGuardian(tenant.id, input.guardianId);
    const [exists] = await db
      .select()
      .from(studentGuardians)
      .where(and(eq(studentGuardians.studentId, studentId), eq(studentGuardians.guardianId, input.guardianId)))
      .limit(1);
    if (exists) throw new HttpError(409, 'This guardian is already linked to this student');
  }

  try {
    await db.transaction(async (tx) => {
      let guardianId = input.guardianId;
      if (!guardianId && input.guardian) {
        const [createdGuardian] = await tx
          .insert(guardians)
          .values({
            ...guardianToColumns(input.guardian),
            tenantId: tenant.id,
            fullName: input.guardian.fullName,
            relation: input.guardian.relation,
            phone: input.guardian.phone,
            isEmergencyContact: input.guardian.isEmergencyContact ?? false,
          })
          .returning();
        guardianId = createdGuardian.id;
      }

      if (input.isPrimary) {
        await tx
          .update(studentGuardians)
          .set({ isPrimary: false })
          .where(and(eq(studentGuardians.tenantId, tenant.id), eq(studentGuardians.studentId, studentId)));
        await tx
          .update(students)
          .set({ primaryGuardianId: guardianId! })
          .where(and(eq(students.id, studentId), eq(students.tenantId, tenant.id)));
      }

      await tx.insert(studentGuardians).values({
        studentId,
        guardianId: guardianId!,
        tenantId: tenant.id,
        isPrimary: input.isPrimary,
        canPickUp: input.canPickUp,
      });
    });

    const rows = await loadStudentGuardiansList(tenant.id, studentId);
    return rows.map(toRow);
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, 'This guardian is already linked to this student');
    if (isForeignKeyViolation(e)) throw new HttpError(400, 'Invalid reference ID provided');
    throw e;
  }
}

export async function updateStudentGuardian(
  tenant: TenantContext,
  _actor: AuthUser,
  studentId: bigint,
  guardianId: bigint,
  input: UpdateStudentGuardianInput,
) {
  const student = await loadStudent(tenant.id, studentId);
  await loadGuardian(tenant.id, guardianId);

  const [existing] = await db
    .select()
    .from(studentGuardians)
    .where(
      and(
        eq(studentGuardians.tenantId, tenant.id),
        eq(studentGuardians.studentId, studentId),
        eq(studentGuardians.guardianId, guardianId),
      ),
    )
    .limit(1);
  if (!existing) throw new HttpError(404, 'Guardian is not linked to this student');

  await db.transaction(async (tx) => {
    if (input.isPrimary === true) {
      await tx
        .update(studentGuardians)
        .set({ isPrimary: false })
        .where(and(eq(studentGuardians.tenantId, tenant.id), eq(studentGuardians.studentId, studentId)));
      await tx
        .update(students)
        .set({ primaryGuardianId: guardianId })
        .where(and(eq(students.id, studentId), eq(students.tenantId, tenant.id)));
    } else if (input.isPrimary === false && student.primaryGuardianId === guardianId) {
      await tx
        .update(students)
        .set({ primaryGuardianId: null })
        .where(and(eq(students.id, studentId), eq(students.tenantId, tenant.id)));
    }

    await tx
      .update(studentGuardians)
      .set({
        ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
        ...(input.canPickUp !== undefined ? { canPickUp: input.canPickUp } : {}),
      })
      .where(and(eq(studentGuardians.studentId, studentId), eq(studentGuardians.guardianId, guardianId)));
  });

  const rows = await loadStudentGuardiansList(tenant.id, studentId);
  return rows.map(toRow);
}

export async function unlinkStudentGuardian(
  tenant: TenantContext,
  _actor: AuthUser,
  studentId: bigint,
  guardianId: bigint,
): Promise<void> {
  const student = await loadStudent(tenant.id, studentId);
  const [existing] = await db
    .select()
    .from(studentGuardians)
    .where(
      and(
        eq(studentGuardians.tenantId, tenant.id),
        eq(studentGuardians.studentId, studentId),
        eq(studentGuardians.guardianId, guardianId),
      ),
    )
    .limit(1);
  if (!existing) throw new HttpError(404, 'Guardian is not linked to this student');

  await db.transaction(async (tx) => {
    await tx
      .delete(studentGuardians)
      .where(and(eq(studentGuardians.studentId, studentId), eq(studentGuardians.guardianId, guardianId)));
    if (student.primaryGuardianId === guardianId) {
      await tx
        .update(students)
        .set({ primaryGuardianId: null })
        .where(and(eq(students.id, studentId), eq(students.tenantId, tenant.id)));
    }
  });
}

// ================================================================ STUDENT DOCUMENTS
async function loadDocument(tenantId: bigint, studentId: bigint, docId: bigint) {
  const [row] = await db
    .select()
    .from(studentDocuments)
    .where(
      and(
        eq(studentDocuments.id, docId),
        eq(studentDocuments.studentId, studentId),
        eq(studentDocuments.tenantId, tenantId),
      ),
    )
    .limit(1);
  if (!row) throw new HttpError(404, 'Student document not found');
  return row;
}

export async function listStudentDocuments(tenant: TenantContext, actor: AuthUser, studentId: bigint) {
  const scope = await resolveStudentScope(tenant, actor.id, 'students.view');
  assertStudentReadable(scope, studentId, 'Student not found');
  await loadStudent(tenant.id, studentId);
  const rows = await loadStudentDocumentsList(tenant.id, studentId);
  return rows.map(toRow);
}

async function lockStudentDocumentFile(
  tx: Tx,
  tenant: TenantContext,
  fileId: bigint,
) {
  const [file] = await tx
    .select()
    .from(files)
    .where(and(
      eq(files.id, fileId),
      eq(files.tenantId, tenant.id),
      isNull(files.deletedAt),
    ))
    .for('update');

  if (!file) {
    throw new HttpError(404, 'File not found');
  }

  if (file.purpose !== 'student_document') {
    throw new HttpError(400, 'Invalid student document file purpose');
  }

  return file;
}

function assertDocumentAdministrator(tenant: TenantContext) {
  if (!tenant.roles.some(
    (role) => role === 'admin' || role === 'owner'
  )) {
    throw new HttpError(
      403,
      'Only administrators can associate student documents',
    );
  }
}

export async function addStudentDocument(
  tenant: TenantContext,
  _actor: AuthUser,
  studentId: bigint,
  input: CreateStudentDocumentInput,
) {
  assertDocumentAdministrator(tenant);

  if (
    input.issuedOn &&
    input.expiresOn &&
    input.expiresOn < input.issuedOn
  ) {
    throw new HttpError(400, 'Validation failed', [
      {
        field: 'expiresOn',
        message: 'Cannot be before issuedOn',
      },
    ]);
  }

  await locateFile(tenant, input.fileId);

  try {
    return await db.transaction(async (tx) => {
      await loadStudent(tenant.id, studentId, tx);

      await lockStudentDocumentFile(
        tx,
        tenant,
        input.fileId,
      );

      const existing = await tx
        .select()
        .from(studentDocuments)
        .where(and(
          eq(studentDocuments.tenantId, tenant.id),
          eq(studentDocuments.fileId, input.fileId),
        ));

      if (existing.length > 0) {
        const doc = existing[0];

        if (
          existing.length === 1 &&
          doc.studentId === studentId &&
          doc.documentType === input.documentType &&
          doc.documentNo === (input.documentNo ?? null) &&
          doc.issuedOn === (input.issuedOn ?? null) &&
          doc.expiresOn === (input.expiresOn ?? null) &&
          doc.remarks === (input.remarks ?? null)
        ) {
          return toRow(doc);
        }

        throw new HttpError(
          409,
          'This file is already associated with a student document',
        );
      }

      const [row] = await tx
        .insert(studentDocuments)
        .values({
          tenantId: tenant.id,
          studentId,
          documentType: input.documentType,
          fileId: input.fileId,
          documentNo: input.documentNo ?? null,
          issuedOn: input.issuedOn ?? null,
          expiresOn: input.expiresOn ?? null,
          remarks: input.remarks ?? null,
        })
        .returning();

      return toRow(row);
    }, { isolationLevel: 'read committed' });
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new HttpError(409, 'Document association already exists');
    }

    if (isForeignKeyViolation(e)) {
      throw new HttpError(400, 'Invalid reference ID provided');
    }

    throw e;
  }
}

export async function updateStudentDocument(
  tenant: TenantContext,
  _actor: AuthUser,
  studentId: bigint,
  docId: bigint,
  input: UpdateStudentDocumentInput,
) {
  if (input.fileId !== undefined) {
    assertDocumentAdministrator(tenant);
    await locateFile(tenant, input.fileId);
  }

  try {
    return await db.transaction(async (tx) => {
      await loadStudent(tenant.id, studentId, tx);

      if (input.fileId !== undefined) {
        await lockStudentDocumentFile(
          tx,
          tenant,
          input.fileId,
        );
      }

      const [existing] = await tx
        .select()
        .from(studentDocuments)
        .where(and(
          eq(studentDocuments.id, docId),
          eq(studentDocuments.studentId, studentId),
          eq(studentDocuments.tenantId, tenant.id),
        ))
        .for('update');

      if (!existing) {
        throw new HttpError(404, 'Student document not found');
      }

      if (input.fileId !== undefined) {
        const [duplicate] = await tx
          .select({ id: studentDocuments.id })
          .from(studentDocuments)
          .where(and(
            eq(studentDocuments.tenantId, tenant.id),
            eq(studentDocuments.fileId, input.fileId),
            ne(studentDocuments.id, docId),
          ))
          .limit(1);

        if (duplicate) {
          throw new HttpError(
            409,
            'This file is already associated with another document',
          );
        }
      }

      const issuedOn =
        input.issuedOn !== undefined
          ? input.issuedOn
          : existing.issuedOn;

      const expiresOn =
        input.expiresOn !== undefined
          ? input.expiresOn
          : existing.expiresOn;

      if (issuedOn && expiresOn && expiresOn < issuedOn) {
        throw new HttpError(400, 'Validation failed', [
          {
            field: 'expiresOn',
            message: 'Cannot be before issuedOn',
          },
        ]);
      }

      const [row] = await tx
        .update(studentDocuments)
        .set({
          ...input,
          updatedAt: new Date(),
          ...(input.fileId !== undefined
            ? {
                verifiedStatus: 'pending' as const,
                verifiedBy: null,
                verifiedAt: null,
              }
            : {}),
        })
        .where(and(
          eq(studentDocuments.id, docId),
          eq(studentDocuments.studentId, studentId),
          eq(studentDocuments.tenantId, tenant.id),
        ))
        .returning();

      return toRow(row);
    }, { isolationLevel: 'read committed' });
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new HttpError(409, 'Document association already exists');
    }

    if (isForeignKeyViolation(e)) {
      throw new HttpError(400, 'Invalid reference ID provided');
    }

    throw e;
  }
}

export async function verifyStudentDocument(
  tenant: TenantContext,
  actor: AuthUser,
  studentId: bigint,
  docId: bigint,
  input: VerifyStudentDocumentInput,
) {
  assertDocumentAdministrator(tenant);

  if (
    input.verifiedStatus === 'rejected' &&
    !input.remarks?.trim()
  ) {
    throw new HttpError(400, 'Rejection reason is required');
  }

  return db.transaction(async (tx) => {
    await loadStudent(tenant.id, studentId, tx);

    const [existing] = await tx
      .select()
      .from(studentDocuments)
      .where(
        and(
          eq(studentDocuments.id, docId),
          eq(studentDocuments.studentId, studentId),
          eq(studentDocuments.tenantId, tenant.id),
        ),
      )
      .for('update')
      .limit(1);

    if (!existing) {
      throw new HttpError(404, 'Document not found');
    }

    if (
      input.expectedFileId !== undefined &&
      existing.fileId !== input.expectedFileId
    ) {
      throw new HttpError(
        409,
        'Certificate was replaced. Refresh and review it again'
      );
    }

    if (
      input.expectedFileId !== undefined &&
      existing.verifiedStatus !== 'pending'
    ) {
      throw new HttpError(
        409,
        'Certificate already reviewed. Refresh the student profile'
      );
    }

    const isPending = input.verifiedStatus === 'pending';
    const now = new Date();

    const [row] = await tx
      .update(studentDocuments)
      .set({
        updatedAt: now,
        verifiedStatus: input.verifiedStatus,
        verifiedBy: isPending ? null : actor.id,
        verifiedAt: isPending ? null : now,
        remarks:
          input.remarks !== undefined
            ? input.remarks
            : existing.remarks,
      })
      .where(
        and(
          eq(studentDocuments.id, docId),
          eq(studentDocuments.studentId, studentId),
          eq(studentDocuments.tenantId, tenant.id),
          eq(
            studentDocuments.fileId,
            input.expectedFileId ?? existing.fileId
          ),
        ),
      )
      .returning();

    if (!row) {
      throw new HttpError(
        409,
        'Document changed. Refresh and try again'
      );
    }

    return toRow(row);
  });
}

export async function removeStudentDocument(
  tenant: TenantContext,
  studentId: bigint,
  docId: bigint,
): Promise<void> {
  await loadStudent(tenant.id, studentId);
  await loadDocument(tenant.id, studentId, docId);
  await db
    .delete(studentDocuments)
    .where(
      and(
        eq(studentDocuments.id, docId),
        eq(studentDocuments.studentId, studentId),
        eq(studentDocuments.tenantId, tenant.id),
      ),
    );
}

export async function synchronizeGuardianContact(
  tenant: TenantContext,
  _actor: AuthUser,
  studentId: bigint,
  guardianId: bigint,
  input: UpdateGuardianInput,
) {
  if (!tenant.roles.some(
    (role) => role === 'admin' || role === 'owner'
  )) {
    throw new HttpError(403, 'Permission denied');
  }

  const allowed = [
    'fullName',
    'phone',
    'email',
    'occupation',
    'addressLine1',
  ];

  if (
    Object.keys(input).length === 0 ||
    Object.keys(input).some(
      (key) => !allowed.includes(key)
    )
  ) {
    throw new HttpError(400, 'Invalid guardian contact fields');
  }

  return db.transaction(async (tx) =>
    synchronizeGuardianContactInTransaction(
      tx,
      tenant,
      studentId,
      guardianId,
      input,
    ),
  );
}

async function synchronizeGuardianContactInTransaction(
  tx: Tx,
  tenant: TenantContext,
  studentId: bigint,
  guardianId: bigint,
  input: UpdateGuardianInput,
) {
  if (!tenant.roles.some(
    (role) => role === 'admin' || role === 'owner'
  )) {
    throw new HttpError(403, 'Permission denied');
  }

  const allowed = [
    'fullName',
    'phone',
    'email',
    'occupation',
    'addressLine1',
  ];

  if (
    Object.keys(input).length === 0 ||
    Object.keys(input).some(
      (key) => !allowed.includes(key)
    )
  ) {
    throw new HttpError(400, 'Invalid guardian contact fields');
  }


    const [guardian] = await tx
      .select()
      .from(guardians)
      .where(and(
        eq(guardians.id, guardianId),
        eq(guardians.tenantId, tenant.id),
        isNull(guardians.deletedAt),
      ))
      .for('update')
      .limit(1);

    if (!guardian) {
      throw new HttpError(404, 'Guardian not found');
    }

    const linked = await tx
      .select({
        studentId: students.id,
      })
      .from(studentGuardians)
      .innerJoin(
        students,
        eq(studentGuardians.studentId, students.id),
      )
      .where(and(
        eq(studentGuardians.guardianId, guardianId),
        eq(studentGuardians.tenantId, tenant.id),
        eq(students.tenantId, tenant.id),
        isNull(students.deletedAt),
      ))
      .orderBy(asc(students.id))
      .for('update');

    if (!linked.some(
      (item) => item.studentId === studentId
    )) {
      throw new HttpError(
        404,
        'Guardian is not linked to this student',
      );
    }

    if (
      guardian.relation === 'father' ||
      guardian.relation === 'mother'
    ) {
      for (const child of linked) {
        const parentLinks = await tx
          .select({
            guardianId: guardians.id,
          })
          .from(studentGuardians)
          .innerJoin(
            guardians,
            eq(studentGuardians.guardianId, guardians.id),
          )
          .where(and(
            eq(studentGuardians.tenantId, tenant.id),
            eq(studentGuardians.studentId, child.studentId),
            eq(guardians.tenantId, tenant.id),
            eq(guardians.relation, guardian.relation),
            isNull(guardians.deletedAt),
          ));

        if (
          parentLinks.length !== 1 ||
          parentLinks[0]?.guardianId !== guardianId
        ) {
          throw new HttpError(
            409,
            'Conflicting parent relationship. Review guardian links first.',
          );
        }
      }
    }

    const [updated] = await tx
      .update(guardians)
      .set(guardianToColumns(input))
      .where(and(
        eq(guardians.id, guardianId),
        eq(guardians.tenantId, tenant.id),
        isNull(guardians.deletedAt),
      ))
      .returning();

    if (!updated) {
      throw new HttpError(409, 'Guardian update failed');
    }

    const patch: Partial<StudentInsert> = {};

    if (guardian.relation === 'father') {
      if (input.fullName !== undefined)
        patch.fatherName = updated.fullName;

      if (input.phone !== undefined)
        patch.fatherPhone = updated.phone;

      if (input.email !== undefined)
        patch.fatherEmail = updated.email;

      if (input.occupation !== undefined)
        patch.fatherOccupation = updated.occupation;
    }

    if (guardian.relation === 'mother') {
      if (input.fullName !== undefined)
        patch.motherName = updated.fullName;

      if (input.phone !== undefined)
        patch.motherPhone = updated.phone;

      if (input.email !== undefined)
        patch.motherEmail = updated.email;

      if (input.occupation !== undefined)
        patch.motherOccupation = updated.occupation;
    }

    if (Object.keys(patch).length > 0) {
      for (const child of linked) {
        const [saved] = await tx
          .update(students)
          .set(patch)
          .where(and(
            eq(students.id, child.studentId),
            eq(students.tenantId, tenant.id),
            isNull(students.deletedAt),
          ))
          .returning({ id: students.id });

        if (!saved) {
          throw new HttpError(
            409,
            'Linked student changed. Please retry.',
          );
        }
      }
    }

    return {
      guardian: toRow(updated),
      linkedStudentCount: linked.length,
    };
}
