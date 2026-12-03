import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  type DocumentData,
  type FirestoreDataConverter,
  type QueryDocumentSnapshot,
  type SnapshotOptions,
  type Unsubscribe,
} from "firebase/firestore";
import { ref, uploadBytesResumable } from "firebase/storage";
import { db, storage } from "@/lib/firebase";
import type {
  EventGalleryMedia,
  EventGalleryMediaDocument,
  EventGalleryMediaUpdate,
} from "@/types/event";
import { EVENT_GALLERY_ALLOWED_CONTENT_TYPES, EVENT_GALLERY_MAX_BATCH_SIZE, EVENT_GALLERY_MAX_FILE_SIZE } from "./gallery-policy";

export const EVENT_GALLERY_COLLECTION = "gallery";
export { EVENT_GALLERY_ALLOWED_CONTENT_TYPES, EVENT_GALLERY_MAX_BATCH_SIZE, EVENT_GALLERY_MAX_FILE_SIZE };

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function toMillis(value: EventGalleryMediaDocument["uploadedAt"]): number {
  return value?.toMillis() ?? 0;
}

export function validateGalleryFiles(files: File[]): string[] {
  const errors: string[] = [];

  if (files.length > EVENT_GALLERY_MAX_BATCH_SIZE) {
    errors.push(`Upload ${EVENT_GALLERY_MAX_BATCH_SIZE} images or fewer at a time.`);
  }

  files.forEach((file) => {
    if (file.size <= 0) errors.push(`${file.name} is empty.`);
    if (file.size >= EVENT_GALLERY_MAX_FILE_SIZE) {
      errors.push(`${file.name} is too large. Upload optimized web images under 8 MB each.`);
    }
    if (!EVENT_GALLERY_ALLOWED_CONTENT_TYPES.includes(file.type)) {
      errors.push(`${file.name} is not a supported image type. Use JPEG, PNG, WebP, or AVIF.`);
    }
  });

  return errors;
}

function normalizeGalleryDocument(data: Record<string, unknown>, eventId: string): EventGalleryMediaDocument {
  return {
    eventId: stringValue(data.eventId) || eventId,
    storagePath: stringValue(data.storagePath).trim(),
    assetState: data.assetState === "pending" || data.assetState === "deleting" ? data.assetState : "ready",
    downloadUrl: stringValue(data.downloadUrl).trim(),
    fileName: stringValue(data.fileName).trim(),
    contentType: stringValue(data.contentType).trim(),
    size: numberValue(data.size, 0),
    width: numberValue(data.width, 0),
    height: numberValue(data.height, 0),
    caption: stringValue(data.caption).trim(),
    altText: stringValue(data.altText).trim(),
    order: numberValue(data.order, 0),
    visible: booleanValue(data.visible, true),
    downloadEnabled: booleanValue(data.downloadEnabled, false),
    uploadedAt: (data.uploadedAt as EventGalleryMediaDocument["uploadedAt"]) ?? null,
    updatedAt: (data.updatedAt as EventGalleryMediaDocument["updatedAt"]) ?? null,
  };
}

function converterForEvent(eventId: string): FirestoreDataConverter<EventGalleryMediaDocument> {
  return {
    toFirestore(media): DocumentData {
      return media;
    },
    fromFirestore(snapshot: QueryDocumentSnapshot, options: SnapshotOptions): EventGalleryMediaDocument {
      return normalizeGalleryDocument(snapshot.data(options), eventId);
    },
  };
}

function galleryCollection(eventId: string) {
  return collection(db, "events", eventId, EVENT_GALLERY_COLLECTION).withConverter(converterForEvent(eventId));
}

function toGalleryMedia(id: string, data: EventGalleryMediaDocument): EventGalleryMedia {
  return { id, ...data };
}

function sortGalleryMedia(first: EventGalleryMedia, second: EventGalleryMedia): number {
  if (first.order !== second.order) return first.order - second.order;
  const firstTime = toMillis(first.uploadedAt);
  const secondTime = toMillis(second.uploadedAt);
  if (firstTime !== secondTime) return firstTime - secondTime;
  return first.fileName.localeCompare(second.fileName);
}

