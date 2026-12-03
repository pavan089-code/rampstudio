import { getAdminDb } from "@/lib/firebase-admin";
import { galleryAdminError, GalleryRequestError, requireGalleryAdmin } from "@/lib/events/gallery-admin";
import { isEventIdentifier } from "@/lib/events/gallery-policy";
import { readAlbum, validSmugKey } from "@/lib/events/smugmug";

import { albumIndex, syncEventAlbum, syncStatus } from "@/lib/events/gallery-sync";

export const maxDuration = 60;

type Context = { params: Promise<{ eventId: string }> };

async function verifyAlbum(key: string) {
  try {
    return await readAlbum(key);
  } catch (error) {
    if ([401, 403].includes(Number((error as { code?: number })?.code))) {
      throw new GalleryRequestError("SmugMug denied access. Check the studio read-only authorization and its access to this album.", 422);
    }
    throw new GalleryRequestError("Could not open this album. Check the key, studio credentials and album access, then retry.", 422);
  }
}

async function connection(request: Request, { params }: Context) {
  try {
    await requireGalleryAdmin(request);
    const { eventId } = await params;
    if (!isEventIdentifier(eventId)) throw new GalleryRequestError("Unknown event.", 404);
    const db = getAdminDb();
    const event = db.collection("events").doc(eventId);
    const ref = event.collection("integrations").doc("smugmug");
    if (request.method === "GET" || request.method === "POST") {
      if (request.method === "POST") {
        if ((await event.get()).get("sections.gallery") !== true) throw new GalleryRequestError("Enable and save the gallery before syncing.", 409);
        await syncEventAlbum(eventId, true);
      }
      const data = (await ref.get()).data();
      const status = syncStatus(validSmugKey(data?.albumKey) ? (await albumIndex(data.albumKey).get()).data() : {});
      let connectionError = status.error;
      if (request.method === "GET" && validSmugKey(data?.albumKey) && !connectionError) {
        try { await verifyAlbum(data.albumKey); } catch (error) {
          if (!(error instanceof GalleryRequestError)) throw error;
          connectionError = error.message;
        }
      }
      return Response.json({ sync: status, connectionError, albumKey: data?.albumKey || "", name: data?.name || "", publicLinkAcknowledged: data?.publicLinkAcknowledged === true }, { headers: { "Cache-Control": "private, no-store" } });
    }
    let album = null;
    if (request.method === "PUT") {
      const body = await request.json().catch(() => null);
      if (!validSmugKey(body?.albumKey)) throw new GalleryRequestError("Enter the SmugMug album key.", 400);
      if (body.publicLinkAcknowledged !== true) throw new GalleryRequestError("Confirm who can view the published gallery.", 400);
      album = await verifyAlbum(body.albumKey);
    }
    const data = { albumKey: album?.AlbumKey || "", name: album?.Name || "", publicLinkAcknowledged: Boolean(album) };
    await db.runTransaction(async tx => {
      const snapshot = await tx.get(event);
      if (!snapshot.exists || snapshot.get("deletingGallery") === true) throw new GalleryRequestError("Event unavailable.", 404);
      if (album) tx.set(ref, data);
      else tx.delete(ref);
      tx.update(event, { smugmugConnected: Boolean(album) });
    });
    return Response.json(data);
  } catch (error) { return galleryAdminError(error); }
}

export { connection as GET, connection as POST, connection as PUT, connection as DELETE };
