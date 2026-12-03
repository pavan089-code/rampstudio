export const EVENT_GALLERY_MAX_FILE_SIZE = 8 * 1024 * 1024;
export const EVENT_GALLERY_MAX_BATCH_SIZE = 25;
export const GALLERY_IMAGE_EXTENSIONS = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
]);
export const EVENT_GALLERY_ALLOWED_CONTENT_TYPES = [...GALLERY_IMAGE_EXTENSIONS.keys()];
export const GALLERY_IMAGE_WIDTHS = [320, 480, 640, 960, 1440, 1920] as const;

export function isEventIdentifier(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function isPublicGallery(event: { published?: unknown; status?: unknown; sections?: { gallery?: unknown }; deletingGallery?: unknown } | undefined): boolean {
  return event?.published === true && event.status === "published" && event.sections?.gallery === true && event.deletingGallery !== true;
}

export function isAvailableGalleryPhoto(photo: { assetState?: unknown } | undefined): boolean {
  return Boolean(photo && (photo.assetState === undefined || photo.assetState === "ready"));
}

export function galleryDownloadsAllowed(event: { media?: { galleryDownloadsEnabled?: unknown } }): boolean {
  const enabled = event.media?.galleryDownloadsEnabled;
  return enabled === undefined || enabled === true;
}

// The same decision protects discovery, previews and original bytes. A future
// verified-guest resolver can supply the eligible IDs for this event here.
export function guestPhotoAccess(event: { galleryAccessMode?: unknown; media?: { galleryDownloadsEnabled?: unknown } }) {
  const publicAccess = event.galleryAccessMode === undefined || event.galleryAccessMode === "public";
  return {
    canView(_photoId: string) { return publicAccess; },
    canDownload(photoId: string, enabled: boolean) {
      return this.canView(photoId) && enabled && galleryDownloadsAllowed(event);
    },
  };
}

export function isGalleryStoragePath(path: unknown, eventId: string, mediaId: string): path is string {
  const prefix = `events/${eventId}/gallery/${mediaId}/`;
  return typeof path === "string" && path.startsWith(prefix) && /^[A-Za-z0-9_.-]+$/.test(path.slice(prefix.length));
}
