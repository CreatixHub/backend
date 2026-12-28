import { HttpError } from '../../lib/errors';
import express, { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES } from '../files/files.service';
import { saveStaffPhoto } from './staff.photo';
import { parseId } from '../../lib/bigint';
import { created, noContent, ok } from '../../lib/respond';
import { currentTenant, currentUser } from '../../middleware/authenticate';
import { requirePermission } from '../../middleware/requirePermission';
import { resolveAcademicYearId } from '../academic-years/academicYears.service';
import { createStaffSchema, listStaffSchema, updateStaffSchema } from './staff.schemas';
import * as staffService from './staff.service';
import * as me from './staff.me';
import { addAssignments, addAssignmentsSchema, assignmentYearQuery, removeAssignment } from './staff.assignAdmin';

export const staffRouter = Router();

staffRouter.get('/', requirePermission('staff.view'), async (req, res) => {
  const result = await staffService.listStaff(currentTenant(req), listStaffSchema.parse(req.query));
  ok(res, result.rows, result.meta);
});

// ---- the signed-in staff member's own data (no permission needed; tied to their own login) ----
// These must stay ABOVE '/:id', otherwise "me" would be treated as an id.
staffRouter.get('/me', async (req, res) => {
  ok(res, await staffService.getMyStaff(currentTenant(req), currentUser(req)));
});

staffRouter.get('/me/sections', async (req, res) => {
  ok(res, await me.getMySections(currentTenant(req), currentUser(req)));
});

staffRouter.get('/me/timetable', async (req, res) => {
  const { rows, today } = await me.getMyTimetable(currentTenant(req), currentUser(req));
  ok(res, rows, { today });
});

staffRouter.get('/me/assignments', async (req, res) => {
  ok(res, await me.getMyAssignments(currentTenant(req), currentUser(req)));
});

staffRouter.get('/me/homework', async (req, res) => {
  ok(res, await me.getMyHomework(currentTenant(req), currentUser(req)));
});

// ---- any teacher, by id (admin side) ----
staffRouter.get('/:id/assignments', requirePermission('staff.view'), async (req, res) => {
  const tenant = currentTenant(req);
  const { academicYearId } = assignmentYearQuery.parse(req.query);
  const yearId = academicYearId === undefined ? undefined : await resolveAcademicYearId(tenant, academicYearId);
  ok(res, await me.getStaffAssignments(tenant, parseId(req.params.id), yearId));
});

staffRouter.get('/:id/timetable', requirePermission('staff.view'), async (req, res) => {
  const { rows, today } = await me.getStaffTimetable(currentTenant(req), parseId(req.params.id));
  ok(res, rows, { today });
});

staffRouter.get('/:id', requirePermission('staff.view'), async (req, res) => {
  ok(res, await staffService.getStaff(currentTenant(req), parseId(req.params.id)));
});

staffRouter.post('/', requirePermission('staff.create'), async (req, res) => {
  created(res, await staffService.createStaff(currentTenant(req), currentUser(req), createStaffSchema.parse(req.body)));
});

staffRouter.patch('/:id', requirePermission('staff.edit'), async (req, res) => {
  const input = updateStaffSchema.parse(req.body);

  if (input.status !== undefined) {
    const tenant = currentTenant(req);

    if (!tenant.roles.includes('admin') && !tenant.roles.includes('owner')) {
      throw new HttpError(403, 'Only administrators can change staff status');
    }
  }
  ok(res, await staffService.updateStaff(currentTenant(req), currentUser(req), parseId(req.params.id), input));
});

// ---- profile photo: POST /api/staff/:id/photo ----
// Body: the image as multipart/form-data (field "file") or as the raw request body (Content-Type image/jpeg|png|webp).
// The real type is checked from the bytes; the photo is stored in the shared database and linked to the staff record.
const photoMultipart = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 0, parts: 1 },
}).single('file');
const photoRaw = express.raw({ type: IMAGE_MIME_TYPES, limit: MAX_IMAGE_BYTES });

function readPhotoBody(req: Request, res: Response, next: NextFunction): void {
  if (req.is('multipart/form-data')) {
    photoMultipart(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        next(new HttpError(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
          err.code === 'LIMIT_FILE_SIZE' ? 'Image is larger than 5 MB' : 'Send one image in the "file" field'));
        return;
      }
      if (err) { next(new HttpError(400, 'Unable to read the uploaded image')); return; }
      if (!req.file || !Buffer.isBuffer(req.file.buffer)) { next(new HttpError(400, 'No image file received')); return; }
      req.body = req.file.buffer;
      next();
    });
    return;
  }
  photoRaw(req, res, (err?: unknown) => {
    if ((err as { type?: string } | undefined)?.type === 'entity.too.large') {
      next(new HttpError(413, 'Image is larger than 5 MB'));
      return;
    }
    next(err);
  });
}

staffRouter.post('/:id/photo', requirePermission('staff.edit'), (req, _res, next) => {
  const tenant = currentTenant(req);
  if (!tenant.roles.includes('admin') && !tenant.roles.includes('owner')) {
    throw new HttpError(403, 'Only administrators can change staff photos');
  }
  next();
}, readPhotoBody, async (req, res) => {
  if (!Buffer.isBuffer(req.body)) {
    throw new HttpError(400, 'Send a JPG, PNG or WebP image');
  }
  const name = req.file?.originalname ?? (typeof req.query.filename === 'string' ? req.query.filename : undefined);
  ok(res, await saveStaffPhoto(currentTenant(req), currentUser(req), parseId(req.params.id), name, req.body));
});

// Add classes + subjects to an existing teacher.
staffRouter.post('/:id/assignments', requirePermission('staff.edit'), async (req, res) => {
  const input = addAssignmentsSchema.parse(req.body);
  await addAssignments(currentTenant(req), parseId(req.params.id), input);
  ok(res, { saved: input.assignments.length });
});

// Remove one subject of one class (all its sections) from a teacher.
staffRouter.delete('/:id/assignments/:classId/:subjectId', requirePermission('staff.edit'), async (req, res) => {
  const { academicYearId } = assignmentYearQuery.parse(req.query);
  await removeAssignment(
    currentTenant(req),
    parseId(req.params.id),
    parseId(req.params.classId),
    parseId(req.params.subjectId),
    academicYearId,
  );
  noContent(res);
});

staffRouter.delete('/:id', requirePermission('staff.delete'), async (req, res) => {
  await staffService.removeStaff(currentTenant(req), currentUser(req), parseId(req.params.id));
  noContent(res);
});
