import { deleteEventAndGallery, galleryAdminError, GalleryRequestError, requireGalleryAdmin } from "@/lib/events/gallery-admin";
import { isEventIdentifier } from "@/lib/events/gallery-policy";

export async function DELETE(request: Request, { params }: { params: Promise<{ eventId: string }> }) {
  try {
    await requireGalleryAdmin(request);
    const { eventId } = await params;
    if (!isEventIdentifier(eventId)) throw new GalleryRequestError("Event not found.", 404);
    await deleteEventAndGallery(eventId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return galleryAdminError(error);
  }
}
