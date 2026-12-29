import express, { Router } from 'express';
import multer from 'multer';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { parseId } from '../../lib/bigint';
import { HttpError } from '../../lib/errors';
import { created } from '../../lib/respond';
import { hasPermission } from '../../lib/tenant';
import { currentTenant, currentUser } from '../../middleware/authenticate';
import { FILE_PURPOSES, IMAGE_MIME_TYPES, MAX_IMAGE_BYTES, locateFile, readStoredContent, saveImage } from './files.service';

export const filesRouter = Router();

const uploadQuerySchema = z
  .object({
    purpose: z.enum(FILE_PURPOSES),
    filename: z.string().trim().max(200).optional(),
  })
  .strict();

// Who may upload what: a photo for an admission needs admissions rights, a student photo needs students.edit.
function requireUploadPermission(req: Request, _res: Response, next: NextFunction): void {
  const tenant = currentTenant(req);
  const { purpose } = uploadQuerySchema.parse(req.query);
  if (
    purpose === 'student_document' &&
    !tenant.roles.some(
      (role) => role === 'admin' || role === 'owner'
    )
  ) {
    throw new HttpError(
      403,
      'Document upload requires administrator access'
    );
  }

  const allowed =
    purpose === 'admission_photo'
      ? hasPermission(tenant, 'admissions.create') || hasPermission(tenant, 'admissions.edit')
      : hasPermission(tenant, 'students.edit');
  if (!allowed) throw new HttpError(403, 'You do not have permission to do this');
  next();
}

// The image arrives as the raw request body (Content-Type image/jpeg | image/png | image/webp).
const rawImage = express.raw({ type: [...IMAGE_MIME_TYPES, 'application/pdf'], limit: MAX_IMAGE_BYTES });
function readImageBody(req: Request, res: Response, next: NextFunction): void {
  rawImage(req, res, (err?: unknown) => {
    if ((err as { type?: string } | undefined)?.type === 'entity.too.large') {
      next(new HttpError(413, 'File is larger than 5 MB'));
      return;
    }
    next(err);
  });
}

// POST /api/files?purpose=admission_photo&filename=photo.jpg
const multipartUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_IMAGE_BYTES,
    files: 1,
    fields: 0,
    parts: 2,
    fieldNameSize: 100,
  },
}).single('file');

function readUploadBody(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!req.is('multipart/form-data')) {
    readImageBody(req, res, next);
    return;
  }

  const query = uploadQuerySchema.parse(req.query);

  if (query.purpose !== 'student_document') {
    next(new HttpError(
      400,
      'Multipart upload is only supported for student documents'
    ));
    return;
  }

  multipartUpload(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      next(new HttpError(
        err.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
        err.code === 'LIMIT_FILE_SIZE'
          ? 'File is larger than 5 MB'
          : 'Invalid multipart file upload'
      ));
      return;
    }

    if (err) {
      next(new HttpError(400, 'Unable to process uploaded file'));
      return;
    }

    if (!req.file || !Buffer.isBuffer(req.file.buffer)) {
      next(new HttpError(400, 'No document file received'));
      return;
    }

    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(
      req.file.mimetype
    )) {
      next(new HttpError(400, 'Only PDF, JPG and PNG files are allowed'));
      return;
    }

    req.body = req.file.buffer;
    next();
  });
}

filesRouter.post('/', requireUploadPermission, readUploadBody, async (req, res) => {
  const query = uploadQuerySchema.parse(req.query);
  if (!Buffer.isBuffer(req.body)) {
    throw new HttpError(400, 'Send the file as a raw PDF, JPEG, PNG or WebP request body');
  }
  if (
    query.purpose !== 'student_document' &&
    req.is('application/pdf')
  ) {
    throw new HttpError(
      400,
      'PDF files are not allowed for photos'
    );
  }

  created(res, await saveImage(currentTenant(req), currentUser(req), query.purpose, query.filename, req.body));
});

// GET /api/files/:id/content - the image itself (signed-in members of the same school only)
filesRouter.get('/:id/content', async (req, res, next) => {
  const tenant = currentTenant(req);
  const canView = ['students.view', 'admissions.view', 'staff.view'].some((code) => hasPermission(tenant, code));
  if (!canView) throw new HttpError(403, 'You do not have permission to do this');

  const { row, absolute } = await locateFile(tenant, parseId(req.params.id));
  if (row.purpose === 'student_document') {
    const isAdmin = tenant.roles.some(
      (role) => role === 'admin' || role === 'owner'
    );

    if (!isAdmin || !hasPermission(tenant, 'students.view')) {
      throw new HttpError(403, 'You do not have permission to view this document');
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'attachment');
  } else {
    res.setHeader('Cache-Control', 'private, max-age=3600');
  }
  res.type(row.mimeType);

  // Files stored in the shared database are served from there, so every backend instance can return them.
  const stored = await readStoredContent(row.id);
  if (stored) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(stored);
    return;
  }

  res.sendFile(absolute, (err) => {
    if (err && !res.headersSent) next(new HttpError(404, 'File not found'));
  });
});