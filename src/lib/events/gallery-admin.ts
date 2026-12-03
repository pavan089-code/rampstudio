import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import sharp from "sharp";
import { verifyAdminSession } from "@/lib/admin-auth";
import { assertAdminRole } from "@/lib/rbac-admin";
import { getAdminDb, getFirebaseAdminApp } from "@/lib/firebase-admin";
import { EVENT_GALLERY_MAX_FILE_SIZE, GALLERY_IMAGE_EXTENSIONS, isAvailableGalleryPhoto, isGalleryStoragePath } from "./gallery-policy";
import { galleryOrderKey } from "./gallery-order";
import type { EventGalleryMediaUpdate } from "@/types/event";

const uploadWindowMs = 5 * 60_000;
const cleanupGraceMs = 2 * 60_000;
const uploadFormats: Readonly<Record<string, string>> = {
  "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp", "image/avif": "heif",
};

export class GalleryRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function requireGalleryAdmin(request: Request) {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site" || fetchSite === "same-site") throw new GalleryRequestError("Forbidden.", 403);
  const session = await verifyAdminSession();
  if (!session) throw new GalleryRequestError("Sign in again to manage this gallery.", 401);
  try {
    await assertAdminRole(session.uid);
  } catch {
    throw new GalleryRequestError("Gallery management requires an admin role.", 403);
  }
  return session.uid;
}

