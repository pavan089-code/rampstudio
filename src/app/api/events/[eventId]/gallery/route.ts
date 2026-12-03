import { getAdminDb } from "@/lib/firebase-admin";
import { getVisibleGalleryForEvent } from "@/lib/events/event-server-service";
import { guestPhotoAccess, isEventIdentifier, isPublicGallery } from "@/lib/events/gallery-policy";
import { getGalleryMediaUrl } from "@/lib/events/gallery-url";
import { comparePhoto, galleryOrderKey, galleryPageSize, orderedCandidates } from "@/lib/events/gallery-order";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ eventId: string }> }) {
  const { eventId } = await params;
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (!isEventIdentifier(eventId)) return new Response(null, { status: 404, headers });
  const cursor = new URL(request.url).searchParams.get("cursor") || "";
  if (cursor && !/^\d{16}:(?:[A-Za-z0-9_-]{1,128}|sm\.[A-Za-z0-9]{1,64})$/.test(cursor)) return new Response(null, { status: 400, headers });
  try {
    const db = getAdminDb();
    const ref = db.collection("events").doc(eventId);
    const event = (await ref.get()).data();
    if (!isPublicGallery(event)) return new Response(null, { status: 404, headers });
    const access = guestPhotoAccess(event);
    const candidates = await getVisibleGalleryForEvent(eventId, cursor);
    let remoteUnavailable = false;
    if (event.smugmugConnected === true) {
      try {
        const link = await ref.collection("integrations").doc("smugmug").get();
        const key = link.get("albumKey");
        if (link.get("publicLinkAcknowledged") === true && typeof key === "string" && /^[A-Za-z0-9]{1,64}$/.test(key)) {
          const album = db.collection("smugAlbums").doc(key);
          const state = (await album.get()).data();
          if (!state?.lastSuccess || state.error || state.blocked || Date.now() - state.lastSuccess > 15 * 60_000) headers.set("X-Gallery-Partial", "1");
          if (state && !state.blocked) {
            const remote = await orderedCandidates(album.collection("photos"), cursor, doc => {
              const row = doc.data();
              if (row.visible !== true || row.provider !== "smugmug" || !/^[A-Za-z0-9]{1,64}$/.test(doc.id) || doc.id !== row.sourceId) return null;
              const id = "sm." + doc.id;
              return { key: galleryOrderKey(row.uploadedMs, id), photo: {
                id, downloadUrl: getGalleryMediaUrl(eventId, id), caption: row.caption, altText: row.altText,
                width: row.width, height: row.height, downloadEnabled: row.downloadEnabled === true,
              } };
            });
            candidates.push(...remote);
          }
        }
      } catch {
        if (!candidates.length) throw new Error("Album index unavailable");
        headers.set("X-Gallery-Partial", "1");
        // A cursor across an unread source could permanently skip its photos.
        remoteUnavailable = true;
      }
    }
    const eligible = candidates.filter(row => access.canView(row.photo.id)).sort(comparePhoto);
    const page = eligible.slice(0, galleryPageSize);
    if (!remoteUnavailable && eligible.length > galleryPageSize) headers.set("X-Gallery-Next", page.at(-1).key);
    return Response.json(page.map(({ photo }) => ({
      ...photo, downloadEnabled: access.canDownload(photo.id, photo.downloadEnabled),
    })), { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
