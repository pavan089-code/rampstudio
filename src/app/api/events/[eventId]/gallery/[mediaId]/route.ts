import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getStorage } from "firebase-admin/storage";
import { after } from "next/server";
import sharp from "sharp";
import { verifyAdminSession } from "@/lib/admin-auth";
import { assertAdminRole } from "@/lib/rbac-admin";
import { getAdminDb, getFirebaseAdminApp } from "@/lib/firebase-admin";
import { recordEventAnalytics } from "@/lib/events/analytics";
import { readAlbumPhoto } from "@/lib/events/smugmug";
import {
  EVENT_GALLERY_MAX_FILE_SIZE, GALLERY_IMAGE_EXTENSIONS, GALLERY_IMAGE_WIDTHS,
  galleryDownloadsAllowed, guestPhotoAccess, isAvailableGalleryPhoto, isEventIdentifier, isGalleryStoragePath, isPublicGallery,
} from "@/lib/events/gallery-policy";
import { checkRateLimit, getRequestIp } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ eventId: string; mediaId: string }> }) {
  const { eventId, mediaId } = await params;
  const headers = new Headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  const unavailable = () => new Response(null, { status: 404, headers });
  const remote = /^sm\.([a-zA-Z0-9]{1,64})$/.exec(mediaId);
  if (!isEventIdentifier(eventId) || (!remote && !isEventIdentifier(mediaId))) return unavailable();

  const query = new URL(request.url).searchParams;
  const preview = query.get("preview") === "1";
  const download = query.get("download") === "1";
  const width = GALLERY_IMAGE_WIDTHS.find((size) => String(size) === query.get("w")) ?? 640;
  if (preview) {
    const session = await verifyAdminSession();
    if (!session) return unavailable();
    try {
      await assertAdminRole(session.uid);
    } catch {
      return unavailable();
    }
  }

  try {
    const eventRef = getAdminDb().collection("events").doc(eventId);
    const event = (await eventRef.get()).data();
    if (!event || (!preview && !isPublicGallery(event))) return unavailable();
    const access = guestPhotoAccess(event);
    if (!preview && !access.canView(mediaId)) return unavailable();
    if (download && !(preview ? galleryDownloadsAllowed(event) : access.canDownload(mediaId, true))) return unavailable();
    let body: BodyInit;
    let fileName: string;
    if (remote) {
      if (event.smugmugConnected !== true) return unavailable();
      const connection = await eventRef.collection("integrations").doc("smugmug").get();
      if (connection.get("publicLinkAcknowledged") !== true) return unavailable();
      const photo = await readAlbumPhoto(connection.get("albumKey"), remote[1], download, width, request.signal);
      if (!photo) return unavailable();
      body = photo.body;
      fileName = photo.fileName;
      headers.set("Content-Type", photo.contentType);
    } else {
      const media = (await eventRef.collection("gallery").doc(mediaId).get()).data();
      if (!media || !isAvailableGalleryPhoto(media) || (!preview && media.visible !== true)) return unavailable();
      if (download && media.downloadEnabled !== true) return unavailable();
      if (!isGalleryStoragePath(media.storagePath, eventId, mediaId)) return unavailable();
      fileName = media.fileName;
      const bucket = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
      if (!bucket) throw new Error("Firebase Storage bucket is missing.");
      const generation = typeof media.storageGeneration === "string" ? media.storageGeneration : undefined;
      const file = getStorage(getFirebaseAdminApp()).bucket(bucket).file(media.storagePath, { generation });
      const [metadata] = await file.getMetadata();
      const contentType = metadata.contentType || "";
      if (!GALLERY_IMAGE_EXTENSIONS.has(contentType)) return unavailable();
      if (download) {
        headers.set("Content-Type", contentType);
        body = Readable.toWeb(file.createReadStream(generation ? { decompress: false } : undefined)) as ReadableStream<Uint8Array>;
      } else {
        if (Number(metadata.size) >= EVENT_GALLERY_MAX_FILE_SIZE) return unavailable();
        const resize = sharp().rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 82 });
        const [, optimized] = await Promise.all([
          pipeline(file.createReadStream({ end: EVENT_GALLERY_MAX_FILE_SIZE - 1 }), resize, { signal: request.signal }),
          resize.toBuffer(),
        ]);
        headers.set("Content-Type", "image/webp");
        body = new Uint8Array(optimized);
      }
    }

    if (download) {
      const name = String(fileName || "photo").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 150);
      headers.set("Content-Disposition", `attachment; filename="${name || "photo"}"`);
      if (!preview && request.method === "GET" && checkRateLimit({
        key: `event-download:${getRequestIp(request.headers)}:${eventId}:${mediaId}`,
        limit: 1,
        windowMs: 5_000,
      }).allowed) {
        after(() => recordEventAnalytics(eventId, "photo_download").catch(() => {
          console.error("[gallery/public] Unable to record download analytics");
        }));
      }
    }
    return new Response(body, { headers });
  } catch (error) {
    if (Number((error as { code?: unknown }).code) === 404) return unavailable();
    console.error("[gallery/public] Photo delivery failed");
    return new Response(null, { status: 503, headers });
  }
}
