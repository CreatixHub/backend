import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '../../db';
import { fileContents, files } from '../../db/schema';
import { HttpError } from '../../lib/errors';
import type { TenantContext } from '../../lib/tenant';
import type { AuthUser } from '../../middleware/authenticate';
import { MAX_IMAGE_BYTES, sniffImage } from '../files/files.service';
import { updateStaff } from './staff.service';

/** Purpose stored on the files row of a teacher / staff profile photo. */
export const STAFF_PHOTO_PURPOSE = 'staff_photo';

const safeName = (name: string | undefined) =>
  path.basename(name ?? 'photo').replace(/[^\w.\- ]+/g, '_').slice(0, 200) || 'photo';

/**
 * Saves a staff profile photo and links it to the staff record.
 *
 * The bytes go into the shared database (file_contents), not onto this server's disk, so the photo can be served by
 * every backend instance that uses the same database. The real type is decided from the first bytes (JPEG, PNG or
 * WebP only), whatever name or Content-Type the client sent. Linking goes through updateStaff, so the existing
 * staff rules (same school, protected accounts, row lock) apply unchanged.
 */
export async function saveStaffPhoto(
  tenant: TenantContext,
  actor: AuthUser,
  staffId: bigint,
  originalName: string | undefined,
  body: Buffer,
): Promise<{ staff: unknown; photoFileId: string; photoUrl: string }> {
  if (body.length === 0) throw new HttpError(400, 'The image is empty');
  if (body.length > MAX_IMAGE_BYTES) throw new HttpError(413, 'Image is larger than 5 MB');

  const kind = sniffImage(body);
  if (!kind) throw new HttpError(400, 'Only JPG, PNG or WebP images are allowed');

  // "db/" marks the bytes as stored in file_contents; the key stays unique like every other storage key.
  const storageKey = `db/${tenant.id}/${randomUUID()}.${kind.ext}`;

  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(files)
      .values({
        tenantId: tenant.id,
        purpose: STAFF_PHOTO_PURPOSE,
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

  let staff: unknown;
  try {
    staff = await updateStaff(tenant, actor, staffId, { photoFileId: row.id });
  } catch (error) {
    // Not linked (unknown teacher, protected account...): do not leave an orphan photo behind.
    await db.delete(files).where(eq(files.id, row.id)).catch(() => undefined);
    throw error;
  }

  return {
    staff,
    photoFileId: String(row.id),
    photoUrl: `/api/files/${row.id}/content`,
  };
}

