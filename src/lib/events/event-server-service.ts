import "server-only";

import { cache } from "react";

import { normalizeEventDocument } from "@/lib/events/converter";
import { getAdminDb } from "@/lib/firebase-admin";
import { getGalleryMediaUrl } from "./gallery-url";
import { isAvailableGalleryPhoto, isGalleryStoragePath } from "./gallery-policy";
import { galleryOrderKey, orderedCandidates } from "./gallery-order";
import type { Event, EventAnnouncementPriority, PublicEventAnnouncement } from "@/types/event";

const validAnnouncementPriorities: EventAnnouncementPriority[] = ["normal", "important", "urgent"];

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function toMillis(value: unknown): number {
  return value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function"
    ? value.toMillis()
    : 0;
}

export const getPublicEventBySlug = cache(async (slug: string): Promise<Event | null> => {
  const snapshot = await getAdminDb()
    .collection("events")
    .where("slug", "==", slug)
    .limit(5)
    .get();

  const match = snapshot.docs.find((item) => {
    const data = item.data();
    return data.published === true && data.status === "published" && data.deletingGallery !== true;
  });
  if (!match) return null;

  const data = match.data();
  return {
    id: match.id,
    ...normalizeEventDocument(data),
    status: "published",
    published: true,
    createdAt: null,
    updatedAt: null,
  };
});

export const getPublicEventSlugById = cache(async (eventId: string): Promise<string | null> => {
  const snapshot = await getAdminDb().collection("events").doc(eventId).get();
  const data = snapshot.data();
  return data?.published === true && data.status === "published" && data.deletingGallery !== true
    && typeof data.slug === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.slug)
    ? data.slug
    : null;
});

export const getPublishedAnnouncementsForEvent = cache(async (
  event: Pick<Event, "id" | "published" | "status" | "sections">,
): Promise<PublicEventAnnouncement[]> => {
  if (event.published !== true || event.status !== "published" || event.sections.announcements !== true) return [];

  const snapshot = await getAdminDb()
    .collection("events")
    .doc(event.id)
    .collection("announcements")
    .where("published", "==", true)
    .get();

  return snapshot.docs
    .filter((item) => {
      const { status, published } = item.data();
      return status === "published" && published === true;
    })
    .map((item) => {
      const data = item.data();
      const priority = validAnnouncementPriorities.includes(data.priority as EventAnnouncementPriority)
        ? data.priority as EventAnnouncementPriority
        : "normal";

      return {
        id: item.id,
        title: stringValue(data.title),
        message: stringValue(data.message),
        priority,
        publishedAt: data.publishedAt,
      };
    })
    .filter((announcement) => announcement.title || announcement.message)
    .sort((first, second) => {
      const firstTime = toMillis(first.publishedAt);
      const secondTime = toMillis(second.publishedAt);
      if (firstTime !== secondTime) return secondTime - firstTime;
      return first.title.localeCompare(second.title);
    })
    .map(({ publishedAt: _publishedAt, ...announcement }) => announcement);
});

export async function getVisibleGalleryForEvent(eventId: string, after = "") {
  const collection = getAdminDb().collection("events").doc(eventId).collection("gallery");
  return orderedCandidates(collection, after, item => {
    const data = item.data();
    if (data.visible !== true || !isAvailableGalleryPhoto(data) || !isGalleryStoragePath(data.storagePath, eventId, item.id)) return null;
    return { key: galleryOrderKey(toMillis(data.uploadedAt), item.id), photo: {
      id: item.id, downloadUrl: getGalleryMediaUrl(eventId, item.id),
      width: Number.isFinite(data.width) ? data.width : 0, height: Number.isFinite(data.height) ? data.height : 0,
      caption: stringValue(data.caption), altText: stringValue(data.altText), downloadEnabled: data.downloadEnabled === true,
    } };
  });
}
