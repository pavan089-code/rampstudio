import { GALLERY_IMAGE_WIDTHS } from "./gallery-policy";

export function getGalleryMediaUrl(eventId: string, mediaId: string): string {
  return `/api/events/${encodeURIComponent(eventId)}/gallery/${encodeURIComponent(mediaId)}`;
}

export function getGalleryImageSrcSet(url: string): string {
  return GALLERY_IMAGE_WIDTHS.map((width) => `${url}?w=${width} ${width}w`).join(", ");
}