export async function eventAdminRequest<T = void>(path: string, method: string, body?: object): Promise<T> {
  const response = await fetch(`/api/admin/events/${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  }).catch(() => { throw new Error("Could not reach the gallery. Check your connection and retry."); });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || "The gallery request failed. Please retry.");
  }
  return response.status === 204 ? undefined as T : response.json();
}

function uploadGalleryBytes(file: File, storagePath: string, eventId: string, mediaId: string, uploadLeaseId: string, onProgress: (percent: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const upload = uploadBytesResumable(ref(storage, storagePath), file, {
      contentType: file.type,
      customMetadata: { eventId, mediaId, uploadLeaseId },
    });
    const timeout = setTimeout(() => upload.cancel(), 240_000);
    upload.on("state_changed", (snapshot) => {
      onProgress(Math.round(snapshot.bytesTransferred / snapshot.totalBytes * 100));
    }, (error) => {
      clearTimeout(timeout);
      const message = error.code === "storage/unauthorized"
        ? "Firebase Storage denied the upload. Sign in again or ask an administrator to check the gallery rules."
        : "The gallery upload was interrupted. Retry when your connection is stable.";
      reject(new Error(message));
    }, () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

export const EventGalleryService = {
  async upload(eventId: string, file: File, options: { order: number; downloadEnabled: boolean }, onProgress: (percent: number) => void, onSaving: () => void) {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    const mediaId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const path = `${encodeURIComponent(eventId)}/gallery/${mediaId}`;
    const reservation = await eventAdminRequest<{ state: "complete" } | { state: "upload"; storagePath: string; leaseId: string }>(
      path, "PUT", { ...options, fileName: file.name, size: file.size, contentType: file.type },
    );
    if (reservation.state === "complete") return "Already uploaded";
    const complete = async () => (
      await eventAdminRequest<{ complete: boolean }>(path, "POST", { leaseId: reservation.leaseId })
    ).complete;
    if (await complete()) return "Already uploaded";
    try {
      await uploadGalleryBytes(file, reservation.storagePath, eventId, mediaId, reservation.leaseId, onProgress);
    } catch (error) {
      // Storage may have committed the file even when the browser missed the response.
      if (await complete()) return "Uploaded";
      throw error;
    }
    onSaving();
    if (!await complete()) throw new Error("The photo has not reached Storage yet. Retry to finish saving it.");
    return "Uploaded";
  },

  subscribe(eventId: string, callback: (media: EventGalleryMedia[]) => void, onError?: (error: Error) => void): Unsubscribe {
    return onSnapshot(
      galleryCollection(eventId),
      (snapshot) => {
        callback(snapshot.docs.map((item) => toGalleryMedia(item.id, item.data())).sort(sortGalleryMedia));
      },
      onError,
    );
  },

  async list(eventId: string): Promise<EventGalleryMedia[]> {
    const snapshot = await getDocs(galleryCollection(eventId));
    return snapshot.docs.map((item) => toGalleryMedia(item.id, item.data())).sort(sortGalleryMedia);
  },

  async update(eventId: string, mediaId: string, input: EventGalleryMediaUpdate): Promise<void> {
    await eventAdminRequest(`${encodeURIComponent(eventId)}/gallery/${encodeURIComponent(mediaId)}`, "PATCH", input);
  },

  async delete(eventId: string, media: EventGalleryMedia): Promise<void> {
    await eventAdminRequest(`${encodeURIComponent(eventId)}/gallery/${encodeURIComponent(media.id)}`, "DELETE");
  },

  async deleteAll(eventId: string): Promise<void> {
    const media = await EventGalleryService.list(eventId);
    let failed = 0;
    for (const item of media) {
      try { await EventGalleryService.delete(eventId, item); } catch { failed++; }
    }
    if (failed) throw new Error(`Unable to delete ${failed} gallery photo(s). Retry the remaining photos individually for details.`);
  },
};