export function galleryAdminError(error: unknown): Response {
  if (error instanceof GalleryRequestError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  // Provider errors may contain signed URLs or request metadata.
  console.error("[gallery/admin] Photo operation failed");
  return Response.json({ error: "The gallery service is temporarily unavailable. Please retry." }, { status: 503 });
}

export function parseGalleryUpload(value: unknown) {
  if (!value || typeof value !== "object") throw new GalleryRequestError("Invalid photo details.", 400);
  const { fileName, contentType, size, order, downloadEnabled } = value as Record<string, unknown>;
  if (typeof fileName !== "string" || !fileName.trim() || fileName.length > 255
    || typeof contentType !== "string" || !GALLERY_IMAGE_EXTENSIONS.has(contentType)
    || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size >= EVENT_GALLERY_MAX_FILE_SIZE
    || typeof order !== "number" || !Number.isSafeInteger(order) || order < 0
    || typeof downloadEnabled !== "boolean") {
    throw new GalleryRequestError("Select a JPEG, PNG, WebP, or AVIF photo under 8 MB.", 400);
  }
  return { fileName: fileName.trim(), contentType, size, order, downloadEnabled };
}

export async function updateGalleryPhoto(eventId: string, mediaId: string, value: unknown) {
  if (!value || typeof value !== "object") throw new GalleryRequestError("Invalid photo settings.", 400);
  const { caption, altText, order, visible, downloadEnabled } = value as Record<string, unknown>;
  const update: EventGalleryMediaUpdate = {};
  if (typeof caption === "string") update.caption = caption.trim();
  if (typeof altText === "string") update.altText = altText.trim();
  if (typeof order === "number" && Number.isFinite(order)) update.order = order;
  if (typeof visible === "boolean") update.visible = visible;
  if (typeof downloadEnabled === "boolean") update.downloadEnabled = downloadEnabled;
  if (Object.keys(update).length === 0) throw new GalleryRequestError("No photo settings were provided.", 400);

  const { db, event, photo } = getRefs(eventId, mediaId);
  await db.runTransaction(async (transaction) => {
    const [eventSnapshot, photoSnapshot] = await transaction.getAll(event, photo);
    assertUploadTarget(eventSnapshot.data());
    if (!isAvailableGalleryPhoto(photoSnapshot.data())) throw new GalleryRequestError("Photo is unavailable.", 404);
    transaction.update(photo, { ...update, updatedAt: FieldValue.serverTimestamp() });
  });
}

function getRefs(eventId: string, mediaId: string) {
  const db = getAdminDb();
  const event = db.collection("events").doc(eventId);
  return { db, event, photo: event.collection("gallery").doc(mediaId) };
}

function assertUploadTarget(event: FirebaseFirestore.DocumentData | undefined) {
  if (!event) throw new GalleryRequestError("Event not found.", 404);
  if (event.deletingGallery === true) throw new GalleryRequestError("This event is being deleted.", 409);
}

function getGalleryBucket() {
  const bucket = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
  if (!bucket) throw new GalleryRequestError("Firebase Storage is unavailable.", 503);
  return getStorage(getFirebaseAdminApp()).bucket(bucket);
}

function requirePhotoPath(path: unknown, eventId: string, mediaId: string) {
  if (!isGalleryStoragePath(path, eventId, mediaId)) {
    throw new GalleryRequestError("This photo needs manual storage review. Its original gallery record has been preserved.", 409);
  }
  return path;
}

function storageErrorCode(error: unknown) {
  return Number((error as { code?: unknown })?.code);
}

async function getLiveMetadata(file: ReturnType<ReturnType<typeof getGalleryBucket>["file"]>) {
  try {
    const [metadata] = await file.getMetadata();
    return metadata;
  } catch (error) {
    if (storageErrorCode(error) === 404) return null;
    throw error;
  }
}

function isStorageGeneration(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d*$/.test(value);
}

export function parseGalleryLease(value: unknown) {
  const leaseId = (value as { leaseId?: unknown } | null)?.leaseId;
  if (typeof leaseId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(leaseId)) {
    throw new GalleryRequestError("A valid upload lease is required.", 400);
  }
  return leaseId;
}

function uploadLeaseConflict() {
  return new GalleryRequestError("This upload lease is no longer active for your account. Retry the upload.", 409);
}

export async function beginGalleryUpload(eventId: string, mediaId: string, uid: string, input: ReturnType<typeof parseGalleryUpload>) {
  const { db, event, photo } = getRefs(eventId, mediaId);
  const leaseId = randomUUID();
  const newPath = `events/${eventId}/gallery/${mediaId}/${leaseId}.${GALLERY_IMAGE_EXTENSIONS.get(input.contentType)}`;
  return db.runTransaction(async (transaction) => {
    const [eventSnapshot, photoSnapshot] = await transaction.getAll(event, photo);
    assertUploadTarget(eventSnapshot.data());
    const current = photoSnapshot.data();
    if (current?.assetState === "deleting") throw new GalleryRequestError("Finish deleting the previous upload before retrying.", 409);
    const currentPath = current ? requirePhotoPath(current.storagePath, eventId, mediaId) : null;
    if (current && current.assetState !== "pending") return { state: "complete" as const };
    if (current && (current.size !== input.size || current.contentType !== input.contentType)) {
      throw new GalleryRequestError("The photo does not match its existing upload.", 409);
    }
    let storagePath = newPath;
    let recoveredGeneration: string | null = null;
    if (current && currentPath) {
      const expiresAt = current.uploadExpiresAt?.toMillis?.();
      if (expiresAt > Date.now()) {
        if (current.uploadUid !== uid) throw uploadLeaseConflict();
        if (typeof current.uploadLeaseId === "string") {
          return { state: "upload" as const, storagePath: currentPath, leaseId: current.uploadLeaseId };
        }
      }

      const metadata = await getLiveMetadata(getGalleryBucket().file(currentPath));
      if (metadata) {
        // Only the issuing admin can recover a commit made before the previous upload deadline.
        const generation = metadata.generation;
        const committedAt = Date.parse(String(metadata.timeCreated));
        const matchesAttempt = current.uploadRecoveredGeneration
          ? generation === current.uploadRecoveredGeneration
          : metadata.metadata?.uploadLeaseId === current.uploadLeaseId;
        if (current.uploadUid !== uid || !isStorageGeneration(generation) || !matchesAttempt
          || !(committedAt < expiresAt)) {
          throw new GalleryRequestError("A previous upload exists. Its owner can finish an eligible upload, or an admin can review the incomplete photo.", 409);
        }
        storagePath = currentPath;
        recoveredGeneration = generation;
      }
    }
    transaction.set(photo, {
      ...(current ? {} : {
        ...input, eventId, assetState: "pending", visible: false,
        caption: "", altText: "",
      }),
      storagePath,
      uploadUid: uid,
      uploadLeaseId: leaseId,
      uploadExpiresAt: Timestamp.fromMillis(Date.now() + uploadWindowMs),
      uploadRecoveredGeneration: recoveredGeneration ?? FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { state: "upload" as const, storagePath, leaseId };
  });
}

function assertFinalizationLease(data: FirebaseFirestore.DocumentData, uid: string, leaseId: string) {
  if (data.uploadUid !== uid || data.uploadLeaseId !== leaseId
    || (data.assetState !== "pending" && data.assetState !== "ready")
    || (data.assetState === "pending" && !(data.uploadExpiresAt?.toMillis?.() > Date.now()))) {
    throw uploadLeaseConflict();
  }
}

export async function finishGalleryUpload(eventId: string, mediaId: string, uid: string, leaseId: string): Promise<boolean> {
  const { db, event, photo } = getRefs(eventId, mediaId);
  const [eventSnapshot, photoSnapshot] = await db.getAll(event, photo);
  assertUploadTarget(eventSnapshot.data());
  const current = photoSnapshot.data();
  if (!current) throw uploadLeaseConflict();
  if (current.assetState === "deleting") throw new GalleryRequestError("The photo is being deleted.", 409);
  const storagePath = requirePhotoPath(current.storagePath, eventId, mediaId);
  assertFinalizationLease(current, uid, leaseId);
  if (current.assetState !== "pending") return true;
  const bucket = getGalleryBucket();
  const unverified = () => new GalleryRequestError("The uploaded photo could not be verified. Remove the incomplete upload before trying again.", 422);
  let dimensions: { width: number; height: number };
  let generation: string;
  try {
    const metadata = await getLiveMetadata(bucket.file(storagePath));
    if (!metadata) {
      if (current.uploadRecoveredGeneration) throw unverified();
      return false;
    }
    if (!isStorageGeneration(metadata.generation)
      || Number(metadata.size) !== current.size || current.size <= 0 || current.size >= EVENT_GALLERY_MAX_FILE_SIZE
      || metadata.contentType !== current.contentType || metadata.contentEncoding
      || metadata.metadata?.eventId !== eventId || metadata.metadata?.mediaId !== mediaId) throw unverified();
    const matchesLease = current.uploadRecoveredGeneration
      ? metadata.generation === current.uploadRecoveredGeneration
      : metadata.metadata?.uploadLeaseId === leaseId
        && Date.parse(String(metadata.timeCreated)) < current.uploadExpiresAt.toMillis();
    if (!matchesLease) throw unverified();
    generation = metadata.generation;
    const parts: Buffer[] = [];
    let length = 0;
    for await (const chunk of bucket.file(storagePath, { generation }).createReadStream({ decompress: false })) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > current.size) throw unverified();
      parts.push(bytes);
    }
    const original = Buffer.concat(parts, length);
    if (length !== current.size || createHash("sha256").update(original).digest("hex") !== mediaId) throw unverified();
    const image = await sharp(original).metadata().catch(() => { throw unverified(); });
    if (image.format !== uploadFormats[current.contentType] || !image.autoOrient?.width || !image.autoOrient.height
      || (current.contentType === "image/avif" && image.compression !== "av1")) throw unverified();
    dimensions = image.autoOrient;
  } catch (error) {
    if (storageErrorCode(error) === 404) {
      if (current.uploadRecoveredGeneration) throw unverified();
      return false;
    }
    throw error;
  }

  await db.runTransaction(async (transaction) => {
    const [latestEvent, latestPhoto] = await transaction.getAll(event, photo);
    assertUploadTarget(latestEvent.data());
    const data = latestPhoto.data();
    if (data?.storagePath !== storagePath || data.assetState === "deleting") {
      throw uploadLeaseConflict();
    }
    assertFinalizationLease(data, uid, leaseId);
    if (data.assetState === "ready") return;
    const uploadedAt = Timestamp.now();
    transaction.update(photo, {
      assetState: "ready",
      storageGeneration: generation,
      uploadExpiresAt: FieldValue.delete(),
      uploadRecoveredGeneration: FieldValue.delete(),
      ...dimensions,
      visible: true,
      uploadedAt, galleryKey: galleryOrderKey(uploadedAt.toMillis(), photo.id),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  return true;
}

function assertPhotoCanBeDeleted(data: FirebaseFirestore.DocumentData, eventId: string, mediaId: string) {
  const storagePath = requirePhotoPath(data.storagePath, eventId, mediaId);
  const expiresAt = data.uploadExpiresAt?.toMillis?.();
  if (data.assetState === "pending" && typeof expiresAt === "number" && expiresAt + cleanupGraceMs > Date.now()) {
    throw new GalleryRequestError("This upload may still be active. Wait a few minutes before deleting it.", 409);
  }
  return storagePath;
}

export async function deleteGalleryPhoto(eventId: string, mediaId: string) {
  const { db, photo } = getRefs(eventId, mediaId);
  const deletionId = randomUUID();
  const target = await db.runTransaction(async (transaction) => {
    const data = (await transaction.get(photo)).data();
    if (!data) return null;
    const storagePath = assertPhotoCanBeDeleted(data, eventId, mediaId);
    const marker = typeof data.deletionId === "string" ? data.deletionId : deletionId;
    if (marker === deletionId) transaction.update(photo, { assetState: "deleting", visible: false, deletionId: marker });
    return { storagePath, marker };
  });
  if (!target) return;
  const bucket = getGalleryBucket();
  const file = bucket.file(target.storagePath);
  const pinned = await db.runTransaction(async (transaction) => {
    const data = (await transaction.get(photo)).data();
    if (!data || data.deletionId !== target.marker) return null;
    const knownGeneration = data.storageGeneration ?? data.uploadRecoveredGeneration;
    const metadata = data.deletionGeneration === undefined && knownGeneration === undefined
      ? await getLiveMetadata(file) : null;
    const generation: unknown = data.deletionGeneration === undefined
      ? knownGeneration ?? (metadata ? metadata.generation : null)
      : data.deletionGeneration;
    const expectedGeneration = isStorageGeneration(generation) ? generation : null;
    if (generation !== null && expectedGeneration === null) {
      throw new GalleryRequestError("The photo's Storage generation needs manual review.", 409);
    }
    if (data.deletionGeneration === undefined) transaction.update(photo, { deletionGeneration: expectedGeneration });
    return { generation: expectedGeneration };
  });
  if (!pinned) return;

  const generationConflict = () => new GalleryRequestError("The Storage object changed. The photo is hidden pending manual review.", 409);
  const live = await getLiveMetadata(file);
  if (live && live.generation !== pinned.generation) throw generationConflict();
  if (live) {
    // Retain the server-side precondition for replacements racing the metadata read.
    try {
      await bucket.file(target.storagePath, { preconditionOpts: { ifGenerationMatch: pinned.generation } }).delete();
    } catch (error) {
      if (![404, 412].includes(storageErrorCode(error))) throw error;
      if (await getLiveMetadata(file)) throw generationConflict();
    }
  }
  await db.runTransaction(async (transaction) => {
    if ((await transaction.get(photo)).data()?.deletionId === target.marker) transaction.delete(photo);
  });
}

export async function deleteEventAndGallery(eventId: string) {
  const db = getAdminDb();
  const event = db.collection("events").doc(eventId);
  const photos = await db.runTransaction(async (transaction) => {
    if (!(await transaction.get(event)).exists) return null;
    const snapshot = await transaction.get(event.collection("gallery"));
    for (const photo of snapshot.docs) assertPhotoCanBeDeleted(photo.data(), eventId, photo.id);
    transaction.update(event, { deletingGallery: true, published: false, status: "archived" });
    return snapshot.docs;
  });
  if (!photos) return;
  // Finish each binary before removing its document. A partially deleted event stays hidden and can be retried.
  for (const photo of photos) await deleteGalleryPhoto(eventId, photo.id);
  await db.recursiveDelete(event.collection("announcements"));
  await db.batch().delete(event.collection("integrations").doc("smugmug"))
    .delete(event).delete(db.collection("eventAnalytics").doc(eventId)).commit();
}
