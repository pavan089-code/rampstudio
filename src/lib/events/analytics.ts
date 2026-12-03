import "server-only";

import { FieldValue } from "firebase-admin/firestore";

import { getAdminDb } from "@/lib/firebase-admin";
import { isEventIdentifier, isPublicGallery } from "./gallery-policy";

export const EVENT_ANALYTICS_COLLECTION = "eventAnalytics";

export const EVENT_ANALYTICS_TYPES = [
  "page_view",
  "qr_scan",
  "gallery_open",
  "livestream_open",
  "map_click",
  "share_click",
  "photo_download",
] as const;

export type EventAnalyticsType = (typeof EVENT_ANALYTICS_TYPES)[number];

export type EventAnalyticsCounts = Record<EventAnalyticsType, number>;

export type EventAnalyticsSummary = {
  eventId: string;
  counts: Partial<EventAnalyticsCounts>;
  lastEventType: EventAnalyticsType | null;
  lastUpdatedAt: unknown;
};

export function isEventAnalyticsType(value: unknown): value is EventAnalyticsType {
  return typeof value === "string" && EVENT_ANALYTICS_TYPES.includes(value as EventAnalyticsType);
}

export async function recordEventAnalytics(eventId: string, type: EventAnalyticsType) {
  if (!isEventIdentifier(eventId)) return false;
  const db = getAdminDb();
  const event = db.collection("events").doc(eventId);
  const analytics = db.collection(EVENT_ANALYTICS_COLLECTION).doc(eventId);
  return db.runTransaction(async (transaction) => {
    const data = (await transaction.get(event)).data();
    if (data?.published !== true || data.status !== "published" || data.deletingGallery === true) return false;
    if ((type === "gallery_open" || type === "photo_download") && !isPublicGallery(data)) return false;
    transaction.set(
      analytics,
      {
        eventId,
        counts: { [type]: FieldValue.increment(1) },
        lastEventType: type,
        lastUpdatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  });
}
