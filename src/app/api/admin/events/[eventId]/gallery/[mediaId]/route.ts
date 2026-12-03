import { beginGalleryUpload, deleteGalleryPhoto, finishGalleryUpload, galleryAdminError, GalleryRequestError, parseGalleryLease, parseGalleryUpload, requireGalleryAdmin, updateGalleryPhoto } from "@/lib/events/gallery-admin";
import { isEventIdentifier } from "@/lib/events/gallery-policy";

type Context = { params: Promise<{ eventId: string; mediaId: string }> };

async function authorize(request: Request, { params }: Context) {
  const uid = await requireGalleryAdmin(request);
  const { eventId, mediaId } = await params;
  if (!isEventIdentifier(eventId) || !isEventIdentifier(mediaId)) throw new GalleryRequestError("Photo not found.", 404);
  return { eventId, mediaId, uid };
}

async function readPhotoDetails(request: Request, maxBytes: number): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new GalleryRequestError("Photo details are required.", 400);
  const decoder = new TextDecoder();
  let body = "";
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new GalleryRequestError("Photo details are too large.", 413);
    }
    body += decoder.decode(value, { stream: true });
  }
  try { return JSON.parse(body + decoder.decode()); } catch { throw new GalleryRequestError("Invalid photo details.", 400); }
}

export async function PUT(request: Request, context: Context) {
  try {
    const { eventId, mediaId, uid } = await authorize(request, context);
    if (!/^[a-f0-9]{64}$/.test(mediaId)) throw new GalleryRequestError("Invalid photo fingerprint.", 400);
    const input = await readPhotoDetails(request, 2048);
    return Response.json(await beginGalleryUpload(eventId, mediaId, uid, parseGalleryUpload(input)), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return galleryAdminError(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const { eventId, mediaId, uid } = await authorize(request, context);
    if (!/^[a-f0-9]{64}$/.test(mediaId)) throw new GalleryRequestError("Invalid photo fingerprint.", 400);
    const leaseId = parseGalleryLease(await readPhotoDetails(request, 256));
    const complete = await finishGalleryUpload(eventId, mediaId, uid, leaseId);
    return Response.json({ complete });
  } catch (error) {
    return galleryAdminError(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const { eventId, mediaId } = await authorize(request, context);
    await updateGalleryPhoto(eventId, mediaId, await readPhotoDetails(request, 16_384));
    return new Response(null, { status: 204 });
  } catch (error) {
    return galleryAdminError(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    const { eventId, mediaId } = await authorize(request, context);
    await deleteGalleryPhoto(eventId, mediaId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return galleryAdminError(error);
  }
}
