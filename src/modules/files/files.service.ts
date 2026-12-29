import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { config } from '../../config';
import { db } from '../../db';
import { fileContents, files } from '../../db/schema';
import { HttpError } from '../../lib/errors';
import type { TenantContext } from '../../lib/tenant';
import type { AuthUser } from '../../middleware/authenticate';

export const FILE_PURPOSES = ['admission_photo', 'student_photo', 'student_document'] as const;
export type FilePurpose = (typeof FILE_PURPOSES)[number];

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
export const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** Everything is stored under this folder: <UPLOAD_DIR>/<tenantId>/<random-uuid>.<ext> */
const UPLOAD_ROOT = path.resolve(config.UPLOAD_DIR);

/** Decides the real type from the first bytes, so a renamed .exe cannot pass as a photo. */
export function sniffImage(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

const safeName = (name: string | undefined) =>
  path.basename(name ?? 'upload').replace(/[^\w.\- ]+/g, '_').slice(0, 200) || 'upload';

export async function saveImage(
  tenant: TenantContext,
  actor: AuthUser,
  purpose: FilePurpose,
  originalName: string | undefined,
  body: Buffer,
) {
  if (body.length === 0) throw new HttpError(400, 'The image is empty');
  if (body.length > MAX_IMAGE_BYTES) throw new HttpError(413, 'Image is larger than 5 MB');
  const isDocument = purpose === 'student_document';

  const isPdf =
    body.length >= 8 &&
    /^%PDF-[0-9]\.[0-9]/.test(body.toString('ascii', 0, 8)) &&
    /%%EOF\s*$/.test(body.subarray(-2048).toString('latin1'));

  const kind = isDocument && isPdf
    ? { mime: 'application/pdf', ext: 'pdf' }
    : sniffImage(body);
  if (!kind) {
    throw new HttpError(
      400,
      isDocument
        ? 'Only PDF, JPG, PNG or WebP documents are allowed'
        : 'Only JPG, PNG or WebP images are allowed'
    );
  }

  // "db/" marks the bytes as stored in file_contents (the shared database) rather than on this server's disk, so
  // every backend instance can serve the file - a student/admission photo or document uploaded from one machine
  // (a colleague's laptop, the droplet) is visible from every other. Same approach as staff photos.
  const storageKey = `db/${tenant.id}/${randomUUID()}.${kind.ext}`;

  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(files)
      .values({
        tenantId: tenant.id,
        purpose,
        originalName: safeName(originalName),
        mimeType: kind.mime,
        sizeBytes: body.length,
        storageKey,
        uploadedBy: actor.id,
      })
      .returning();
    await tx.insert(fileContents).values({ fileId: inserted.id, content: body });
    return inserted;
  });

  return {
    id: row.id,
    purpose: row.purpose,
    originalName: row.originalName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
  };
}

/** The file row (only if it belongs to this school) and its location on disk. */
export async function locateFile(tenant: TenantContext, id: bigint) {
  const [row] = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), eq(files.tenantId, tenant.id), isNull(files.deletedAt)))
    .limit(1);
  if (!row) throw new HttpError(404, 'File not found');

  const absolute = path.resolve(UPLOAD_ROOT, row.storageKey);
  if (!absolute.startsWith(UPLOAD_ROOT + path.sep)) throw new HttpError(404, 'File not found');
  return { row, absolute };
}
/** The bytes of a file kept in the shared database (teacher photos), or null when the file lives on disk. */
export async function readStoredContent(fileId: bigint): Promise<Buffer | null> {
  const [row] = await db
    .select({ content: fileContents.content })
    .from(fileContents)
    .where(eq(fileContents.fileId, fileId))
    .limit(1);
  return row ? row.content : null;
}
